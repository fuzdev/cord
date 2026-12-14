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
//! purged authors' nonces never collide. Edits and deletes: an edit keeps
//! the body it replaced as a revision and bumps the message's `revision`, an
//! author's delete leaves a tombstone in the message's place with its
//! revisions gone, an edit to the same body or a repeated delete changes
//! nothing, a create repeating a deleted message's nonce answers the
//! tombstone, owners and stewards delete others' messages by the removal
//! tiers against the author's role now or a former author's newest grant's
//! (a purged author's by either), each such delete audited with ids alone,
//! a tombstone refusing a delete from anyone who couldn't delete the
//! message and not found to anyone's edit, only the author edits, the same
//! masks plus `cord_chat_message_not_found` for a message the space doesn't
//! hold, and a removed author changes nothing; a purge of the author
//! against an author's edit and against a moderator's delete, and a space
//! delete against an edit, each wait the other out (PostgreSQL only). Read
//! state: a marker set and read back, only moving forward and never past the
//! space's newest message; the unread count leaving out the reader's own
//! messages and deleted ones, capped, and listing live chat spaces only; the
//! same masks, a removed member refused; and a purge taking the reader's
//! markers with it. A joiner starts read through: an accept, through an
//! ordinary link or a newcomer one, sets their marker in each live chat space
//! to its newest message, moves a returning former member's forward, and leaves
//! alone the place of one already in the cord; a space created after starts
//! them at nothing read. Mentions: a body's `@username`s resolved against the
//! cord's live members and answered as `mentions` by the create, the list,
//! and a nonce's repeat; the author's own account, a stranger, a former
//! member, and an unknown name left out; every live actor of a name in the
//! cord mentioned; the cap; an edit recomputing them, a no-op only when the
//! body and the mentions both match; a delete and a purge dropping the rows;
//! the unread list's `mentions` past the marker, capped; in a restricted
//! space, only its viewers mentioned, an edit following its list; and a write
//! mentioning a member and a purge of that member each waiting the other out
//! (PostgreSQL only). Reactions: added and removed, each answering the
//! message's whole set and a higher `reaction_revision`, listed in the
//! palette's order with each emoji's actors in the order they reacted; a
//! repeat changing nothing; anything off the palette refused at params; the
//! same masks; a tombstone taking none; a delete dropping them and bumping
//! `reaction_revision`, an edit leaving them; a purge of a reactor taking
//! theirs without a bump; a removed reactor refused, their reactions kept;
//! and, on PostgreSQL only, a reaction and a purge of the reactor, and a
//! moderator's delete and a purge of a member who reacted and is mentioned,
//! each waiting the other out.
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
    redeem, seed_actor, tables_waited_on,
};
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_chat_actions::{
    ERROR_CORD_CHAT_MESSAGE_BODY_INVALID, ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
    ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
};
use cord_server::cord_chat_queries::{
    CORD_CHAT_MESSAGE_MAX, CORD_CHAT_UNREAD_COUNT_MAX, CordChatError, CordChatMessageDraft,
    CordChatMessageRow, CordChatMessageTarget, query_cord_chat_message_create,
    query_cord_chat_message_delete, query_cord_chat_message_update, query_cord_chat_reaction_set,
    query_cord_chat_read_set, query_cord_chat_unread_list,
};
use cord_server::cord_mention_queries::CORD_MENTION_MAX;
use cord_server::cord_reactions::CORD_REACTION_EMOJIS;
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_counter_queries::{CordCountedKind, query_cord_space_counter_delete};
use cord_server::cord_space_gate::query_cord_spaces_for_member;
use cord_server::cord_space_queries::{CordKindMounts, CordSpaceKind, query_cord_space_delete};
use cord_server::cord_space_write::CordSpaceWriter;
use cord_server::router::cord_server_action_specs;
use fuz_actions::perform_action::PerformActionOptions;
use fuz_auth::{CredentialType, ROLE_ADMIN};
use fuz_db::Pool;
use fuz_testing::{
    assert_rpc_err, assert_rpc_ok, backend_pid, dispatch_options, grant_role, in_tx, perform_as,
    rpc_refusal, until_blocked_by,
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
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: author,
                account_id: account,
            },
            body,
            nonce: &nonce,
            attachments: &[],
        },
    )
    .await?;
    assert!(created.written.is_some(), "a fresh nonce writes");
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

    /// Edit `message` in `space` to `body` as `actor`.
    async fn edit(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        message: &Value,
        body: &str,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        self.call(
            actor,
            "cord_chat_message_update",
            json!({ "cord_id": cord, "space_id": space, "message_id": message["id"], "body": body }),
        )
        .await
    }

    /// Delete `message` in `space` as `actor`.
    async fn delete(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        message: &Value,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        self.call(
            actor,
            "cord_chat_message_delete",
            json!({ "cord_id": cord, "space_id": space, "message_id": message["id"] }),
        )
        .await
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
async fn chat_messages_are_edited_and_deleted() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "edit_owner").await;
    let member = seed_actor(pool, "edit_member").await;
    let cord = create_cord(pool, "the workshop", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let bench = world.space(owner, cord, "chat", "the bench").await;

    scenario_an_edit_keeps_the_prior_body(&world, cord, bench, member).await;
    scenario_a_delete_leaves_a_tombstone(&world, cord, bench, member).await;
    scenario_who_deletes_whose(&world, cord, owner).await;
    scenario_only_the_author_edits(&world, cord, bench, owner, member).await;
    scenario_the_change_masks(&world, cord, bench, owner, member).await;
    scenario_a_removed_author_changes_nothing(&world, cord, bench, owner).await;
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
    assert_rpc_ok(world.delete(owner, cord, space, &gone).await);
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
        &tx,
        &CordSpaceWriter {
            cord_id: cord,
            space_id: table,
            actor_id: leaving,
            account_id: account
        },
        1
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
    let seen = in_tx!(world.pool, |tx| query_cord_spaces_for_member(
        &tx,
        cord,
        owner,
        CordSpaceKind::Chat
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
    assert_eq!(message["revision"], 0);
    for absent in ["edited_at", "deleted_at", "deleted_by_author"] {
        assert_eq!(message[absent], Value::Null, "{absent}");
    }
    let keys: Vec<&String> = message.as_object().expect("an object").keys().collect();
    assert_eq!(
        keys,
        [
            "attachments",
            "author_id",
            "body",
            "created_at",
            "deleted_at",
            "deleted_by_author",
            "edited_at",
            "id",
            "mentions",
            "nonce",
            "reaction_revision",
            "reactions",
            "revision",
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
                    // a blank body is refused once the fields pass, as the
                    // twin's input check runs, so with a good nonce
                    json!({ "cord_id": cord, "space_id": table, "body": body, "nonce": "rules" }),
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

/// `message`'s kept revisions, oldest first: each `(revision, body)`.
async fn revisions(pool: &Pool, message: &Value) -> Vec<(i32, String)> {
    let id: Uuid = serde_json::from_value(message["id"].clone()).expect("a message id");
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT revision, body FROM cord_chat_revision WHERE message_id = $1
             ORDER BY revision",
            &[&id],
        )
        .await
        .expect("read the revisions")
        .iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect()
}

/// The metadata of every `cord_chat_message_delete` audit event naming
/// `message`.
async fn delete_audits(pool: &Pool, message: &Value) -> Vec<Value> {
    let id = message["id"].as_str().expect("a message id").to_owned();
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT metadata::text FROM audit_log
             WHERE event_type = 'cord_chat_message_delete' AND metadata->>'message_id' = $1",
            &[&id],
        )
        .await
        .expect("read the audit log")
        .iter()
        .map(|row| serde_json::from_str(&row.get::<_, String>(0)).expect("metadata"))
        .collect()
}

/// An edit replaces the body, keeps the one it replaced as a revision,
/// bumps `revision`, and stamps `edited_at`; the list shows the edit. An
/// edit to the body it has (once trimmed) changes nothing, and the body
/// rules hold as for a create. Edits aren't audited.
async fn scenario_an_edit_keeps_the_prior_body(
    world: &World,
    cord: Uuid,
    bench: Uuid,
    member: Uuid,
) {
    let message = world.send(member, cord, bench, "a first try").await;
    assert_eq!(message["revision"], 0);
    assert_eq!(message["deleted_by_author"], Value::Null);
    let edited = assert_rpc_ok(
        world
            .edit(member, cord, bench, &message, " a second try \n")
            .await,
    )["message"]
        .clone();
    assert_eq!(edited["body"], "a second try");
    assert_eq!(edited["revision"], 1);
    assert!(edited["edited_at"].is_string(), "{edited}");
    for same in [
        "id",
        "seq",
        "author_id",
        "created_at",
        "nonce",
        "deleted_at",
    ] {
        assert_eq!(edited[same], message[same], "{same}");
    }
    let again = assert_rpc_ok(
        world
            .edit(member, cord, bench, &message, "a third try")
            .await,
    )["message"]
        .clone();
    assert_eq!(again["revision"], 2);
    assert_eq!(
        revisions(&world.pool, &message).await,
        [
            (0, "a first try".to_owned()),
            (1, "a second try".to_owned())
        ]
    );
    // the body it has, however it's padded, is no change
    let unchanged = assert_rpc_ok(
        world
            .edit(member, cord, bench, &message, "\u{3000}a third try ")
            .await,
    )["message"]
        .clone();
    assert_eq!(unchanged, again);
    assert_eq!(revisions(&world.pool, &message).await.len(), 2);
    for body in ["", " \n ", "\u{200B}"] {
        assert_rpc_err(
            &world.edit(member, cord, bench, &message, body).await,
            StatusCode::BAD_REQUEST,
            ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
        );
    }
    let listed = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": bench, "limit": 1 }),
            )
            .await,
    );
    assert_eq!(listed["messages"], json!([again]));
    assert!(delete_audits(&world.pool, &message).await.is_empty());
}

/// An author's delete empties the body, drops the revisions, bumps
/// `revision`, and says the author took it down; the tombstone keeps its
/// place in the list, a repeat changes nothing, an edit of it is not
/// found, and a create repeating its nonce answers the tombstone. An
/// author's own delete isn't audited.
async fn scenario_a_delete_leaves_a_tombstone(
    world: &World,
    cord: Uuid,
    bench: Uuid,
    member: Uuid,
) {
    let message = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_create",
                json!({ "cord_id": cord, "space_id": bench, "body": "oops", "nonce": "oops-1" }),
            )
            .await,
    )["message"]
        .clone();
    assert_rpc_ok(world.edit(member, cord, bench, &message, "oops!").await);
    let tombstone =
        assert_rpc_ok(world.delete(member, cord, bench, &message).await)["message"].clone();
    assert_eq!(tombstone["body"], "");
    assert_eq!(tombstone["revision"], 2);
    assert_eq!(tombstone["deleted_by_author"], true);
    assert!(tombstone["deleted_at"].is_string(), "{tombstone}");
    for same in ["id", "seq", "author_id", "nonce", "created_at"] {
        assert_eq!(tombstone[same], message[same], "{same}");
    }
    assert!(tombstone["edited_at"].is_string(), "the edit's time stays");
    assert!(revisions(&world.pool, &message).await.is_empty());
    let seq = tombstone["seq"].as_i64().expect("a seq");
    let listed = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": bench, "after_seq": seq - 1, "limit": 1 }),
            )
            .await,
    );
    assert_eq!(listed["messages"], json!([tombstone]));
    // a repeat answers the tombstone, changing nothing
    assert_eq!(
        assert_rpc_ok(world.delete(member, cord, bench, &message).await)["message"],
        tombstone
    );
    assert_rpc_err(
        &world
            .edit(member, cord, bench, &message, "back again")
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
    );
    // the nonce still names it
    let repeat = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_create",
                json!({ "cord_id": cord, "space_id": bench, "body": "oops", "nonce": "oops-1" }),
            )
            .await,
    )["message"]
        .clone();
    assert_eq!(repeat, tombstone);
    assert!(delete_audits(&world.pool, &message).await.is_empty());
}

/// Owners and stewards delete others' messages by the removal tiers,
/// against the author's role now, or a former author's newest grant's, as a
/// ban judges them: an owner deletes anyone's, another owner's and a former
/// owner's included, a steward only a plain member's, current or former, and
/// either a purged author's; a plain member deletes none. Each moderated
/// delete is audited with ids alone and says the author didn't take it
/// down. A tombstone is no one's to delete again but those who could delete
/// the message: a repeat by them changes nothing, anyone else is refused,
/// and anyone's edit of it is not found, ahead of whose it is.
async fn scenario_who_deletes_whose(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let floor = world.space(owner, cord, "chat", "the floor").await;
    let steward = seed_actor(pool, "tier_steward").await;
    let member = seed_actor(pool, "tier_member").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, member, CordRole::Member).await;
    // each author writes one message for the steward to try and one for the
    // owner, then the former ones leave and the purged one is purged
    let mut authored = Vec::new();
    for (name, role) in [
        ("tier_co_owner", CordRole::Owner),
        ("tier_other_steward", CordRole::Steward),
        ("tier_other_member", CordRole::Member),
        ("tier_former_owner", CordRole::Owner),
        ("tier_former_steward", CordRole::Steward),
        ("tier_former_member", CordRole::Member),
        ("tier_purged", CordRole::Member),
    ] {
        let author = seed_actor(pool, name).await;
        add_member(pool, cord, author, role).await;
        let for_steward = world.send(author, cord, floor, name).await;
        let for_owner = world.send(author, cord, floor, name).await;
        authored.push((name, author, for_steward, for_owner));
    }
    for (name, author, ..) in &authored {
        if name.starts_with("tier_former") {
            assert_rpc_ok(
                world
                    .call(*author, "cord_leave", json!({ "cord_id": cord }))
                    .await,
            );
        } else if *name == "tier_purged" {
            Remover::seed(pool)
                .await
                .purge(pool, account_of(pool, *author).await)
                .await
                .expect("the purge commits");
        }
    }
    let refused = |result: Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError>| {
        assert_rpc_err(
            &result,
            StatusCode::FORBIDDEN,
            ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
        );
    };
    let deleted = |message: &Value, tombstone: &Value| {
        assert_eq!(tombstone["deleted_by_author"], false);
        assert_eq!(tombstone["body"], "");
        json!({
            "cord_id": cord,
            "space_id": floor,
            "message_id": message["id"],
            "seq": message["seq"],
            "author_id": tombstone["author_id"],
        })
    };
    for (name, _, for_steward, for_owner) in &authored {
        // a plain member deletes no one's
        refused(world.delete(member, cord, floor, for_steward).await);
        // a steward deletes a plain member's, current, former, or purged
        let steward_may = matches!(
            *name,
            "tier_other_member" | "tier_former_member" | "tier_purged"
        );
        if steward_may {
            let tombstone =
                assert_rpc_ok(world.delete(steward, cord, floor, for_steward).await)["message"]
                    .clone();
            assert_eq!(
                delete_audits(pool, for_steward).await,
                [deleted(for_steward, &tombstone)],
                "{name}"
            );
            // the tombstone: the steward's repeat changes nothing, a
            // member's is refused, and an edit is not found
            assert_eq!(
                assert_rpc_ok(world.delete(steward, cord, floor, for_steward).await)["message"],
                tombstone,
                "{name}"
            );
            refused(world.delete(member, cord, floor, for_steward).await);
            assert_eq!(delete_audits(pool, for_steward).await.len(), 1, "{name}");
            assert_rpc_err(
                &world.edit(member, cord, floor, for_steward, "back").await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
            );
        } else {
            refused(world.delete(steward, cord, floor, for_steward).await);
        }
        // an owner deletes anyone's
        let tombstone =
            assert_rpc_ok(world.delete(owner, cord, floor, for_owner).await)["message"].clone();
        assert_eq!(
            delete_audits(pool, for_owner).await,
            [deleted(for_owner, &tombstone)],
            "{name}"
        );
        // a steward may not delete an owner's tombstone either
        if !steward_may {
            refused(world.delete(steward, cord, floor, for_owner).await);
        }
    }
    assert_eq!(
        world.list(owner, cord, floor, json!({})).await.0.len(),
        authored.len() * 2,
        "every message keeps its place"
    );
}

/// Nobody edits another's message, whatever their role, and a purged
/// author's message is no one's to edit.
async fn scenario_only_the_author_edits(
    world: &World,
    cord: Uuid,
    bench: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let members = world.send(member, cord, bench, "mine to change").await;
    assert_rpc_err(
        &world.edit(owner, cord, bench, &members, "not yours").await,
        StatusCode::FORBIDDEN,
        ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
    );
    let guest = seed_actor(pool, "edit_guest").await;
    add_member(pool, cord, guest, CordRole::Member).await;
    let guests = world.send(guest, cord, bench, "passing through").await;
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, guest).await)
        .await
        .expect("the purge commits");
    for editor in [owner, member] {
        assert_rpc_err(
            &world.edit(editor, cord, bench, &guests, "rewritten").await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
        );
    }
}

/// Outside the cord, the cord's mask for both verbs; in it, a space that
/// isn't a live chat space of the cord is `cord_space_not_found`, and a
/// message the named space doesn't hold (another space's, another cord's,
/// a nil id) is `cord_chat_message_not_found`.
async fn scenario_the_change_masks(
    world: &World,
    cord: Uuid,
    bench: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let outsider = seed_actor(pool, "edit_outsider").await;
    let elsewhere_owner = seed_actor(pool, "edit_elsewhere").await;
    let elsewhere = create_cord(pool, "the other workshop", elsewhere_owner)
        .await
        .id;
    add_member(pool, elsewhere, member, CordRole::Member).await;
    let foreign = world
        .space(elsewhere_owner, elsewhere, "chat", "their bench")
        .await;
    let foreigns = world.send(member, elsewhere, foreign, "over there").await;
    let shelf = world.space(owner, cord, "chat", "the shelf").await;
    let shelfs = world.send(member, cord, shelf, "on the shelf").await;
    let line = world.space(owner, cord, "line", "the radio").await;
    let gone = world.space(owner, cord, "chat", "the old bench").await;
    let gones = world.send(member, cord, gone, "left behind").await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": gone }),
            )
            .await,
    );
    let mine = world.send(member, cord, bench, "right here").await;

    let both = |space: Uuid, message: &Value| {
        [
            (
                "cord_chat_message_update",
                json!({ "cord_id": cord, "space_id": space, "message_id": message["id"], "body": "x" }),
            ),
            (
                "cord_chat_message_delete",
                json!({ "cord_id": cord, "space_id": space, "message_id": message["id"] }),
            ),
        ]
    };
    let nil = json!({ "id": Uuid::nil() });
    for (space, message) in [(bench, &mine), (foreign, &foreigns), (line, &nil)] {
        for (method, params) in both(space, message) {
            assert_rpc_err(
                &world.call(outsider, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_NOT_FOUND,
            );
        }
    }
    for (space, message) in [
        (foreign, &foreigns),
        (line, &mine),
        (gone, &gones),
        (Uuid::nil(), &mine),
    ] {
        for (method, params) in both(space, message) {
            assert_rpc_err(
                &world.call(member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_SPACE_NOT_FOUND,
            );
        }
    }
    for message in [&shelfs, &foreigns, &nil] {
        for (method, params) in both(bench, message) {
            assert_rpc_err(
                &world.call(member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
            );
        }
    }
    // nothing refused changed anything
    let listed = world.list(member, cord, shelf, json!({})).await;
    assert_eq!(listed, (vec![1], false));
    assert!(revisions(pool, &shelfs).await.is_empty());
}

/// A member removed from the cord changes none of their messages: the
/// queries' own reads refuse, past any snapshot of the grant.
async fn scenario_a_removed_author_changes_nothing(
    world: &World,
    cord: Uuid,
    bench: Uuid,
    owner: Uuid,
) {
    let pool = &world.pool;
    let leaving = seed_actor(pool, "edit_leaving").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    let message = world.send(leaving, cord, bench, "one last thing").await;
    let account = account_of(pool, leaving).await;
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
            .edit(leaving, cord, bench, &message, "never mind")
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: bench,
            actor_id: leaving,
            account_id: account,
        },
        message_id: serde_json::from_value(message["id"].clone()).expect("an id"),
    };
    let edited = in_tx!(pool, |tx| query_cord_chat_message_update(
        &tx,
        &target,
        "never mind"
    ));
    assert!(
        matches!(edited, Err(CordChatError::CordNotFound)),
        "{edited:?}"
    );
    let deleted = in_tx!(pool, |tx| query_cord_chat_message_delete(&tx, &target));
    assert!(
        matches!(deleted, Err(CordChatError::CordNotFound)),
        "{deleted:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_messages_mention_members() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "mention_owner").await;
    let member = seed_actor(pool, "mention_ada").await;
    let cord = create_cord(pool, "the mentions", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_mentions_are_stored_and_answered(&world, cord, owner, member).await;
    scenario_mentions_leave_out_the_author_and_strangers(&world, cord, owner, member).await;
    scenario_every_actor_of_a_name_is_mentioned(&world, cord, owner).await;
    scenario_mentions_are_capped(&world, cord, owner).await;
    scenario_an_edit_recomputes_the_mentions(&world, cord, owner, member).await;
    scenario_a_delete_drops_the_mentions(&world, cord, owner, member).await;
    scenario_a_purge_takes_its_mentions(&world, cord, owner).await;
    scenario_unread_counts_mentions(&world, cord, owner, member).await;
    scenario_a_restricted_space_mentions_its_viewers(&world, cord, owner, member).await;
}

/// In a restricted space a name reaches only who may see it: a listed
/// member and a steward (a manager), never an unlisted member; an edit
/// after someone is listed reaches them, and one after they're taken off
/// drops them.
async fn scenario_a_restricted_space_mentions_its_viewers(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let steward = seed_actor(pool, "mention_veil_steward").await;
    let unlisted = seed_actor(pool, "mention_veil_unlisted").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    let created = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_create",
                json!({
                    "cord_id": cord,
                    "kind": "chat",
                    "name": "the back room",
                    "restricted": true,
                    "actor_ids": [member],
                }),
            )
            .await,
    );
    let space: Uuid = serde_json::from_value(created["space"]["id"].clone()).expect("a space id");
    let names = "@mention_ada @mention_veil_steward @mention_veil_unlisted";
    let sent = world.send(owner, cord, space, names).await;
    assert_eq!(mentions(&sent), sorted(vec![member, steward]));
    let list = |method: &str| {
        let method = method.to_owned();
        async move {
            assert_rpc_ok(
                world
                    .call(
                        owner,
                        &method,
                        json!({ "cord_id": cord, "space_id": space, "actor_ids": [unlisted] }),
                    )
                    .await,
            );
        }
    };
    list("cord_space_member_add").await;
    let edited = assert_rpc_ok(
        world
            .edit(owner, cord, space, &sent, &format!("{names} !"))
            .await,
    )["message"]
        .clone();
    assert_eq!(mentions(&edited), sorted(vec![member, steward, unlisted]));
    list("cord_space_member_remove").await;
    let edited =
        assert_rpc_ok(world.edit(owner, cord, space, &sent, names).await)["message"].clone();
    assert_eq!(mentions(&edited), sorted(vec![member, steward]));
}

/// The actor ids of a message's `mentions`.
fn mentions(message: &Value) -> Vec<Uuid> {
    serde_json::from_value(message["mentions"].clone()).expect("mentions")
}

/// `ids`, sorted, as the server answers mentions.
fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort_unstable();
    ids
}

/// How many mention rows `message` has.
async fn mention_rows(pool: &Pool, message: &Value) -> i64 {
    let id: Uuid = serde_json::from_value(message["id"].clone()).expect("an id");
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_chat_mention WHERE message_id = $1",
            &[&id],
        )
        .await
        .expect("count the mentions")
        .get(0)
}

/// `actor`'s unread mentions in `space` of `cord`, acting as that actor.
async fn mentions_in(world: &World, actor: Uuid, cord: Uuid, space: Uuid) -> (i64, i64) {
    let listed = assert_rpc_ok(
        world
            .call(
                actor,
                "cord_chat_unread_list",
                json!({ "cord_id": cord, "acting": actor }),
            )
            .await,
    );
    let space = listed["spaces"]
        .as_array()
        .expect("a list")
        .iter()
        .find(|s| s["space_id"] == json!(space))
        .expect("the space is listed")
        .clone();
    (
        space["unread"].as_i64().expect("unread"),
        space["mentions"].as_i64().expect("mentions"),
    )
}

/// A message's `@username`s, matched without regard to case, are answered
/// as the members' actor ids, sorted, by the create, the list, and a
/// repeat of its nonce; a body naming no one answers none.
async fn scenario_mentions_are_stored_and_answered(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let space = world.space(owner, cord, "chat", "the hall").await;
    let plain = world.send(owner, cord, space, "nobody here").await;
    assert_eq!(plain["mentions"], json!([]));
    let nonce = Uuid::new_v4();
    let create =
        |body: &str| json!({ "cord_id": cord, "space_id": space, "body": body, "nonce": nonce });
    let sent = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_chat_message_create",
                create("@Mention_Ada look, @mention_ada"),
            )
            .await,
    )["message"]
        .clone();
    assert_eq!(mentions(&sent), [member]);
    assert_eq!(mention_rows(&world.pool, &sent).await, 1);
    // a repeat answers the first, mentions and all
    let repeated = assert_rpc_ok(
        world
            .call(owner, "cord_chat_message_create", create("whatever"))
            .await,
    )["message"]
        .clone();
    assert_eq!(repeated, sent);
    let listed = assert_rpc_ok(
        world
            .call(
                member,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            )
            .await,
    );
    assert_eq!(listed["messages"][0], sent);
    assert_eq!(listed["messages"][1]["mentions"], json!([]));
    // an email address and a name glued to a word mention no one
    let glued = world
        .send(
            owner,
            cord,
            space,
            "mail mention_ada@example.com or x@mention_ada",
        )
        .await;
    assert_eq!(glued["mentions"], json!([]));
}

/// The author's own name, a stranger's, a former member's, and a name no
/// account has mention no one, and never refuse the message.
async fn scenario_mentions_leave_out_the_author_and_strangers(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the porch").await;
    seed_actor(pool, "mention_stranger").await;
    let former = seed_actor(pool, "mention_former").await;
    add_member(pool, cord, former, CordRole::Member).await;
    assert_rpc_ok(
        world
            .call(former, "cord_leave", json!({ "cord_id": cord }))
            .await,
    );
    let sent = world
        .send(
            owner,
            cord,
            space,
            "@mention_owner @mention_stranger @mention_former @mention_nobody @mention_ada",
        )
        .await;
    assert_eq!(mentions(&sent), [member]);
    // the author's own account mentions none of its actors, the other one
    // in the cord included
    let (account, author) = fuz_testing::seed_account_actor(pool, "mention_self").await;
    let alt = fuz_testing::seed_extra_actor(pool, account, "self alt").await;
    add_member(pool, cord, author, CordRole::Member).await;
    add_member(pool, cord, alt, CordRole::Member).await;
    let own = in_tx!(pool, |tx| write_message(
        &tx,
        cord,
        space,
        author,
        account,
        "@mention_self hi me, and @mention_ada"
    ))
    .expect("the write commits");
    assert_eq!(own.mentions, [member]);
}

/// A name reaches every live actor of its account in the cord, and only
/// those in it.
async fn scenario_every_actor_of_a_name_is_mentioned(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the twins").await;
    let (account, first) = fuz_testing::seed_account_actor(pool, "mention_twin").await;
    let second = fuz_testing::seed_extra_actor(pool, account, "twin second").await;
    let outside = fuz_testing::seed_extra_actor(pool, account, "twin outside").await;
    add_member(pool, cord, first, CordRole::Member).await;
    add_member(pool, cord, second, CordRole::Member).await;
    let sent = world
        .send(owner, cord, space, "@mention_twin both of you")
        .await;
    assert_eq!(mentions(&sent), sorted(vec![first, second]));
    assert!(!mentions(&sent).contains(&outside));
}

/// Past `CORD_MENTION_MAX` actors, the names written later
/// mention no one; the message still goes.
async fn scenario_mentions_are_capped(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the crowd").await;
    let mut crowd = Vec::new();
    for i in 0..=CORD_MENTION_MAX {
        let actor = seed_actor(pool, &format!("crowd{i:02}")).await;
        add_member(pool, cord, actor, CordRole::Member).await;
        crowd.push(actor);
    }
    // written last to first, so the cap keeps the last ones named first
    let body: Vec<String> = (0..=CORD_MENTION_MAX)
        .rev()
        .map(|i| format!("@crowd{i:02}"))
        .collect();
    let sent = world.send(owner, cord, space, &body.join(" ")).await;
    assert_eq!(mentions(&sent), sorted(crowd[1..].to_vec()));
}

/// An edit resolves its body's mentions afresh, replacing the rows; an
/// edit to the same body with the same mentions changes nothing, while one
/// whose names now reach someone else is a change.
async fn scenario_an_edit_recomputes_the_mentions(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the drafts").await;
    let sent = world
        .send(owner, cord, space, "@mention_ada and @mention_late")
        .await;
    assert_eq!(mentions(&sent), [member]);
    let same = assert_rpc_ok(
        world
            .edit(owner, cord, space, &sent, "@mention_ada and @mention_late")
            .await,
    )["message"]
        .clone();
    assert_eq!(same, sent, "the same body and mentions change nothing");
    let late = seed_actor(pool, "mention_late").await;
    add_member(pool, cord, late, CordRole::Member).await;
    let refreshed = assert_rpc_ok(
        world
            .edit(owner, cord, space, &sent, "@mention_ada and @mention_late")
            .await,
    )["message"]
        .clone();
    assert_eq!(refreshed["revision"], 1);
    assert_eq!(mentions(&refreshed), sorted(vec![member, late]));
    let moved = assert_rpc_ok(
        world
            .edit(owner, cord, space, &sent, "only @mention_late now")
            .await,
    )["message"]
        .clone();
    assert_eq!(moved["revision"], 2);
    assert_eq!(mentions(&moved), [late]);
    assert_eq!(mention_rows(pool, &moved).await, 1);
    let listed = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space }),
            )
            .await,
    );
    assert_eq!(listed["messages"][0]["mentions"], json!([late]));
}

/// A delete drops the message's mention rows, and its tombstone mentions
/// no one.
async fn scenario_a_delete_drops_the_mentions(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let space = world.space(owner, cord, "chat", "the shredder").await;
    let sent = world
        .send(owner, cord, space, "@mention_ada see this")
        .await;
    assert_eq!(mention_rows(&world.pool, &sent).await, 1);
    let deleted = assert_rpc_ok(world.delete(owner, cord, space, &sent).await)["message"].clone();
    assert_eq!(deleted["mentions"], json!([]));
    assert_eq!(mention_rows(&world.pool, &sent).await, 0);
    assert_eq!(mentions_in(world, member, cord, space).await, (0, 0));
}

/// A purge of a mentioned member takes their mention rows; the message
/// stays, mentioning the rest.
async fn scenario_a_purge_takes_its_mentions(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the archive").await;
    let leaving = seed_actor(pool, "mention_purged").await;
    let staying = seed_actor(pool, "mention_staying").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    add_member(pool, cord, staying, CordRole::Member).await;
    let sent = world
        .send(owner, cord, space, "@mention_purged @mention_staying")
        .await;
    assert_eq!(mention_rows(pool, &sent).await, 2);
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, leaving).await)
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
    assert_eq!(listed["messages"][0]["mentions"], json!([staying]));
}

/// The unread list counts what mentions the reader past their marker,
/// within the unread and capped as it is; a mention an edit adds counts
/// only past the marker.
async fn scenario_unread_counts_mentions(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let space = world.space(owner, cord, "chat", "the pings").await;
    let first = world.send(owner, cord, space, "hello all").await;
    world.send(owner, cord, space, "@mention_ada one").await;
    world.send(member, cord, space, "@mention_owner back").await;
    world.send(owner, cord, space, "@mention_ada two").await;
    assert_eq!(mentions_in(world, member, cord, space).await, (3, 2));
    assert_eq!(mentions_in(world, owner, cord, space).await, (1, 1));
    // past the marker only, an edit's mention included
    assert_eq!(world.read_set(member, cord, space, 2).await, 2);
    assert_eq!(mentions_in(world, member, cord, space).await, (1, 1));
    assert_rpc_ok(
        world
            .edit(owner, cord, space, &first, "hello @mention_ada")
            .await,
    );
    assert_eq!(mentions_in(world, member, cord, space).await, (1, 1));
    assert_eq!(world.read_set(member, cord, space, 4).await, 4);
    assert_eq!(mentions_in(world, member, cord, space).await, (0, 0));
    // capped as the unread count is
    let account = account_of(pool, owner).await;
    let cap = i64::try_from(CORD_CHAT_UNREAD_COUNT_MAX).expect("a count");
    for i in 0..cap + 3 {
        in_tx!(world.pool, |tx| write_message(
            &tx,
            cord,
            space,
            owner,
            account,
            &format!("@mention_ada wave {i}")
        ))
        .expect("the write commits");
    }
    assert_eq!(mentions_in(world, member, cord, space).await, (cap, cap));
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

/// Reactions through the dispatcher: the round trip, repeats, the palette,
/// the masks, tombstones, delete, edit, purge, and a removed reactor.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_messages_take_reactions() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "react_owner").await;
    let member = seed_actor(pool, "react_member").await;
    let cord = create_cord(pool, "the reactions", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let stoop = world.space(owner, cord, "chat", "the stoop").await;

    scenario_a_reaction_round_trips(&world, cord, stoop, owner, member).await;
    scenario_a_repeat_changes_nothing(&world, cord, stoop, member).await;
    scenario_only_the_palette_is_taken(&world, cord, stoop, member).await;
    scenario_the_reaction_masks(&world, cord, stoop, owner, member).await;
    scenario_a_tombstone_takes_no_reaction(&world, cord, stoop, member).await;
    scenario_a_delete_drops_the_reactions(&world, cord, stoop, owner, member).await;
    scenario_an_edit_keeps_the_reactions(&world, cord, stoop, owner, member).await;
    scenario_a_purge_takes_its_reactions(&world, cord, stoop, owner).await;
    scenario_a_removed_reactor_is_refused(&world, cord, stoop, owner).await;
}

const THUMBS_UP: &str = CORD_REACTION_EMOJIS[0];
const HEART: &str = CORD_REACTION_EMOJIS[1];
const EYES: &str = CORD_REACTION_EMOJIS[6];

impl World {
    /// Add (`add`) or remove `actor`'s reaction `emoji` to `message` in
    /// `space`.
    async fn react(
        &self,
        actor: Uuid,
        (cord, space): (Uuid, Uuid),
        message: &Value,
        emoji: &str,
        add: bool,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        let method = if add {
            "cord_chat_reaction_add"
        } else {
            "cord_chat_reaction_remove"
        };
        self.call(
            actor,
            method,
            json!({ "cord_id": cord, "space_id": space, "message_id": message["id"], "emoji": emoji }),
        )
        .await
    }

    /// The newest message of `space`, as `actor` lists it.
    async fn newest(&self, actor: Uuid, cord: Uuid, space: Uuid) -> Value {
        assert_rpc_ok(
            self.call(
                actor,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": space, "limit": 1 }),
            )
            .await,
        )["messages"][0]
            .clone()
    }
}

/// `message`'s reactions as `(emoji, actor_ids)`, in the wire's order.
fn reactions(message: &Value) -> Vec<(String, Vec<Uuid>)> {
    message["reactions"]
        .as_array()
        .expect("reactions")
        .iter()
        .map(|reaction| {
            (
                reaction["emoji"].as_str().expect("an emoji").to_owned(),
                serde_json::from_value(reaction["actor_ids"].clone()).expect("actor ids"),
            )
        })
        .collect()
}

/// The `cord_chat_reaction` rows of `message`.
async fn reaction_rows(pool: &Pool, message: &Value) -> i64 {
    let id: Uuid = serde_json::from_value(message["id"].clone()).expect("an id");
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_chat_reaction WHERE message_id = $1",
            &[&id],
        )
        .await
        .expect("the count")
        .get(0)
}

/// Reactions added and removed: each answers the message's whole set and a
/// higher `reaction_revision`, and the list answers them in the palette's
/// order, each emoji's actors in the order they reacted. A message is
/// written with none.
async fn scenario_a_reaction_round_trips(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let message = world.send(owner, cord, stoop, "who's around?").await;
    assert_eq!(message["reactions"], json!([]));
    assert_eq!(message["reaction_revision"], 0);
    let at = (cord, stoop);
    let added = assert_rpc_ok(world.react(member, at, &message, EYES, true).await);
    assert_eq!(
        added,
        json!({
            "message_id": message["id"],
            "seq": message["seq"],
            "reaction_revision": 1,
            "reactions": [{ "emoji": EYES, "actor_ids": [member] }],
        })
    );
    assert_rpc_ok(world.react(owner, at, &message, EYES, true).await);
    let added = assert_rpc_ok(world.react(owner, at, &message, HEART, true).await);
    assert_eq!(added["reaction_revision"], 3);
    // the palette's order, not the order the emoji came in; actors by when
    let expected = vec![
        (HEART.to_owned(), vec![owner]),
        (EYES.to_owned(), vec![member, owner]),
    ];
    assert_eq!(reactions(&added), expected);
    let listed = world.newest(member, cord, stoop).await;
    assert_eq!(reactions(&listed), expected);
    assert_eq!(listed["reaction_revision"], 3);
    // the message itself is as written
    assert_eq!(listed["revision"], 0);
    let removed = assert_rpc_ok(world.react(member, at, &message, EYES, false).await);
    assert_eq!(removed["reaction_revision"], 4);
    assert_eq!(
        reactions(&removed),
        vec![
            (HEART.to_owned(), vec![owner]),
            (EYES.to_owned(), vec![owner])
        ]
    );
    let removed = assert_rpc_ok(world.react(owner, at, &message, EYES, false).await);
    assert_eq!(reactions(&removed), vec![(HEART.to_owned(), vec![owner])]);
    assert_eq!(reaction_rows(&world.pool, &message).await, 1);
}

/// Adding a reaction the actor has, or removing one they don't, writes
/// nothing and answers the set as it stands.
async fn scenario_a_repeat_changes_nothing(world: &World, cord: Uuid, stoop: Uuid, member: Uuid) {
    let message = world.send(member, cord, stoop, "again").await;
    let at = (cord, stoop);
    let first = assert_rpc_ok(world.react(member, at, &message, THUMBS_UP, true).await);
    let again = assert_rpc_ok(world.react(member, at, &message, THUMBS_UP, true).await);
    assert_eq!(again, first);
    let absent = assert_rpc_ok(world.react(member, at, &message, HEART, false).await);
    assert_eq!(absent, first);
    assert_rpc_ok(world.react(member, at, &message, THUMBS_UP, false).await);
    let gone = assert_rpc_ok(world.react(member, at, &message, THUMBS_UP, false).await);
    assert_eq!(gone["reaction_revision"], 2);
    assert_eq!(gone["reactions"], json!([]));
}

/// Anything but the palette's exact strings is refused at the params, with
/// no reason, writing nothing: the heart without its variation selector
/// included.
async fn scenario_only_the_palette_is_taken(world: &World, cord: Uuid, stoop: Uuid, member: Uuid) {
    let message = world.send(member, cord, stoop, "pick one").await;
    for emoji in ["\u{2764}", "\u{1F44E}", "+1", "", " \u{1F44D}"] {
        for add in [true, false] {
            let refused = world
                .react(member, (cord, stoop), &message, emoji, add)
                .await;
            assert_eq!(
                rpc_refusal(&refused),
                (StatusCode::BAD_REQUEST, None),
                "{emoji:?}"
            );
        }
    }
    assert_eq!(reaction_rows(&world.pool, &message).await, 0);
}

/// The masks, as for an edit: anyone outside the cord gets
/// `cord_not_found`; a member naming another cord's space, a line, or a
/// deleted space gets `cord_space_not_found`; one naming a message the
/// space doesn't hold gets `cord_chat_message_not_found`.
async fn scenario_the_reaction_masks(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let outsider = seed_actor(pool, "react_outsider").await;
    let elsewhere_owner = seed_actor(pool, "react_elsewhere").await;
    let elsewhere = create_cord(pool, "the other stoop", elsewhere_owner)
        .await
        .id;
    add_member(pool, elsewhere, member, CordRole::Member).await;
    let foreign = world
        .space(elsewhere_owner, elsewhere, "chat", "their stoop")
        .await;
    let foreigns = world.send(member, elsewhere, foreign, "over there").await;
    let porch = world.space(owner, cord, "chat", "the porch").await;
    let porchs = world.send(member, cord, porch, "on the porch").await;
    let line = world.space(owner, cord, "line", "the radio").await;
    let mine = world.send(member, cord, stoop, "right here").await;
    for add in [true, false] {
        assert_rpc_err(
            &world
                .react(outsider, (cord, stoop), &mine, HEART, add)
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
        for (space, message) in [(foreign, &foreigns), (line, &mine), (Uuid::nil(), &mine)] {
            assert_rpc_err(
                &world
                    .react(member, (cord, space), message, HEART, add)
                    .await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_SPACE_NOT_FOUND,
            );
        }
        for message in [&porchs, &foreigns, &json!({ "id": Uuid::nil() })] {
            assert_rpc_err(
                &world
                    .react(member, (cord, stoop), message, HEART, add)
                    .await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
            );
        }
    }
    for message in [&porchs, &foreigns, &mine] {
        assert_eq!(reaction_rows(pool, message).await, 0);
    }
}

/// A deleted message takes no reaction and gives none up: both verbs answer
/// `cord_chat_message_not_found`, and it lists with none, even beside a row
/// left behind.
async fn scenario_a_tombstone_takes_no_reaction(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    member: Uuid,
) {
    let message = world.send(member, cord, stoop, "never mind").await;
    assert_rpc_ok(world.delete(member, cord, stoop, &message).await);
    for add in [true, false] {
        assert_rpc_err(
            &world
                .react(member, (cord, stoop), &message, HEART, add)
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
        );
    }
    // a row a delete left behind (one by a binary older than reactions)
    // reads as none on a tombstone
    let id: Uuid = serde_json::from_value(message["id"].clone()).expect("an id");
    world
        .pool
        .get()
        .await
        .expect("pool.get")
        .execute(
            "INSERT INTO cord_chat_reaction (message_id, actor_id, emoji) VALUES ($1, $2, $3)",
            &[&id, &member, &HEART],
        )
        .await
        .expect("the leftover row");
    let listed = world.newest(member, cord, stoop).await;
    assert_eq!(listed["id"], message["id"]);
    assert_eq!(listed["reactions"], json!([]));
}

/// A delete drops a message's reactions and bumps its `reaction_revision`,
/// so a late reaction push can't bring them back; a delete of a message
/// with none, and a repeated delete, leave it alone.
async fn scenario_a_delete_drops_the_reactions(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let message = world.send(member, cord, stoop, "a moment").await;
    let at = (cord, stoop);
    assert_rpc_ok(world.react(owner, at, &message, HEART, true).await);
    assert_rpc_ok(world.react(member, at, &message, HEART, true).await);
    // an owner's delete, with the author's own reaction among those dropped
    let deleted =
        assert_rpc_ok(world.delete(owner, cord, stoop, &message).await)["message"].clone();
    assert_eq!(deleted["reactions"], json!([]));
    assert_eq!(deleted["reaction_revision"], 3);
    assert_eq!(reaction_rows(&world.pool, &message).await, 0);
    let again = assert_rpc_ok(world.delete(owner, cord, stoop, &message).await)["message"].clone();
    assert_eq!(again["reaction_revision"], 3);
    let bare = world.send(member, cord, stoop, "nobody reacted").await;
    let deleted = assert_rpc_ok(world.delete(member, cord, stoop, &bare).await)["message"].clone();
    assert_eq!(deleted["reaction_revision"], 0);
    assert_eq!(deleted["revision"], 1);
}

/// An edit leaves the reactions, answering them, and their revision alone.
async fn scenario_an_edit_keeps_the_reactions(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let message = world.send(member, cord, stoop, "first draft").await;
    assert_rpc_ok(
        world
            .react(owner, (cord, stoop), &message, THUMBS_UP, true)
            .await,
    );
    let edited = assert_rpc_ok(
        world
            .edit(member, cord, stoop, &message, "second draft")
            .await,
    )["message"]
        .clone();
    assert_eq!(edited["revision"], 1);
    assert_eq!(edited["reaction_revision"], 1);
    assert_eq!(
        reactions(&edited),
        vec![(THUMBS_UP.to_owned(), vec![owner])]
    );
}

/// A purge of a reactor takes their reactions with them, the message's
/// `reaction_revision` unchanged (a purge writes no message).
async fn scenario_a_purge_takes_its_reactions(world: &World, cord: Uuid, stoop: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let leaving = seed_actor(pool, "react_purged").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    let message = world.send(owner, cord, stoop, "farewell").await;
    let at = (cord, stoop);
    assert_rpc_ok(world.react(leaving, at, &message, HEART, true).await);
    assert_rpc_ok(world.react(owner, at, &message, HEART, true).await);
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, leaving).await)
        .await
        .expect("the purge commits");
    let listed = world.newest(owner, cord, stoop).await;
    assert_eq!(reactions(&listed), vec![(HEART.to_owned(), vec![owner])]);
    assert_eq!(listed["reaction_revision"], 2);
}

/// A member removed from the cord reacts no more, past any snapshot of the
/// grant; the reactions they left stay, as their messages do.
async fn scenario_a_removed_reactor_is_refused(
    world: &World,
    cord: Uuid,
    stoop: Uuid,
    owner: Uuid,
) {
    let pool = &world.pool;
    let leaving = seed_actor(pool, "react_leaving").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    let message = world.send(owner, cord, stoop, "see you").await;
    assert_rpc_ok(
        world
            .react(leaving, (cord, stoop), &message, EYES, true)
            .await,
    );
    let account = account_of(pool, leaving).await;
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
            .react(leaving, (cord, stoop), &message, EYES, false)
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: stoop,
            actor_id: leaving,
            account_id: account,
        },
        message_id: serde_json::from_value(message["id"].clone()).expect("an id"),
    };
    let set = in_tx!(pool, |tx| query_cord_chat_reaction_set(
        &tx, &target, HEART, true
    ));
    assert!(matches!(set, Err(CordChatError::CordNotFound)), "{set:?}");
    let listed = world.newest(owner, cord, stoop).await;
    assert_eq!(reactions(&listed), vec![(EYES.to_owned(), vec![leaving])]);
}

/// Two writes to one space meet at its counter: the second waits for the
/// first to commit and takes the next number; a write to another space, and
/// a change to a message already written, don't wait.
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
    let earlier = in_tx!(pool, |tx| write_message(
        &tx, cord, space, owner, account, "earlier"
    ))
    .expect("the earlier write");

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
    // a change holds the counter beside the write numbering a message
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: owner,
            account_id: account,
        },
        message_id: earlier.id,
    };
    let edited = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        in_tx!(pool, |tx| query_cord_chat_message_update(
            &tx, &target, "changed"
        ))
    })
    .await
    .expect("an edit doesn't wait on the write")
    .expect("the edit commits");
    assert!(edited.written.is_some());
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
    assert_eq!((held.seq, second.seq), (2, 3));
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
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: owner,
            account_id: account,
        },
        body,
        nonce: "echo",
        attachments: &[],
    };

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = query_cord_chat_message_create(&first, &draft("first"))
        .await
        .expect("the first write");
    assert!(held.written.is_some());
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
    assert!(repeated.written.is_none());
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
    query_cord_space_counter_delete(&delete, CordCountedKind::Chat, space)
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

/// The races between a write mentioning a member and a purge of that
/// member, on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_mention_and_a_purge_of_the_mentioned_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_mention_waits_out_a_purge_of_the_mentioned(&world).await;
    scenario_a_purge_waits_out_a_mention_of_the_purged(&world).await;
}

/// The purge holds the mentioned member's account first: the write waits
/// on it, then reads them gone and writes its message mentioning no one.
async fn scenario_a_mention_waits_out_a_purge_of_the_mentioned(world: &World) {
    let pool = &world.pool;
    let (owner_account, owner) = fuz_testing::seed_account_actor(pool, "named_first_owner").await;
    let (account, named) = fuz_testing::seed_account_actor(pool, "named_first").await;
    let cord = create_cord(pool, "named first", owner).await.id;
    add_member(pool, cord, named, CordRole::Member).await;
    let space = world.space(owner, cord, "chat", "the stoop").await;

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
                owner,
                owner_account,
                "@named_first are you there?"
            ))
        }
    });
    until_blocked_by(pool, purge_pid, "the write waits on the mentioned account").await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let written = writing
        .await
        .expect("the write task")
        .expect("the write commits");
    assert!(written.mentions.is_empty(), "{written:?}");
    assert_eq!(mention_count(pool, space).await, 0);
}

/// The write holds the mentioned member's account first: the purge waits on
/// it, then commits after it, its cascade taking the new mention row.
async fn scenario_a_purge_waits_out_a_mention_of_the_purged(world: &World) {
    let pool = &world.pool;
    let (owner_account, owner) = fuz_testing::seed_account_actor(pool, "write_named_owner").await;
    let (account, named) = fuz_testing::seed_account_actor(pool, "write_named").await;
    let cord = create_cord(pool, "write named", owner).await.id;
    add_member(pool, cord, named, CordRole::Member).await;
    let space = world.space(owner, cord, "chat", "the stoop").await;

    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    let message = write_message(
        &write,
        cord,
        space,
        owner,
        owner_account,
        "@write_named just in time",
    )
    .await
    .expect("the write");
    assert_eq!(message.mentions, [named]);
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
    assert_eq!(mention_count(pool, space).await, 0);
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
    assert_eq!(listed["messages"][0]["mentions"], json!([]));
}

/// How many mention rows `space` holds.
async fn mention_count(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_chat_mention WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count the mentions")
        .get(0)
}

/// The races between an author's edit and a purge of the author, on real
/// row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn an_edit_and_a_purge_of_its_author_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_an_edit_waits_out_a_purge_of_its_author(&world).await;
    scenario_a_purge_waits_out_an_edit_of_its_author(&world).await;
}

/// A cord with a chat space and `author` of `account`, in the cord as
/// `role`, who has written one message there: `(cord, space, author,
/// account, message)`.
async fn authored(
    world: &World,
    prefix: &str,
    role: CordRole,
) -> (Uuid, Uuid, Uuid, Uuid, CordChatMessageRow) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let (account, author) =
        fuz_testing::seed_account_actor(pool, &format!("{prefix}_author")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, author, role).await;
    let space = world.space(owner, cord, "chat", "the porch").await;
    let message = in_tx!(pool, |tx| write_message(
        &tx,
        cord,
        space,
        author,
        account,
        "as first written"
    ))
    .expect("the write commits");
    (cord, space, author, account, message)
}

/// The purge holds the author's account first: the edit waits on it
/// holding nothing, then finds no member and changes nothing.
async fn scenario_an_edit_waits_out_a_purge_of_its_author(world: &World) {
    let pool = &world.pool;
    let (cord, space, author, account, message) =
        authored(world, "purge_then_edit", CordRole::Member).await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: author,
            account_id: account,
        },
        message_id: message.id,
    };
    let editing = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_chat_message_update(
                &tx, &target, "too late"
            ))
        }
    });
    until_blocked_by(pool, purge_pid, "the edit waits on the author's account").await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let edited = editing.await.expect("the edit task");
    assert!(
        matches!(edited, Err(CordChatError::CordNotFound)),
        "{edited:?}"
    );
    let kept = message_row(pool, message.id).await;
    assert_eq!(
        (kept.0, kept.1.as_str(), kept.2),
        (None, "as first written", 0)
    );
}

/// The edit holds the author's account and the message first: the purge
/// waits on it, then commits after it, nulling the edited message's author.
async fn scenario_a_purge_waits_out_an_edit_of_its_author(world: &World) {
    let pool = &world.pool;
    let (cord, space, author, account, message) =
        authored(world, "edit_then_purge", CordRole::Member).await;
    let mut edit_client = pool.get().await.expect("pool.get");
    let edit = edit_client.transaction().await.expect("begin");
    let edit_pid = backend_pid(&edit).await;
    let edited = query_cord_chat_message_update(
        &edit,
        &CordChatMessageTarget {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: author,
                account_id: account,
            },
            message_id: message.id,
        },
        "just in time",
    )
    .await
    .expect("the edit");
    assert!(edited.written.is_some());
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, edit_pid, "the purge waits on the edit").await;
    edit.commit().await.expect("the edit commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let kept = message_row(pool, message.id).await;
    assert_eq!((kept.0, kept.1.as_str(), kept.2), (None, "just in time", 1));
}

/// The races between a moderator's delete and a purge of the message's
/// author, on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_moderated_delete_and_a_purge_of_the_author_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_moderated_delete_waits_out_a_purge_of_the_author(&world).await;
    scenario_a_purge_waits_out_a_moderated_delete(&world).await;
}

/// A steward of the cord `cord`, who may delete a plain member's message,
/// returning the steward's actor and account.
async fn steward_of(world: &World, cord: Uuid, name: &str) -> (Uuid, Uuid) {
    let (account, steward) = fuz_testing::seed_account_actor(&world.pool, name).await;
    add_member(&world.pool, cord, steward, CordRole::Steward).await;
    (steward, account)
}

/// The purge holds the author's account and has nulled the message's
/// author, uncommitted: a steward's delete of a steward's message waits on
/// the author's account, then reads its author gone, a purged author's
/// message, which any steward may delete.
async fn scenario_a_moderated_delete_waits_out_a_purge_of_the_author(world: &World) {
    let pool = &world.pool;
    // the author a steward, whose message another steward may not delete
    // while they're in the cord or after they leave
    let (cord, space, _, account, message) =
        authored(world, "purge_then_delete", CordRole::Steward).await;
    let (steward, steward_account) = steward_of(world, cord, "purge_then_delete_steward").await;
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: steward,
            account_id: steward_account,
        },
        message_id: message.id,
    };
    let refused = in_tx!(pool, |tx| query_cord_chat_message_delete(&tx, &target));
    assert!(
        matches!(refused, Err(CordChatError::MessageForbidden)),
        "{refused:?}"
    );

    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    let deleting = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| query_cord_chat_message_delete(&tx, &target)) }
    });
    until_blocked_by(pool, purge_pid, "the delete waits on the author's account").await;
    assert_eq!(
        tables_waited_on(pool, purge_pid).await,
        ["account"],
        "the delete waits at the author's account, not the message's row"
    );
    purge.commit().await.expect("the purge commits");
    let deleted = deleting
        .await
        .expect("the delete task")
        .expect("the delete commits");
    assert!(deleted.written.is_some_and(|w| w.moderated));
    assert_eq!(deleted.message.author_id, None);
    assert_eq!(deleted.message.deleted_by_author, Some(false));
    assert_eq!(deleted.message.body, "");
}

/// The steward's delete holds the author's account and the message's row
/// first: the purge waits on it, then commits after, nulling the
/// tombstone's author, which still says its author didn't take it down.
async fn scenario_a_purge_waits_out_a_moderated_delete(world: &World) {
    let pool = &world.pool;
    let (cord, space, _, account, message) =
        authored(world, "delete_then_purge", CordRole::Member).await;
    let (steward, steward_account) = steward_of(world, cord, "delete_then_purge_steward").await;
    let mut delete_client = pool.get().await.expect("pool.get");
    let delete = delete_client.transaction().await.expect("begin");
    let delete_pid = backend_pid(&delete).await;
    let deleted = query_cord_chat_message_delete(
        &delete,
        &CordChatMessageTarget {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: steward,
                account_id: steward_account,
            },
            message_id: message.id,
        },
    )
    .await
    .expect("the delete");
    assert!(deleted.written.is_some_and(|w| w.moderated));
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, delete_pid, "the purge waits on the delete").await;
    assert_eq!(
        tables_waited_on(pool, delete_pid).await,
        ["account"],
        "the purge waits at the account the delete holds"
    );
    delete.commit().await.expect("the delete commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let kept = message_row(pool, message.id).await;
    assert_eq!((kept.0, kept.1.as_str(), kept.2), (None, "", 1));
    assert_eq!(kept.3, Some(false));
}

/// The message `id`'s author, body, revision, and `deleted_by_author`, as
/// stored.
async fn message_row(pool: &Pool, id: Uuid) -> (Option<Uuid>, String, i32, Option<bool>) {
    let row = pool
        .get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT author_id, body, revision, deleted_by_author FROM cord_chat_message
             WHERE id = $1",
            &[&id],
        )
        .await
        .expect("the message");
    (row.get(0), row.get(1), row.get(2), row.get(3))
}

/// An edit and a delete of its space, on real row locks, which only
/// PostgreSQL shows waiting: nothing changes in a space after its delete.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn an_edit_and_a_delete_of_its_space_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_delete_waits_out_an_edit_at_the_counter(&world).await;
    scenario_an_edit_after_the_delete_finds_no_space(&world).await;
}

/// Delete the chat space `space` of `cord` as `manager`, the verb's steps:
/// the space's cell, then its kind's rows.
async fn delete_chat_space<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    cord: Uuid,
    space: Uuid,
    manager: Uuid,
) {
    query_cord_space_delete(client, cord, space, manager, CordKindMounts::ALL)
        .await
        .expect("the space's delete");
    query_cord_space_counter_delete(client, CordCountedKind::Chat, space)
        .await
        .expect("the counter's delete");
}

/// The edit holds the counter first: the space's delete waits on it at the
/// counter, and the edit lands before the delete commits.
async fn scenario_a_delete_waits_out_an_edit_at_the_counter(world: &World) {
    let pool = &world.pool;
    let (cord, space, author, account, message) =
        authored(world, "edit_then_space_delete", CordRole::Member).await;
    let (steward, _) = steward_of(world, cord, "edit_then_space_delete_steward").await;
    let mut edit_client = pool.get().await.expect("pool.get");
    let edit = edit_client.transaction().await.expect("begin");
    let edit_pid = backend_pid(&edit).await;
    let edited = query_cord_chat_message_update(
        &edit,
        &CordChatMessageTarget {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: author,
                account_id: account,
            },
            message_id: message.id,
        },
        "last word",
    )
    .await
    .expect("the edit");
    assert!(edited.written.is_some());
    let deleting = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut client = pool.get().await.expect("pool.get");
            let tx = client.transaction().await.expect("begin");
            delete_chat_space(&tx, cord, space, steward).await;
            tx.commit().await.expect("the delete commits");
        }
    });
    until_blocked_by(pool, edit_pid, "the delete waits at the counter").await;
    edit.commit().await.expect("the edit commits");
    deleting.await.expect("the delete task");
    let kept = message_row(pool, message.id).await;
    assert_eq!((kept.1.as_str(), kept.2), ("last word", 1));
}

/// The delete holds the counter first: the edit passes the gate, which
/// still sees the space, waits at the counter, and then finds none, so it
/// changes nothing.
async fn scenario_an_edit_after_the_delete_finds_no_space(world: &World) {
    let pool = &world.pool;
    let (cord, space, author, account, message) =
        authored(world, "space_delete_then_edit", CordRole::Member).await;
    let (steward, _) = steward_of(world, cord, "space_delete_then_edit_steward").await;
    let mut delete_client = pool.get().await.expect("pool.get");
    let delete = delete_client.transaction().await.expect("begin");
    let delete_pid = backend_pid(&delete).await;
    delete_chat_space(&delete, cord, space, steward).await;
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: author,
            account_id: account,
        },
        message_id: message.id,
    };
    let editing = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_chat_message_update(
                &tx, &target, "too late"
            ))
        }
    });
    until_blocked_by(pool, delete_pid, "the edit waits at the counter").await;
    delete.commit().await.expect("the delete commits");
    let edited = editing.await.expect("the edit task");
    assert!(
        matches!(edited, Err(CordChatError::SpaceNotFound)),
        "{edited:?}"
    );
    let kept = message_row(pool, message.id).await;
    assert_eq!((kept.1.as_str(), kept.2), ("as first written", 0));
}

/// A reaction and a purge of its reactor, on real row locks, which only
/// PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_reaction_and_a_purge_of_the_reactor_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_reaction_waits_out_a_purge_of_the_reactor(&world).await;
    scenario_a_purge_waits_out_a_reaction_of_the_purged(&world).await;
}

/// A cord with a chat space, an owner's message there, and `reactor` of
/// `account`, a plain member: `(cord, space, reactor, account, message)`.
async fn reacted_to(world: &World, prefix: &str) -> (Uuid, Uuid, Uuid, Uuid, CordChatMessageRow) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let owner_account = account_of(pool, owner).await;
    let (account, reactor) =
        fuz_testing::seed_account_actor(pool, &format!("{prefix}_reactor")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, reactor, CordRole::Member).await;
    let space = world.space(owner, cord, "chat", "the porch").await;
    let message = in_tx!(pool, |tx| write_message(
        &tx,
        cord,
        space,
        owner,
        owner_account,
        "react to this"
    ))
    .expect("the write commits");
    (cord, space, reactor, account, message)
}

/// The purge holds the reactor's account first: the reaction waits on it
/// holding nothing, then finds no member and writes nothing.
async fn scenario_a_reaction_waits_out_a_purge_of_the_reactor(world: &World) {
    let pool = &world.pool;
    let (cord, space, reactor, account, message) = reacted_to(world, "purge_then_react").await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: reactor,
            account_id: account,
        },
        message_id: message.id,
    };
    let reacting = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_chat_reaction_set(
                &tx,
                &target,
                CORD_REACTION_EMOJIS[0],
                true
            ))
        }
    });
    until_blocked_by(
        pool,
        purge_pid,
        "the reaction waits on the reactor's account",
    )
    .await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let reacted = reacting.await.expect("the reaction task");
    assert!(
        matches!(reacted, Err(CordChatError::CordNotFound)),
        "{reacted:?}"
    );
    assert_eq!(reaction_state(pool, message.id).await, (0, 0));
}

/// The reaction holds the reactor's account first: the purge waits on it,
/// then commits after it, its cascade taking the new reaction, the
/// message's `reaction_revision` left as the reaction made it.
async fn scenario_a_purge_waits_out_a_reaction_of_the_purged(world: &World) {
    let pool = &world.pool;
    let (cord, space, reactor, account, message) = reacted_to(world, "react_then_purge").await;
    let mut react_client = pool.get().await.expect("pool.get");
    let react = react_client.transaction().await.expect("begin");
    let react_pid = backend_pid(&react).await;
    let reacted = query_cord_chat_reaction_set(
        &react,
        &CordChatMessageTarget {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: reactor,
                account_id: account,
            },
            message_id: message.id,
        },
        CORD_REACTION_EMOJIS[0],
        true,
    )
    .await
    .expect("the reaction");
    assert!(reacted.written.is_some());
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, react_pid, "the purge waits on the reaction").await;
    react.commit().await.expect("the reaction commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    assert_eq!(reaction_state(pool, message.id).await, (0, 1));
}

/// The message `id`'s reaction rows, and its `reaction_revision`, as stored.
async fn reaction_state(pool: &Pool, id: Uuid) -> (i64, i32) {
    let row = pool
        .get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT (SELECT count(*) FROM cord_chat_reaction WHERE message_id = $1),
                reaction_revision
             FROM cord_chat_message WHERE id = $1",
            &[&id],
        )
        .await
        .expect("the message");
    (row.get(0), row.get(1))
}

/// A moderator's delete and a purge of a member who both reacted to the
/// message and is mentioned in it, on real row locks, which only PostgreSQL
/// shows waiting: the delete drops the message's rows in two tables the
/// purge's cascade also deletes from, so it locks that member's account
/// before either, and the two never meet midway.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_delete_and_a_purge_of_a_reactor_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_delete_waits_out_a_purge_of_a_reactor(&world).await;
    scenario_a_purge_of_a_reactor_waits_out_a_delete(&world).await;
}

/// A member's message mentioning a reactor, who reacted to it, and a
/// steward who may delete it: `(target, reactor_account)`, the target the
/// steward's delete of the message.
async fn mentioned_and_reacted(world: &World, prefix: &str) -> (CordChatMessageTarget, Uuid) {
    let pool = &world.pool;
    let (cord, space, _, _, _) = authored(world, prefix, CordRole::Member).await;
    let author = seed_actor(pool, &format!("{prefix}_writer")).await;
    add_member(pool, cord, author, CordRole::Member).await;
    let reactor_name = format!("{prefix}_reactor");
    let (reactor_account, reactor) = fuz_testing::seed_account_actor(pool, &reactor_name).await;
    add_member(pool, cord, reactor, CordRole::Member).await;
    let sent = world
        .send(author, cord, space, &format!("hey @{reactor_name}"))
        .await;
    assert_eq!(mentions(&sent), vec![reactor]);
    assert_rpc_ok(
        world
            .react(reactor, (cord, space), &sent, CORD_REACTION_EMOJIS[1], true)
            .await,
    );
    let (steward, steward_account) = steward_of(world, cord, &format!("{prefix}_steward")).await;
    let target = CordChatMessageTarget {
        writer: CordSpaceWriter {
            cord_id: cord,
            space_id: space,
            actor_id: steward,
            account_id: steward_account,
        },
        message_id: serde_json::from_value(sent["id"].clone()).expect("an id"),
    };
    (target, reactor_account)
}

/// The purge holds the reactor's account and has cascaded, uncommitted: the
/// steward's delete holds the message's row and waits on the reactor's
/// account, then drops nothing the purge took and commits.
async fn scenario_a_delete_waits_out_a_purge_of_a_reactor(world: &World) {
    let pool = &world.pool;
    let (target, reactor_account) = mentioned_and_reacted(world, "purge_then_drop").await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, reactor_account)
        .await
        .expect("the purge's locks");
    remover
        .cascade(&purge, reactor_account)
        .await
        .expect("the purge's cascade");
    let deleting = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| query_cord_chat_message_delete(&tx, &target)) }
    });
    until_blocked_by(pool, purge_pid, "the delete waits on the reactor's account").await;
    assert_eq!(
        tables_waited_on(pool, purge_pid).await,
        ["account"],
        "the delete waits at the reactor's account, not a mention or reaction row"
    );
    purge.commit().await.expect("the purge commits");
    let deleted = deleting
        .await
        .expect("the delete task")
        .expect("the delete commits");
    assert!(deleted.written.is_some_and(|w| w.moderated));
    assert!(deleted.message.reactions.is_empty());
    // the purge took the one reaction, so the delete dropped none
    assert_eq!(reaction_state(pool, target.message_id).await, (0, 1));
}

/// The steward's delete holds the message's row and the reactor's account
/// first: the purge waits on it, then commits after, finding the rows the
/// delete dropped gone.
async fn scenario_a_purge_of_a_reactor_waits_out_a_delete(world: &World) {
    let pool = &world.pool;
    let (target, reactor_account) = mentioned_and_reacted(world, "drop_then_purge").await;
    let mut delete_client = pool.get().await.expect("pool.get");
    let delete = delete_client.transaction().await.expect("begin");
    let delete_pid = backend_pid(&delete).await;
    let deleted = query_cord_chat_message_delete(&delete, &target)
        .await
        .expect("the delete");
    assert!(deleted.written.is_some());
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, reactor_account).await }
    });
    until_blocked_by(pool, delete_pid, "the purge waits on the delete").await;
    assert_eq!(
        tables_waited_on(pool, delete_pid).await,
        ["account"],
        "the purge waits at the account the delete holds"
    );
    delete.commit().await.expect("the delete commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    assert_eq!(reaction_state(pool, target.message_id).await, (0, 2));
}
