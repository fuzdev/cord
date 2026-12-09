//! Database tests for chat spaces and their messages
//! (`cord_server::cord_chat_queries`, `cord_chat_actions`).
//!
//! What only the database can show: a chat space gets its counter with its
//! create, and its messages come back as written, numbered from one; `seq`
//! is strictly increasing and gap-free under concurrent writes to one space
//! (which only PostgreSQL's row locks show: pglet runs the writes one at a
//! time, so the PostgreSQL-only counter test below is the proof); a list
//! pages newest first below `before_seq` and oldest first after `after_seq`,
//! saying whether there's more; the body rules hold at the verb; anyone
//! outside the cord gets `cord_not_found` and a member naming a space that
//! isn't a live chat space of the cord (another cord's, a line, a deleted
//! one, a missing one) gets `cord_space_not_found`, by membership as the
//! database has it, so a removed member is refused; a purge of an author
//! keeps their messages with the author nulled; and a nonce makes a create
//! idempotent per author and space, a repeat answering the first message
//! (waiting at the counter for it, which only PostgreSQL shows), while
//! purged authors' nonces never collide. Read state: a marker set and read
//! back, only moving forward and never past the space's newest message; the
//! unread count leaving out the reader's own messages and deleted ones,
//! capped, and listing live chat spaces only; the same masks, a removed
//! member refused; and a purge taking the reader's markers with it. A
//! joiner starts read through: an accept, through an ordinary link or a
//! newcomer one, sets their marker in each live chat space to its newest
//! message, moves a returning former member's forward, and leaves alone
//! the place of one already in the cord; a space created after starts them
//! at nothing read.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, on a database over the full chain
//! (`common::full_chain_db`). The races at the counter, with a space
//! delete, and with a purge of the author, which only PostgreSQL shows
//! waiting, are tests of their own.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use axum::http::StatusCode;
use common::{
    Remover, account_of, add_member, create_cord, full_chain_db, mint, postgres_full_chain_db,
    redeem, seed_actor,
};
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_chat_actions::ERROR_CORD_CHAT_MESSAGE_BODY_INVALID;
use cord_server::cord_chat_queries::{
    CORD_CHAT_MESSAGE_MAX, CORD_CHAT_UNREAD_COUNT_MAX, CordChatError, CordChatMessageDraft,
    CordChatMessageRow, query_cord_chat_message_create, query_cord_chat_read_set,
    query_cord_chat_space_delete, query_cord_chat_spaces_for_member, query_cord_chat_unread_list,
};
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_queries::{CordKindMounts, query_cord_space_delete};
use cord_server::router::cord_server_action_specs;
use fuz_actions::perform_action::PerformActionOptions;
use fuz_auth::{CredentialType, ROLE_ADMIN};
use fuz_db::Pool;
use fuz_testing::{
    assert_rpc_err, assert_rpc_ok, backend_pid, dispatch_options, grant_role, in_tx, perform_as,
    until_blocked_by,
};
use serde_json::{Value, json};
use uuid::Uuid;

/// Write `body` to `space` as `author` of `account` through the query, under
/// a fresh nonce, returning the message.
async fn write_message<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    cord: Uuid,
    space: Uuid,
    author: Uuid,
    account: Uuid,
    body: &str,
) -> Result<CordChatMessageRow, CordChatError> {
    let nonce = Uuid::new_v4().to_string();
    let created = query_cord_chat_message_create(
        client,
        &CordChatMessageDraft {
            cord_id: cord,
            space_id: space,
            author_id: author,
            author_account_id: account,
            body,
            nonce: &nonce,
        },
    )
    .await?;
    assert!(created.created, "a fresh nonce writes");
    Ok(created.message)
}

/// The dispatcher over `cordd`'s specs, every kind mounted, on `pool`.
struct World {
    pool: Pool,
    options: PerformActionOptions,
}

impl World {
    fn new(pool: Pool) -> Self {
        let (kinds, rooms) = common::detached();
        let specs = cord_server_action_specs(
            Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
            Arc::new(fuz_auth::NoopConnectionCloser),
            None,
            &kinds,
            &rooms,
        )
        .expect("the specs build");
        Self {
            options: dispatch_options(&pool, specs),
            pool,
        }
    }

    /// Dispatch `method` as `actor`'s account, on a session.
    async fn call(
        &self,
        actor: Uuid,
        method: &str,
        params: Value,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        let account = account_of(&self.pool, actor).await;
        perform_as(
            &self.options,
            method,
            params,
            account,
            CredentialType::Session,
        )
        .await
    }

    /// Create a space of `kind` in `cord` as `owner`, returning its id.
    async fn space(&self, owner: Uuid, cord: Uuid, kind: &str, name: &str) -> Uuid {
        let created = assert_rpc_ok(
            self.call(
                owner,
                "cord_space_create",
                json!({ "cord_id": cord, "kind": kind, "name": name }),
            )
            .await,
        );
        serde_json::from_value(created["space"]["id"].clone()).expect("a space id")
    }

    /// Write `body` to `space` as `actor`, returning the message.
    async fn send(&self, actor: Uuid, cord: Uuid, space: Uuid, body: &str) -> Value {
        assert_rpc_ok(
            self.call(
                actor,
                "cord_chat_message_create",
                json!({ "cord_id": cord, "space_id": space, "body": body, "nonce": Uuid::new_v4() }),
            )
            .await,
        )["message"]
            .clone()
    }

    /// A page of `space` as `actor` reads it, with `page`'s fields.
    async fn list(&self, actor: Uuid, cord: Uuid, space: Uuid, page: Value) -> (Vec<i64>, bool) {
        let mut params = json!({ "cord_id": cord, "space_id": space });
        if let (Some(params), Some(page)) = (params.as_object_mut(), page.as_object()) {
            params.extend(page.clone());
        }
        let listed = assert_rpc_ok(self.call(actor, "cord_chat_message_list", params).await);
        let seqs = listed["messages"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|m| m["seq"].as_i64().expect("a seq"))
            .collect();
        (seqs, listed["has_more"].as_bool().expect("has_more"))
    }

    /// Set `actor`'s read marker in `space` to `seq`, returning it as stored.
    async fn read_set(&self, actor: Uuid, cord: Uuid, space: Uuid, seq: i64) -> i64 {
        assert_rpc_ok(
            self.call(
                actor,
                "cord_chat_read_set",
                json!({ "cord_id": cord, "space_id": space, "seq": seq }),
            )
            .await,
        )["read_seq"]
            .as_i64()
            .expect("a read_seq")
    }

    /// `actor`'s unread list in `cord`: each space's id, `last_seq`,
    /// `read_seq`, and `unread`.
    async fn unread(&self, actor: Uuid, cord: Uuid) -> Vec<(Uuid, i64, i64, i64)> {
        let listed = assert_rpc_ok(
            self.call(actor, "cord_chat_unread_list", json!({ "cord_id": cord }))
                .await,
        );
        listed["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|space| {
                let int = |key: &str| space[key].as_i64().expect("an integer");
                (
                    serde_json::from_value(space["space_id"].clone()).expect("a space id"),
                    int("last_seq"),
                    int("read_seq"),
                    int("unread"),
                )
            })
            .collect()
    }

    /// `actor`'s unread entry for `space` in `cord`.
    async fn unread_in(&self, actor: Uuid, cord: Uuid, space: Uuid) -> (i64, i64, i64) {
        self.unread(actor, cord)
            .await
            .into_iter()
            .find(|(id, ..)| *id == space)
            .map(|(_, last_seq, read_seq, unread)| (last_seq, read_seq, unread))
            .expect("the space is listed")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_spaces_keep_their_messages() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "chat_owner").await;
    let member = seed_actor(pool, "chat_member").await;
    let cord = create_cord(pool, "the kitchen", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let table = world.space(owner, cord, "chat", "the table").await;

    scenario_a_message_round_trips(&world, cord, table, member).await;
    scenario_the_body_rules_hold(&world, cord, table, member).await;
    scenario_seq_is_gap_free_under_concurrent_writes(&world, cord, owner, member).await;
    scenario_a_list_pages_both_ways(&world, cord, owner).await;
    scenario_the_masks(&world, cord, table, owner, member).await;
    scenario_a_removed_member_is_refused(&world, cord, table, owner).await;
    scenario_a_purge_keeps_the_messages(&world, cord, owner).await;
    scenario_a_nonce_makes_a_create_idempotent(&world, cord, owner, member).await;
    scenario_purged_authors_never_collide(&world, cord, owner).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_spaces_keep_each_readers_place() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "read_owner").await;
    let member = seed_actor(pool, "read_member").await;
    let cord = create_cord(pool, "the reading room", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_a_marker_round_trips(&world, cord, owner, member).await;
    scenario_unread_leaves_out_own_and_deleted(&world, cord, owner, member).await;
    scenario_unread_is_capped(&world, cord, owner, member).await;
    scenario_unread_lists_live_chat_spaces(&world, cord, owner).await;
    scenario_read_state_masks(&world, cord, owner, member).await;
    scenario_a_purge_takes_the_markers(&world, cord, owner).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_joiner_starts_at_the_newest_message() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "join_owner").await;
    grant_role(pool, owner, ROLE_ADMIN).await;
    let cord = create_cord(pool, "the front door", owner).await.id;

    scenario_a_newcomer_starts_read_through(&world, cord, owner).await;
    scenario_a_former_member_is_moved_forward(&world, cord, owner).await;
    scenario_a_newcomer_link_starts_read_through(&world, cord, owner).await;
}

/// Accept `token` as `actor` through the verb, answering whether it joined.
async fn accept_link(world: &World, actor: Uuid, token: &str) -> bool {
    assert_rpc_ok(
        world
            .call(actor, "cord_invite_accept", json!({ "token": token }))
            .await,
    )["joined"]
        .as_bool()
        .expect("joined")
}

/// A member who joins through a link finds the history read: each chat
/// space's marker at its newest message, none in an empty one, none in a
/// deleted one, and nothing in another kind. What's written after counts,
/// and a chat space created after starts from nothing read.
async fn scenario_a_newcomer_starts_read_through(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let hall = world.space(owner, cord, "chat", "the hall").await;
    let quiet = world.space(owner, cord, "chat", "the quiet room").await;
    let gone = world.space(owner, cord, "chat", "the old room").await;
    world.space(owner, cord, "line", "the stoop").await;
    for body in ["one", "two", "three"] {
        world.send(owner, cord, hall, body).await;
    }
    world.send(owner, cord, gone, "long ago").await;
    let other = create_cord(pool, "the house next door", owner).await.id;
    let elsewhere = world.space(owner, other, "chat", "their hall").await;
    world.send(owner, other, elsewhere, "not yours").await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": gone }),
            )
            .await,
    );

    let newcomer = seed_actor(pool, "join_newcomer").await;
    let (token, _) = mint(pool, cord, owner, None, None, false).await;
    assert!(accept_link(world, newcomer, &token).await);
    assert_eq!(world.unread_in(newcomer, cord, hall).await, (3, 3, 0));
    assert_eq!(world.unread_in(newcomer, cord, quiet).await, (0, 0, 0));
    assert_eq!(
        marker_count(pool, quiet).await,
        0,
        "an empty space has none"
    );
    assert_eq!(
        marker_count(pool, gone).await,
        0,
        "a deleted space has none (its counter went with it)"
    );
    assert_eq!(
        marker_count(pool, elsewhere).await,
        0,
        "another cord's space has none"
    );

    world.send(owner, cord, hall, "four").await;
    assert_eq!(world.unread_in(newcomer, cord, hall).await, (4, 3, 1));
    let later = world.space(owner, cord, "chat", "the new room").await;
    world.send(owner, cord, later, "fresh").await;
    assert_eq!(world.unread_in(newcomer, cord, later).await, (1, 0, 1));
    // the owner, in the cord all along, keeps their own place
    assert_eq!(world.unread_in(owner, cord, hall).await, (4, 0, 0));
}

/// A former member who comes back is moved forward past what was written
/// while they were away; one already in the cord accepting again keeps
/// their place.
async fn scenario_a_former_member_is_moved_forward(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let porch = world.space(owner, cord, "chat", "the porch").await;
    let returner = seed_actor(pool, "join_returner").await;
    add_member(pool, cord, returner, CordRole::Member).await;
    world.send(owner, cord, porch, "before").await;
    world.send(owner, cord, porch, "still before").await;
    assert_eq!(world.read_set(returner, cord, porch, 1).await, 1);
    assert_rpc_ok(
        world
            .call(returner, "cord_leave", json!({ "cord_id": cord }))
            .await,
    );
    for body in ["while away", "and more", "and more still"] {
        world.send(owner, cord, porch, body).await;
    }

    let (token, _) = mint(pool, cord, owner, None, None, false).await;
    assert!(accept_link(world, returner, &token).await);
    assert_eq!(world.unread_in(returner, cord, porch).await, (5, 5, 0));

    // already in: the accept changes nothing, the place included
    world.send(owner, cord, porch, "after").await;
    assert!(!accept_link(world, returner, &token).await);
    assert_eq!(world.unread_in(returner, cord, porch).await, (6, 5, 1));
}

/// A newcomer who redeems a newcomer link, signs up, and accepts starts
/// read through as well.
async fn scenario_a_newcomer_link_starts_read_through(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let gate = world.space(owner, cord, "chat", "the gate").await;
    world.send(owner, cord, gate, "hello").await;
    world.send(owner, cord, gate, "hello again").await;
    let (token, _) = mint(pool, cord, owner, Some(3600), Some(1), true).await;
    redeem(pool, &token, "join_arrival").await.expect("redeem");
    // the signup claims nothing; the accept claims the reservation
    let arrival = seed_actor(pool, "join_arrival").await;
    assert!(accept_link(world, arrival, &token).await);
    assert_eq!(world.unread_in(arrival, cord, gate).await, (2, 2, 0));
}

/// A marker reads back as set, only moves forward, and never passes the
/// space's newest message; with none, everything reads as unread.
async fn scenario_a_marker_round_trips(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let space = world.space(owner, cord, "chat", "the shelf").await;
    assert_eq!(world.unread_in(member, cord, space).await, (0, 0, 0));
    // an empty space holds no place past 0
    assert_eq!(world.read_set(member, cord, space, 3).await, 0);
    for i in 1..=5 {
        world.send(owner, cord, space, &format!("page {i}")).await;
    }
    assert_eq!(world.unread_in(member, cord, space).await, (5, 0, 5));
    assert_eq!(world.read_set(member, cord, space, 2).await, 2);
    assert_eq!(world.unread_in(member, cord, space).await, (5, 2, 3));
    // backward keeps the marker
    assert_eq!(world.read_set(member, cord, space, 1).await, 2);
    assert_eq!(world.read_set(member, cord, space, 0).await, 2);
    // past the newest message is the newest message
    assert_eq!(world.read_set(member, cord, space, 99).await, 5);
    assert_eq!(world.unread_in(member, cord, space).await, (5, 5, 0));
    // the marker is the reader's alone
    assert_eq!(world.unread_in(owner, cord, space).await, (5, 0, 0));
}

/// The reader's own messages and deleted ones aren't unread; a purged
/// author's are.
async fn scenario_unread_leaves_out_own_and_deleted(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let space = world.space(owner, cord, "chat", "the notes").await;
    world.send(member, cord, space, "mine").await;
    world.send(owner, cord, space, "theirs").await;
    let gone = world.send(owner, cord, space, "taken back").await;
    world.send(member, cord, space, "mine again").await;
    assert_eq!(world.unread_in(member, cord, space).await, (4, 0, 2));
    assert_eq!(world.unread_in(owner, cord, space).await, (4, 0, 2));
    // nothing deletes a message yet: stand one in as the CHECK allows
    world
        .pool
        .get()
        .await
        .expect("pool.get")
        .execute(
            "UPDATE cord_chat_message SET deleted_at = NOW(), body = '' WHERE id = $1",
            &[&Uuid::parse_str(gone["id"].as_str().expect("an id")).expect("a uuid")],
        )
        .await
        .expect("mark the message deleted");
    assert_eq!(world.unread_in(member, cord, space).await, (4, 0, 1));
}

/// A count stops at `CORD_CHAT_UNREAD_COUNT_MAX`.
async fn scenario_unread_is_capped(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let space = world.space(owner, cord, "chat", "the flood").await;
    let account = account_of(&world.pool, owner).await;
    let cap = i64::try_from(CORD_CHAT_UNREAD_COUNT_MAX).expect("a count");
    let over = cap + 5;
    for i in 0..over {
        in_tx!(world.pool, |tx| write_message(
            &tx,
            cord,
            space,
            owner,
            account,
            &format!("wave {i}")
        ))
        .expect("the write commits");
    }
    assert_eq!(world.unread_in(member, cord, space).await, (over, 0, cap));
    assert_eq!(world.read_set(member, cord, space, 10).await, 10);
    assert_eq!(
        world.unread_in(member, cord, space).await,
        (over, 10, over - 10)
    );
}

/// The list holds the cord's live chat spaces, oldest first: no line, no
/// deleted space, no other cord's.
async fn scenario_unread_lists_live_chat_spaces(world: &World, cord: Uuid, owner: Uuid) {
    let before: Vec<Uuid> = world
        .unread(owner, cord)
        .await
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    let first = world.space(owner, cord, "chat", "the first").await;
    world.space(owner, cord, "line", "the porch").await;
    let deleted = world.space(owner, cord, "chat", "the gone").await;
    let last = world.space(owner, cord, "chat", "the last").await;
    world.read_set(owner, cord, deleted, 0).await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": deleted }),
            )
            .await,
    );
    let elsewhere = create_cord(&world.pool, "next door", owner).await.id;
    world.space(owner, elsewhere, "chat", "their table").await;
    let listed: Vec<Uuid> = world
        .unread(owner, cord)
        .await
        .into_iter()
        .map(|(id, ..)| id)
        .collect();
    assert_eq!(listed, [before, vec![first, last]].concat());
    // the deleted space keeps its marker beside its messages
    assert_eq!(marker_count(&world.pool, deleted).await, 1);
}

/// Outside the cord is the cord's mask; a space that isn't a live chat space
/// of the cord is no space; a removed member is outside.
async fn scenario_read_state_masks(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let table = world.space(owner, cord, "chat", "the counter").await;
    let outsider = seed_actor(&world.pool, "read_outsider").await;
    let elsewhere_owner = seed_actor(&world.pool, "read_elsewhere").await;
    let elsewhere = create_cord(&world.pool, "far away", elsewhere_owner)
        .await
        .id;
    add_member(&world.pool, elsewhere, member, CordRole::Member).await;
    let foreign = world
        .space(elsewhere_owner, elsewhere, "chat", "their counter")
        .await;
    let line = world.space(owner, cord, "line", "the hall").await;
    let deleted = world.space(owner, cord, "chat", "the closed").await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": deleted }),
            )
            .await,
    );
    let read_set = |space: Uuid| json!({ "cord_id": cord, "space_id": space, "seq": 1 });
    for space in [table, foreign, line, Uuid::nil()] {
        assert_rpc_err(
            &world
                .call(outsider, "cord_chat_read_set", read_set(space))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
    }
    assert_rpc_err(
        &world
            .call(
                outsider,
                "cord_chat_unread_list",
                json!({ "cord_id": cord }),
            )
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
    for space in [foreign, line, deleted, Uuid::nil()] {
        assert_rpc_err(
            &world
                .call(member, "cord_chat_read_set", read_set(space))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_SPACE_NOT_FOUND,
        );
    }

    let leaving = seed_actor(&world.pool, "read_leaving").await;
    add_member(&world.pool, cord, leaving, CordRole::Member).await;
    world.send(owner, cord, table, "read me").await;
    assert_eq!(world.read_set(leaving, cord, table, 1).await, 1);
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_member_remove",
                json!({ "cord_id": cord, "actor_id": leaving }),
            )
            .await,
    );
    for (method, params) in [
        ("cord_chat_read_set", read_set(table)),
        ("cord_chat_unread_list", json!({ "cord_id": cord })),
    ] {
        assert_rpc_err(
            &world.call(leaving, method, params).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
    }
    // the query's own read refuses, past any snapshot of the grant
    let account = account_of(&world.pool, leaving).await;
    let refused = in_tx!(world.pool, |tx| query_cord_chat_read_set(
        &tx, cord, table, leaving, account, 1
    ));
    assert!(
        matches!(refused, Err(CordChatError::CordNotFound)),
        "{refused:?}"
    );
    let refused = in_tx!(world.pool, |tx| query_cord_chat_unread_list(
        &tx, cord, leaving
    ));
    assert!(
        matches!(refused, Err(CordChatError::CordNotFound)),
        "{refused:?}"
    );
    // the gate itself leaves out the cord's line and its deleted chat space
    let seen = in_tx!(world.pool, |tx| query_cord_chat_spaces_for_member(
        &tx, cord, owner
    ))
    .expect("the owner's chat spaces");
    let seen: Vec<Uuid> = seen.iter().map(|space| space.id).collect();
    assert!(seen.contains(&table), "{seen:?}");
    assert!(!seen.contains(&line), "{seen:?}");
    assert!(!seen.contains(&deleted), "{seen:?}");
    // leaving keeps the marker, which nothing reads while they're out
    assert_eq!(marker_count(&world.pool, table).await, 1);
}

/// A purge of the reader takes their markers with their actor.
async fn scenario_a_purge_takes_the_markers(world: &World, cord: Uuid, owner: Uuid) {
    let space = world.space(owner, cord, "chat", "the visitors").await;
    let visitor = seed_actor(&world.pool, "read_visitor").await;
    add_member(&world.pool, cord, visitor, CordRole::Member).await;
    world.send(owner, cord, space, "welcome").await;
    assert_eq!(world.read_set(visitor, cord, space, 1).await, 1);
    assert_eq!(marker_count(&world.pool, space).await, 1);
    let account = account_of(&world.pool, visitor).await;
    Remover::seed(&world.pool)
        .await
        .purge(&world.pool, account)
        .await
        .expect("the purge commits");
    assert_eq!(marker_count(&world.pool, space).await, 0);
}

/// How many read markers `space` holds.
async fn marker_count(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_read_marker WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count the markers")
        .get(0)
}

async fn scenario_a_message_round_trips(world: &World, cord: Uuid, table: Uuid, member: Uuid) {
    let message = world.send(member, cord, table, "  hello, table \n").await;
    assert_eq!(message["space_id"], json!(table));
    assert_eq!(message["seq"], 1);
    assert_eq!(message["author_id"], json!(member));
    assert_eq!(message["body"], "hello, table");
    for absent in ["edited_at", "deleted_at"] {
        assert_eq!(message[absent], Value::Null, "{absent}");
    }
    let keys: Vec<&String> = message.as_object().expect("an object").keys().collect();
    assert_eq!(
        keys,
        [
            "author_id",
            "body",
            "created_at",
            "deleted_at",
            "edited_at",
            "id",
            "nonce",
            "seq",
            "space_id"
        ]
    );
    let listed = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": table }),
            )
            .await,
    );
    assert_eq!(listed, json!({ "messages": [message], "has_more": false }));
}

async fn scenario_the_body_rules_hold(world: &World, cord: Uuid, table: Uuid, member: Uuid) {
    let too_long = "x".repeat(CORD_CHAT_MESSAGE_MAX + 1);
    for body in ["", " \n ", "\u{200B}\u{FE0F}", too_long.as_str()] {
        assert_rpc_err(
            &world
                .call(
                    member,
                    "cord_chat_message_create",
                    json!({ "cord_id": cord, "space_id": table, "body": body }),
                )
                .await,
            StatusCode::BAD_REQUEST,
            ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
        );
    }
    let longest = "🌊".repeat(CORD_CHAT_MESSAGE_MAX);
    let message = world
        .send(member, cord, table, &format!("\u{FEFF}{longest}\u{3000}"))
        .await;
    assert_eq!(message["body"], longest.as_str());
    // nothing refused took a number
    assert_eq!(message["seq"], 2);
}

/// Writes to one space from several tasks at once: every one commits, and
/// the space's numbers are exactly one to their count. This shows the
/// property only on PostgreSQL, whose writes overlap; pglet runs them one
/// at a time, so there `writes_to_one_space_wait_at_its_counter` is what
/// holds the counter to its lock.
async fn scenario_seq_is_gap_free_under_concurrent_writes(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    const TASKS: usize = 6;
    const EACH: usize = 5;
    let space = world.space(owner, cord, "chat", "the rush").await;
    let mut tasks = Vec::new();
    for task in 0..TASKS {
        let pool = world.pool.clone();
        let (author, account) = if task % 2 == 0 {
            (owner, account_of(&pool, owner).await)
        } else {
            (member, account_of(&pool, member).await)
        };
        tasks.push(tokio::spawn(async move {
            let mut seqs = Vec::new();
            for i in 0..EACH {
                let body = format!("task {task} message {i}");
                let message = in_tx!(pool, |tx| write_message(
                    &tx, cord, space, author, account, &body
                ))
                .expect("the write commits");
                seqs.push(message.seq);
            }
            seqs
        }));
    }
    let mut seqs = Vec::new();
    for task in tasks {
        let written = task.await.expect("the task");
        // each task's own writes come back in its order
        assert!(
            written.windows(2).all(|pair| pair[0] < pair[1]),
            "{written:?}"
        );
        seqs.extend(written);
    }
    seqs.sort_unstable();
    let count = i64::try_from(TASKS * EACH).expect("a count");
    assert_eq!(seqs, (1..=count).collect::<Vec<_>>());
    let (listed, has_more) = world
        .list(owner, cord, space, json!({ "after_seq": 0, "limit": 200 }))
        .await;
    assert_eq!(listed, seqs);
    assert!(!has_more);
}

async fn scenario_a_list_pages_both_ways(world: &World, cord: Uuid, owner: Uuid) {
    let space = world.space(owner, cord, "chat", "the ledger").await;
    for i in 1..=10 {
        world.send(owner, cord, space, &format!("entry {i}")).await;
    }
    let cases = [
        // the newest first, then older below each page's last
        (json!({ "limit": 3 }), vec![10, 9, 8], true),
        (json!({ "before_seq": 8, "limit": 3 }), vec![7, 6, 5], true),
        (json!({ "before_seq": 3, "limit": 3 }), vec![2, 1], false),
        (json!({ "before_seq": 1 }), vec![], false),
        // a page exactly as long as what's left
        (json!({ "before_seq": 4, "limit": 3 }), vec![3, 2, 1], false),
        (json!({ "after_seq": 7, "limit": 3 }), vec![8, 9, 10], false),
        (json!({}), (1..=10).rev().collect(), false),
        // catching up: the ones after, oldest first
        (
            json!({ "after_seq": 0, "limit": 4 }),
            vec![1, 2, 3, 4],
            true,
        ),
        (json!({ "after_seq": 7 }), vec![8, 9, 10], false),
        (json!({ "after_seq": 10 }), vec![], false),
        // a window: after one, below the other, oldest first
        (
            json!({ "after_seq": 2, "before_seq": 6 }),
            vec![3, 4, 5],
            false,
        ),
        (
            json!({ "after_seq": 2, "before_seq": 6, "limit": 2 }),
            vec![3, 4],
            true,
        ),
    ];
    for (page, seqs, has_more) in cases {
        assert_eq!(
            world.list(owner, cord, space, page.clone()).await,
            (seqs, has_more),
            "{page}"
        );
    }
}

async fn scenario_the_masks(world: &World, cord: Uuid, table: Uuid, owner: Uuid, member: Uuid) {
    let outsider = seed_actor(&world.pool, "chat_outsider").await;
    let elsewhere_owner = seed_actor(&world.pool, "chat_elsewhere").await;
    let elsewhere = create_cord(&world.pool, "elsewhere", elsewhere_owner)
        .await
        .id;
    add_member(&world.pool, elsewhere, member, CordRole::Member).await;
    let foreign = world
        .space(elsewhere_owner, elsewhere, "chat", "their table")
        .await;
    let line = world.space(owner, cord, "line", "the den").await;
    let deleted = world.space(owner, cord, "chat", "the old table").await;
    world.send(owner, cord, deleted, "still here?").await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": deleted }),
            )
            .await,
    );
    // the delete took the space's counter with it; its messages stay
    let counters: i64 = world
        .pool
        .get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_chat_space WHERE space_id = $1",
            &[&deleted],
        )
        .await
        .expect("count the counters")
        .get(0);
    assert_eq!(counters, 0);
    assert_eq!(message_count(&world.pool, deleted).await, 1);

    let both = |space: Uuid| {
        [
            (
                "cord_chat_message_create",
                json!({ "cord_id": cord, "space_id": space, "body": "hi", "nonce": "a-mask" }),
            ),
            (
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            ),
        ]
    };
    // outside the cord: the cord's mask, whatever space is named
    for space in [table, foreign, line, Uuid::nil()] {
        for (method, params) in both(space) {
            assert_rpc_err(
                &world.call(outsider, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_NOT_FOUND,
            );
        }
    }
    // in the cord: no such chat space, a member of the other cord included
    for space in [foreign, line, deleted, Uuid::nil()] {
        for (method, params) in both(space) {
            assert_rpc_err(
                &world.call(member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_SPACE_NOT_FOUND,
            );
        }
    }
}

async fn scenario_a_removed_member_is_refused(world: &World, cord: Uuid, table: Uuid, owner: Uuid) {
    let leaving = seed_actor(&world.pool, "chat_leaving").await;
    add_member(&world.pool, cord, leaving, CordRole::Member).await;
    world.send(leaving, cord, table, "bye for now").await;
    let account = account_of(&world.pool, leaving).await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_member_remove",
                json!({ "cord_id": cord, "actor_id": leaving }),
            )
            .await,
    );
    assert_rpc_err(
        &world
            .call(
                leaving,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": table }),
            )
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
    // the query's own read refuses, past any snapshot of the grant
    let refused = in_tx!(world.pool, |tx| write_message(
        &tx, cord, table, leaving, account, "one more"
    ));
    assert!(
        matches!(refused, Err(CordChatError::CordNotFound)),
        "{refused:?}"
    );
}

async fn scenario_a_purge_keeps_the_messages(world: &World, cord: Uuid, owner: Uuid) {
    let space = world.space(owner, cord, "chat", "the guestbook").await;
    let guest = seed_actor(&world.pool, "chat_guest").await;
    add_member(&world.pool, cord, guest, CordRole::Member).await;
    let written = world.send(guest, cord, space, "thanks for having me").await;
    let account = account_of(&world.pool, guest).await;
    Remover::seed(&world.pool)
        .await
        .purge(&world.pool, account)
        .await
        .expect("the purge commits");
    let listed = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            )
            .await,
    );
    let mut kept = written;
    kept["author_id"] = Value::Null;
    assert_eq!(listed["messages"], json!([kept]));
}

/// A create repeating its author's nonce in a space answers the message
/// that nonce wrote, whatever its body, writing nothing and taking no
/// number; the same nonce from another author, or in another space, is a
/// message of its own.
async fn scenario_a_nonce_makes_a_create_idempotent(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let space = world.space(owner, cord, "chat", "the retries").await;
    let elsewhere = world.space(owner, cord, "chat", "the elsewhere").await;
    let create = |actor: Uuid, space: Uuid, body: &'static str| async move {
        assert_rpc_ok(
            world
                .call(
                    actor,
                    "cord_chat_message_create",
                    json!({ "cord_id": cord, "space_id": space, "body": body, "nonce": "retry-1" }),
                )
                .await,
        )["message"]
            .clone()
    };
    let first = create(member, space, "once").await;
    assert_eq!(first["nonce"], "retry-1");
    assert_eq!(first["seq"], 1);
    // a retry, and one that changed its body meanwhile, answer the first
    assert_eq!(create(member, space, "once").await, first);
    assert_eq!(create(member, space, "twice?").await, first);
    assert_eq!(message_count(&world.pool, space).await, 1);
    // another author's nonce, and another space, are their own
    let owners = create(owner, space, "mine").await;
    assert_eq!(owners["seq"], 2, "the repeats took no number");
    assert_ne!(owners["id"], first["id"]);
    let other = create(member, elsewhere, "over here").await;
    assert_eq!(other["seq"], 1);
    assert_eq!(message_count(&world.pool, space).await, 2);
    // a later message's place follows on with no gap
    let next = world.send(member, cord, space, "and on").await;
    assert_eq!(next["seq"], 3);
}

/// Two authors' messages under one nonce in one space both survive the
/// purges that null their authors: the uniqueness is per live author, and
/// null authors never collide.
async fn scenario_purged_authors_never_collide(world: &World, cord: Uuid, owner: Uuid) {
    let space = world.space(owner, cord, "chat", "the shared nonce").await;
    let mut accounts = Vec::new();
    for name in ["nonce_guest_a", "nonce_guest_b"] {
        let guest = seed_actor(&world.pool, name).await;
        add_member(&world.pool, cord, guest, CordRole::Member).await;
        assert_rpc_ok(
            world
                .call(
                    guest,
                    "cord_chat_message_create",
                    json!({ "cord_id": cord, "space_id": space, "body": name, "nonce": "shared" }),
                )
                .await,
        );
        accounts.push(account_of(&world.pool, guest).await);
    }
    let remover = Remover::seed(&world.pool).await;
    for account in accounts {
        remover
            .purge(&world.pool, account)
            .await
            .expect("the purge commits");
    }
    let listed = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            )
            .await,
    );
    let kept: Vec<(&Value, &Value)> = listed["messages"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|m| (&m["author_id"], &m["nonce"]))
        .collect();
    assert_eq!(
        kept,
        [
            (&Value::Null, &json!("shared")),
            (&Value::Null, &json!("shared"))
        ]
    );
}

/// How many messages `space` holds, deleted space or not.
async fn message_count(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_chat_message WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count the messages")
        .get(0)
}

/// Two writes to one space meet at its counter: the second waits for the
/// first to commit and takes the next number; a write to another space
/// doesn't wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn writes_to_one_space_wait_at_its_counter() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "counter_owner").await;
    let account = account_of(pool, owner).await;
    let cord = create_cord(pool, "counter", owner).await.id;
    let space = world.space(owner, cord, "chat", "the queue").await;
    let elsewhere = world.space(owner, cord, "chat", "the side").await;

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = write_message(&first, cord, space, owner, account, "first")
        .await
        .expect("the first write");
    // another space's counter is its own
    let aside = in_tx!(pool, |tx| write_message(
        &tx, cord, elsewhere, owner, account, "aside"
    ))
    .expect("a write elsewhere doesn't wait");
    assert_eq!(aside.seq, 1);
    let second = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| write_message(
                &tx, cord, space, owner, account, "second"
            ))
        }
    });
    until_blocked_by(pool, first_pid, "the second write waits at the counter").await;
    first.commit().await.expect("the first commits");
    let second = second.await.expect("the task").expect("the second commits");
    assert_eq!((held.seq, second.seq), (1, 2));
}

/// Two creates with one nonce from one author meet at the counter: the
/// second waits for the first to commit, then answers its message, writing
/// nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_repeated_nonce_waits_at_the_counter_and_finds_the_first() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "repeat_owner").await;
    let account = account_of(pool, owner).await;
    let cord = create_cord(pool, "repeat", owner).await.id;
    let space = world.space(owner, cord, "chat", "the echo").await;
    let draft = move |body: &'static str| CordChatMessageDraft {
        cord_id: cord,
        space_id: space,
        author_id: owner,
        author_account_id: account,
        body,
        nonce: "echo",
    };

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = query_cord_chat_message_create(&first, &draft("first"))
        .await
        .expect("the first write");
    assert!(held.created);
    let repeat = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_chat_message_create(
                &tx,
                &draft("again")
            ))
        }
    });
    until_blocked_by(pool, first_pid, "the repeat waits at the counter").await;
    first.commit().await.expect("the first commits");
    let repeated = repeat.await.expect("the task").expect("the repeat commits");
    assert!(!repeated.created);
    assert_eq!(repeated.message, held.message);
    assert_eq!(message_count(pool, space).await, 1);
}

/// A write and a delete of its space, on real row locks, which only
/// PostgreSQL shows waiting: no message commits into a space after its
/// delete.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_and_a_delete_of_its_space_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_delete_waits_out_a_write_at_the_counter(&world).await;
    scenario_a_write_after_the_delete_finds_no_space(&world).await;
}

/// The write holds the counter first: the delete, through the verb, waits
/// on it, and the message lands before the delete commits.
async fn scenario_a_delete_waits_out_a_write_at_the_counter(world: &World) {
    let pool = &world.pool;
    let owner = seed_actor(pool, "write_then_delete_owner").await;
    let account = account_of(pool, owner).await;
    let cord = create_cord(pool, "write then delete", owner).await.id;
    let space = world.space(owner, cord, "chat", "the porch").await;

    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    write_message(&write, cord, space, owner, account, "last word")
        .await
        .expect("the write");
    let deleting = tokio::spawn({
        let pool = pool.clone();
        let options = world.options.clone();
        async move {
            let account = account_of(&pool, owner).await;
            perform_as(
                &options,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": space }),
                account,
                CredentialType::Session,
            )
            .await
        }
    });
    until_blocked_by(pool, write_pid, "the delete waits at the counter").await;
    write.commit().await.expect("the write commits");
    assert_rpc_ok(deleting.await.expect("the delete task"));
    assert_eq!(message_count(pool, space).await, 1);
}

/// The delete holds the counter first (the verb's steps, held open: the
/// space's cell, then its kind's rows): the write passes the gate, which
/// still sees the space, waits at the counter, and then finds none, so it
/// writes nothing.
async fn scenario_a_write_after_the_delete_finds_no_space(world: &World) {
    let pool = &world.pool;
    let owner = seed_actor(pool, "delete_then_write_owner").await;
    let account = account_of(pool, owner).await;
    let cord = create_cord(pool, "delete then write", owner).await.id;
    let space = world.space(owner, cord, "chat", "the porch").await;

    let mut delete_client = pool.get().await.expect("pool.get");
    let delete = delete_client.transaction().await.expect("begin");
    let delete_pid = backend_pid(&delete).await;
    query_cord_space_delete(&delete, cord, space, owner, CordKindMounts::ALL)
        .await
        .expect("the space's delete");
    query_cord_chat_space_delete(&delete, space)
        .await
        .expect("the counter's delete");
    let writing = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| write_message(
                &tx, cord, space, owner, account, "too late"
            ))
        }
    });
    until_blocked_by(pool, delete_pid, "the write waits at the counter").await;
    delete.commit().await.expect("the delete commits");
    let written = writing.await.expect("the write task");
    assert!(
        matches!(written, Err(CordChatError::SpaceNotFound)),
        "{written:?}"
    );
    assert_eq!(message_count(pool, space).await, 0);
}

/// The races between a write and a purge of its author, on real row locks,
/// which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_and_a_purge_of_its_author_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_write_waits_out_a_purge_of_its_author(&world).await;
    scenario_a_purge_waits_out_a_write_of_its_author(&world).await;
}

/// The purge holds the author's account first: the write waits on it
/// holding nothing, then finds no member and writes nothing.
async fn scenario_a_write_waits_out_a_purge_of_its_author(world: &World) {
    let pool = &world.pool;
    let owner = seed_actor(pool, "purge_first_owner").await;
    let (account, author) = fuz_testing::seed_account_actor(pool, "purge_first_author").await;
    let cord = create_cord(pool, "purge first", owner).await.id;
    add_member(pool, cord, author, CordRole::Member).await;
    let space = world.space(owner, cord, "chat", "the porch").await;

    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let writing = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| write_message(
                &tx,
                cord,
                space,
                author,
                account,
                "am I here?"
            ))
        }
    });
    until_blocked_by(pool, purge_pid, "the write waits on the author's account").await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let written = writing.await.expect("the write task");
    assert!(
        matches!(written, Err(CordChatError::CordNotFound)),
        "{written:?}"
    );
    assert_eq!(
        world.list(owner, cord, space, json!({})).await,
        (vec![], false)
    );
}

/// The write holds the author's account first: the purge waits on it, then
/// commits after it, nulling the new message's author.
async fn scenario_a_purge_waits_out_a_write_of_its_author(world: &World) {
    let pool = &world.pool;
    let owner = seed_actor(pool, "write_first_owner").await;
    let (account, author) = fuz_testing::seed_account_actor(pool, "write_first_author").await;
    let cord = create_cord(pool, "write first", owner).await.id;
    add_member(pool, cord, author, CordRole::Member).await;
    let space = world.space(owner, cord, "chat", "the porch").await;

    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    let message = write_message(&write, cord, space, author, account, "just in time")
        .await
        .expect("the write");
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, write_pid, "the purge waits on the write").await;
    write.commit().await.expect("the write commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let listed = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            )
            .await,
    );
    assert_eq!(listed["messages"][0]["id"], json!(message.id));
    assert_eq!(listed["messages"][0]["author_id"], Value::Null);
    assert_eq!(listed["messages"][0]["body"], "just in time");
}
