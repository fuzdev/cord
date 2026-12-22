//! Database tests for the cords' presence sets (`cord_server::cord_sets`):
//! the subscriptions, the chat messages and forum posts published to them,
//! and the evictions that keep a removed member from hearing what's written
//! after.
//!
//! What only the database can show: `presence_watch` answers exactly the
//! cords the caller is a live member of, a cord outside it, missing, or named
//! in any but its canonical form simply absent, refuses an API token, and
//! refuses a batch the connection's watches can't all take, admitting none
//! of it; a watch or a hold naming more ids than the spine's cap, repeats
//! counted, is refused at params; a chat message reaches every subscribed
//! connection of the cord, its author's included, once, and a repeat of its
//! nonce publishes nothing; an edit and a delete reach every subscriber as
//! the message they leave, a reaction added or removed reaches every
//! subscriber as the message's reactions, and a change that changes nothing
//! reaches no one; a thread started and a reply each reach every subscriber
//! once, the post with its thread as the write left it, an edit and a delete
//! the same, and a lock or a pin the thread alone, while a repeated nonce, a
//! change that changes nothing, and a refused write reach no one;
//! remove, leave, and ban (every actor of the
//! account) end the removed member's subscriptions as they answer, so nothing
//! written after reaches them, while the members who stay hear it; a message's
//! publish waits while a removal fences the cord's set; an unsubscribe ends
//! the stream; and two removals and a message on one cord at once all answer.
//! A restricted space's pushes (a message, its edit, its delete, a reaction,
//! a forum's thread, reply, edit, delete, lock, and pin)
//! reach its viewers alone; someone taken off its list, or a steward demoted
//! while unlisted, hears nothing written there after while their
//! subscription to the cord stays; opening it reaches everyone again; and
//! every change to a cord's spaces, or to who sees them, and every role
//! that changed, tells its subscribers
//! `cord_spaces_changed`, nameless. On PostgreSQL alone, a chat
//! or forum write and a change to who sees its space (its list, or
//! restricting it) meet at the space's counter, so the write's push reads its
//! audience wholly before or wholly after; a
//! write whose gate read came before a list removal or a demotion that
//! closed the space to its writer is refused there, an edit, a delete, a
//! reaction, and a repeated nonce included.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, each subscription on a connection of a real connection
//! registry whose frames the test reads, as `/api/ws` would hold it. The
//! dispatcher drains a request's post-commit effects before it answers, so
//! what a publish or an eviction queued is on the connection when the call
//! returns. The scenarios run in order from one test function, over a
//! database of their own (`crate::common::full_chain_db`).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::time::Duration;

use crate::common::{
    CordDispatcher, Remover, account_of, add_member, commit_once_waited_on, create_cord,
    full_chain_db, held_tx, seed_actor,
};
use axum::http::StatusCode;
use cord_server::cord_authz::CordRole;
use cord_server::cord_sets::{CORD_SUBSCRIPTION_MAX, CordPushAudience, cord_presence_set_id};
use cord_server::cord_space_counter_queries::{
    CordCountedKind, query_cord_space_counter_audience_lock,
};
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::cord_space_write::CordSpaceWriter;
use fuz_actions::presence::PRESENCE_SET_IDS_MAX;
use fuz_auth::CredentialType;
use fuz_db::Pool;
use fuz_http::JsonrpcErrorCode;
use fuz_realtime::{ConnectionId, ConnectionReceiver, PresenceSetId};
use fuz_testing::{assert_rpc_ok, rpc_refusal};
use serde_json::{Value, json};
use uuid::Uuid;

/// The dispatcher every kind is mounted on, over the registry the tests'
/// sockets are in, and the steps the cord sets' scenarios take through it.
struct World(CordDispatcher);

impl std::ops::Deref for World {
    type Target = CordDispatcher;

    fn deref(&self) -> &CordDispatcher {
        &self.0
    }
}

impl World {
    fn new(pool: Pool) -> Self {
        Self(CordDispatcher::new(pool))
    }

    /// Subscribe `connection` to `cord_ids` as `actor` (`presence_watch`),
    /// answering the cords subscribed.
    async fn subscribe(
        &self,
        actor: Uuid,
        connection: ConnectionId,
        cord_ids: &[Uuid],
    ) -> Vec<Uuid> {
        let answered = assert_rpc_ok(
            self.perform(
                actor,
                CredentialType::Session,
                Some(connection),
                "presence_watch",
                // named, since an account may hold several actors
                json!({ "set_ids": cord_ids, "acting": actor }),
            )
            .await,
        );
        answered["snapshots"]
            .as_array()
            .expect("snapshots")
            .iter()
            .map(|snapshot| {
                serde_json::from_value(snapshot["set_id"].clone()).expect("a cord's set id")
            })
            .collect()
    }

    /// A connection of `actor`'s subscribed to `cord`, drained of nothing.
    async fn subscribed(&self, actor: Uuid, cord: Uuid) -> (ConnectionId, ConnectionReceiver) {
        let (connection, receiver) = self.connect();
        assert_eq!(self.subscribe(actor, connection, &[cord]).await, [cord]);
        (connection, receiver)
    }

    /// Write `body` to `space` as `actor` under `nonce`, returning the message.
    async fn send(&self, actor: Uuid, cord: Uuid, space: Uuid, body: &str, nonce: &str) -> Value {
        self.ok(
            actor,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": space, "body": body, "nonce": nonce }),
        )
        .await["message"]
            .clone()
    }

    async fn chat(&self, owner: Uuid, cord: Uuid, name: &str) -> Uuid {
        self.create_space(
            owner,
            json!({ "cord_id": cord, "kind": "chat", "name": name }),
        )
        .await
    }

    /// Start a thread in the forum space `board` as `actor` under `nonce`,
    /// returning `{thread, post}`.
    async fn thread(&self, actor: Uuid, cord: Uuid, board: Uuid, nonce: &str) -> Value {
        self.ok(
            actor,
            "cord_forum_thread_create",
            thread_params(cord, board, nonce),
        )
        .await
    }

    /// Reply to `parent` in the forum space `board` as `actor` under
    /// `nonce`, returning the post.
    async fn reply(
        &self,
        actor: Uuid,
        cord: Uuid,
        board: Uuid,
        parent: &Value,
        nonce: &str,
    ) -> Value {
        let answered = self
            .ok(
                actor,
                "cord_forum_post_create",
                reply_params(cord, board, parent, nonce),
            )
            .await;
        // the thread is the push's alone
        assert_eq!(
            answered.as_object().map(serde_json::Map::len),
            Some(2),
            "{answered}"
        );
        assert_eq!(answered["outcome"], "written", "{answered}");
        answered["post"].clone()
    }

    /// The thread `thread_id` of the forum space `board` as its list answers
    /// it to `actor`.
    async fn listed_thread(
        &self,
        actor: Uuid,
        cord: Uuid,
        board: Uuid,
        thread_id: &Value,
    ) -> Value {
        self.ok(
            actor,
            "cord_forum_post_list",
            json!({ "cord_id": cord, "space_id": board, "thread_id": thread_id }),
        )
        .await["thread"]
            .clone()
    }
}

/// `cord_forum_thread_create`'s params for a thread titled after `nonce`.
fn thread_params(cord: Uuid, board: Uuid, nonce: &str) -> Value {
    json!({
        "cord_id": cord,
        "space_id": board,
        "title": nonce,
        "body": format!("about {nonce}"),
        "nonce": nonce,
    })
}

/// `cord_forum_post_create`'s params for a reply to `parent`.
fn reply_params(cord: Uuid, board: Uuid, parent: &Value, nonce: &str) -> Value {
    json!({
        "cord_id": cord,
        "space_id": board,
        "parent_id": parent["id"],
        "body": "a reply",
        "nonce": nonce,
    })
}

/// A watch and a hold each take at most the spine's `PRESENCE_SET_IDS_MAX`
/// set ids, repeats counted before they're deduplicated: one copy past it is
/// refused at params, a plain `invalid_params`; exactly that many copies of
/// one cord answer it once.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_batch_of_set_ids_is_bounded_by_the_spines_cap() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "batch_owner").await;
    let member = seed_actor(pool, "batch_member").await;
    let cord = create_cord(pool, "the shed", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    // shown in the cord, so a hold admits it
    world
        .ok(member, "cord_presence_set", json!({ "visible": true }))
        .await;

    let copies = |count: usize| vec![cord; count];
    for method in ["presence_watch", "presence_hold"] {
        let (connection, _receiver) = world.connect();
        let refused = world
            .perform(
                member,
                CredentialType::Session,
                Some(connection),
                method,
                json!({ "set_ids": copies(PRESENCE_SET_IDS_MAX + 1) }),
            )
            .await
            .expect_err("one past the cap is refused");
        assert_eq!(refused.code, JsonrpcErrorCode::InvalidParams, "{method}");
        assert!(
            refused
                .data
                .as_ref()
                .is_none_or(|data| data.get("reason").is_none()),
            "{method}: no reason, {:?}",
            refused.data
        );

        let answered = assert_rpc_ok(
            world
                .perform(
                    member,
                    CredentialType::Session,
                    Some(connection),
                    method,
                    json!({ "set_ids": copies(PRESENCE_SET_IDS_MAX) }),
                )
                .await,
        );
        if method == "presence_watch" {
            let snapshots = answered["snapshots"].as_array().expect("snapshots");
            assert_eq!(snapshots.len(), 1, "one snapshot: {answered}");
            assert_eq!(snapshots[0]["set_id"], json!(cord));
        } else {
            assert_eq!(answered, json!({ "set_ids": [cord] }));
        }
        world.connections.remove_connection(connection);
    }
}

/// Every frame queued on `receiver` so far, parsed.
fn frames(receiver: &mut ConnectionReceiver) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = receiver.try_recv() {
        frames.push(serde_json::from_str(frame.as_str()).expect("a JSON frame"));
    }
    frames
}

/// The `cord_chat_event` params among `frames`.
fn chat_events(frames: &[Value]) -> Vec<&Value> {
    frames
        .iter()
        .filter(|frame| frame["method"] == "cord_chat_event")
        .map(|frame| &frame["params"])
        .collect()
}

/// The `cord_forum_event` params among `frames`.
fn forum_events(frames: &[Value]) -> Vec<&Value> {
    frames
        .iter()
        .filter(|frame| frame["method"] == "cord_forum_event")
        .map(|frame| &frame["params"])
        .collect()
}

/// The ids of the posts among `frames`' forum events.
fn heard_posts(frames: &[Value]) -> Vec<Value> {
    forum_events(frames)
        .iter()
        .map(|event| event["post"]["id"].clone())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_cord_sets_push_to_members_only() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "rooms_owner").await;
    let member = seed_actor(pool, "rooms_member").await;
    let cord = create_cord(pool, "the yard", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let table = world.chat(owner, cord, "the table").await;

    // A test-wide bound, so a leaked or re-entrant fence fails the test
    // rather than hanging it.
    let scenarios = async {
        scenario_a_subscribe_answers_the_callers_cords(&world, cord, owner, member).await;
        scenario_a_subscribe_past_the_cap_admits_none(&world, cord, owner).await;
        scenario_a_message_reaches_every_subscriber_once(&world, cord, table, owner, member).await;
        scenario_edits_and_deletes_reach_every_subscriber(&world, cord, table, owner, member).await;
        scenario_reactions_reach_every_subscriber(&world, cord, table, owner, member).await;
        scenario_a_publish_waits_out_a_removal_holding_the_fence(&world, cord, table, owner).await;
        scenario_a_removed_member_hears_nothing_after(&world, cord, table, owner).await;
        scenario_leave_and_ban_end_subscriptions_too(&world, cord, table, owner).await;
        scenario_an_unsubscribe_ends_the_stream(&world, cord, table, owner, member).await;
        scenario_concurrent_removals_and_a_message_all_answer(&world, cord, table, owner).await;
    };
    assert!(
        tokio::time::timeout(Duration::from_secs(120), scenarios)
            .await
            .is_ok(),
        "the scenarios hung: a fence leaked or was taken twice"
    );
}

/// A member's cords and no others, each once; a token is refused; a call
/// over no socket is a method no server mounts.
async fn scenario_a_subscribe_answers_the_callers_cords(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let stranger = seed_actor(&world.pool, "rooms_stranger").await;
    let theirs = create_cord(&world.pool, "their yard", stranger).await.id;
    let missing = Uuid::new_v4();
    let (connection, mut receiver) = world.connect();
    assert_eq!(
        world
            .subscribe(member, connection, &[theirs, cord, missing, cord])
            .await,
        [cord]
    );
    // a cord's id in any form but the canonical one names no set the caller
    // may watch, so a cord is one set
    let watched = assert_rpc_ok(
        world
            .perform(
                member,
                CredentialType::Session,
                Some(world.connect().0),
                "presence_watch",
                json!({ "set_ids": [
                    cord.to_string().to_uppercase(),
                    cord.simple().to_string(),
                    format!("{{{cord}}}"),
                ] }),
            )
            .await,
    );
    assert_eq!(watched, json!({ "snapshots": [] }));
    assert_eq!(
        world.subscribe(owner, world.connect().0, &[]).await,
        Vec::<Uuid>::new()
    );
    // a subscription tells no one anything
    assert!(frames(&mut receiver).is_empty());

    let token = world
        .perform(
            member,
            CredentialType::ApiToken,
            Some(world.connect().0),
            "presence_watch",
            json!({ "set_ids": [cord] }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&token),
        (StatusCode::FORBIDDEN, Some("credential_type_required"))
    );
    let over_http = world
        .perform(
            member,
            CredentialType::Session,
            None,
            "presence_watch",
            json!({ "set_ids": [cord] }),
        )
        .await;
    assert_eq!(rpc_refusal(&over_http), (StatusCode::NOT_FOUND, None));
}

/// A connection one watch short of its cap: a subscribe of two cords
/// doesn't fit, so it answers `presence_watch_limit` and admits neither; one
/// cord fits, and a cord it already watches counts nothing.
async fn scenario_a_subscribe_past_the_cap_admits_none(world: &World, cord: Uuid, owner: Uuid) {
    let other = create_cord(&world.pool, "the porch", owner).await.id;
    let (connection, _receiver) = world.connect();
    let fillers: Vec<PresenceSetId> = (0..CORD_SUBSCRIPTION_MAX - 1)
        .map(|i| PresenceSetId::parse(&format!("filler-{i}")).expect("a set id"))
        .collect();
    let pending = world
        .sets
        .registry
        .reserve_watches(connection, owner, fillers)
        .expect("reserved");
    world
        .sets
        .registry
        .admit_watches(pending.into_iter().map(|watch| (watch, None)).collect())
        .expect("watching");
    let refused = world
        .perform(
            owner,
            CredentialType::Session,
            Some(connection),
            "presence_watch",
            json!({ "set_ids": [cord, other], "acting": owner }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&refused),
        (StatusCode::CONFLICT, Some("presence_watch_limit"))
    );
    // nothing admitted: neither cord is there to unsubscribe
    let unsubscribed = world
        .perform(
            owner,
            CredentialType::Session,
            Some(connection),
            "presence_unwatch",
            json!({ "set_ids": [cord, other], "acting": owner }),
        )
        .await;
    assert_eq!(assert_rpc_ok(unsubscribed), json!({ "set_ids": [] }));
    assert_eq!(world.subscribe(owner, connection, &[cord]).await, [cord]);
    assert_eq!(world.subscribe(owner, connection, &[cord]).await, [cord]);
    let refused = world
        .perform(
            owner,
            CredentialType::Session,
            Some(connection),
            "presence_watch",
            json!({ "set_ids": [cord, other], "acting": owner }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&refused),
        (StatusCode::CONFLICT, Some("presence_watch_limit"))
    );
    world.connections.remove_connection(connection);
}

/// Each subscribed connection hears a message once, its author's included,
/// with the message as the list answers it; a connection whose subscribe
/// left the cord out hears nothing; a nonce's repeat publishes nothing.
async fn scenario_a_message_reaches_every_subscriber_once(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let stranger = seed_actor(&world.pool, "rooms_eavesdropper").await;
    let (theirs, mut strangers) = world.connect();
    assert!(world.subscribe(stranger, theirs, &[cord]).await.is_empty());

    let message = world
        .send(member, cord, table, "hello yard, @rooms_owner", "n-1")
        .await;
    // the push carries the message whole, its mentions included
    assert_eq!(message["mentions"], json!([owner]));
    let expected = json!({ "cord_id": cord, "space_id": table, "message": message });
    for receiver in [&mut owners, &mut members] {
        let frames = frames(receiver);
        assert_eq!(chat_events(&frames), [&expected]);
    }
    assert!(frames(&mut strangers).is_empty());
    let listed = world
        .ok(
            owner,
            "cord_chat_message_list",
            json!({ "cord_id": cord, "space_id": table }),
        )
        .await;
    assert_eq!(listed["messages"][0], message);

    // the retry answers the message, and nobody hears it twice
    assert_eq!(
        world
            .send(member, cord, table, "hello yard, @rooms_owner", "n-1")
            .await,
        message
    );
    assert!(frames(&mut owners).is_empty());
    assert!(frames(&mut members).is_empty());
}

/// An edit and a delete each reach every subscriber once, as the message it
/// left; an edit to the same body and a repeated delete reach no one.
async fn scenario_edits_and_deletes_reach_every_subscriber(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let message = world
        .send(member, cord, table, "first draft", "edit-1")
        .await;
    let target = json!({ "cord_id": cord, "space_id": table, "message_id": message["id"] });
    let with_body = |body: &str| {
        let mut params = target.clone();
        params["body"] = json!(body);
        params
    };
    let edited = world
        .ok(
            member,
            "cord_chat_message_update",
            with_body("second draft"),
        )
        .await["message"]
        .clone();
    assert_eq!(edited["revision"], 1);
    let deleted = world
        .ok(owner, "cord_chat_message_delete", target.clone())
        .await["message"]
        .clone();
    assert_eq!(deleted["revision"], 2);
    let event = |message: &Value| json!({ "cord_id": cord, "space_id": table, "message": message });
    let expected = [event(&message), event(&edited), event(&deleted)];
    for receiver in [&mut owners, &mut members] {
        let frames = frames(receiver);
        assert_eq!(chat_events(&frames), expected.iter().collect::<Vec<_>>());
    }
    // nothing changed, so nothing is heard
    assert_eq!(
        world
            .ok(owner, "cord_chat_message_delete", target.clone())
            .await["message"],
        deleted
    );
    assert!(frames(&mut owners).is_empty());
    assert!(frames(&mut members).is_empty());
    let unchanged = world.send(member, cord, table, "steady", "edit-2").await;
    frames(&mut owners);
    frames(&mut members);
    let same = json!({
        "cord_id": cord,
        "space_id": table,
        "message_id": unchanged["id"],
        "body": " steady ",
    });
    assert_eq!(
        world.ok(member, "cord_chat_message_update", same).await["message"],
        unchanged
    );
    assert!(frames(&mut owners).is_empty());
    assert!(frames(&mut members).is_empty());
}

/// The `cord_chat_reaction_event` params among `frames`.
fn reaction_events(frames: &[Value]) -> Vec<&Value> {
    frames
        .iter()
        .filter(|frame| frame["method"] == "cord_chat_reaction_event")
        .map(|frame| &frame["params"])
        .collect()
}

/// A reaction added or removed reaches every subscriber once, the message's
/// whole set of reactions as the verb answered it, and no chat event; a
/// repeat that changes nothing reaches no one.
async fn scenario_reactions_reach_every_subscriber(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let message = world
        .send(member, cord, table, "react here", "react-1")
        .await;
    frames(&mut owners);
    frames(&mut members);
    let reaction = |emoji: &str| {
        json!({
            "cord_id": cord,
            "space_id": table,
            "message_id": message["id"],
            "emoji": emoji,
        })
    };
    let added = world
        .ok(owner, "cord_chat_reaction_add", reaction("\u{1F440}"))
        .await;
    let removed = world
        .ok(owner, "cord_chat_reaction_remove", reaction("\u{1F440}"))
        .await;
    assert_eq!(added["reaction_revision"], 1);
    assert_eq!(removed["reaction_revision"], 2);
    let event = |answer: &Value| {
        let mut params = answer.clone();
        params["cord_id"] = json!(cord);
        params["space_id"] = json!(table);
        params
    };
    let expected = [event(&added), event(&removed)];
    for receiver in [&mut owners, &mut members] {
        let frames = frames(receiver);
        assert_eq!(
            reaction_events(&frames),
            expected.iter().collect::<Vec<_>>()
        );
        assert!(chat_events(&frames).is_empty());
    }
    // nothing changed, so nothing is heard
    assert_eq!(
        world
            .ok(owner, "cord_chat_reaction_remove", reaction("\u{1F440}"))
            .await,
        removed
    );
    assert!(frames(&mut owners).is_empty());
    assert!(frames(&mut members).is_empty());
}

/// While a removal holds the cord's set's fence, a message commits but its
/// publish waits; it goes out once the fence drops, after the eviction the
/// removal ran under it, so the evicted connection never hears it.
async fn scenario_a_publish_waits_out_a_removal_holding_the_fence(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
) {
    let leaving = seed_actor(&world.pool, "rooms_guarded").await;
    add_member(&world.pool, cord, leaving, CordRole::Member).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut leavers) = world.subscribed(leaving, cord).await;

    // the fence a removal holds (`queue_presence_evict`), taken bare
    let fence = world.sets.registry.fence(&cord_presence_set_id(cord)).await;
    let sending = world.spawn_call(
        owner,
        "cord_chat_message_create",
        json!({ "cord_id": cord, "space_id": table, "body": "behind the fence", "nonce": "g-1" }),
    );
    // the message commits, and its answer waits on its publish
    let mut committed = false;
    for _ in 0..200 {
        let count: i64 = world
            .pool
            .get()
            .await
            .expect("pool.get")
            .query_one(
                "SELECT count(*) FROM cord_chat_message WHERE nonce = 'g-1'",
                &[],
            )
            .await
            .expect("count")
            .get(0);
        if count == 1 {
            committed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(committed, "the message commits");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!sending.is_finished(), "the publish waits on the fence");
    assert!(frames(&mut owners).is_empty());

    // the removal's eviction, as its post-commit effect runs it, then the drop
    world.sets.registry.evict(
        &fuz_realtime::PresenceEvictTarget::ActorInScope {
            actor_id: leaving,
            scope: cord_server::cord_sets::cord_scope(cord),
        },
        fuz_realtime::EvictReason::Removed,
    );
    drop(fence);
    let sent = assert_rpc_ok(sending.await.expect("the send task"));
    assert_eq!(
        chat_events(&frames(&mut owners)),
        [&json!({ "cord_id": cord, "space_id": table, "message": sent["message"] })]
    );
    let leavers = frames(&mut leavers);
    assert!(chat_events(&leavers).is_empty(), "{leavers:?}");
    assert_eq!(leavers[0]["method"], "presence_watch_ended");
}

/// A remove answers with the removed member's subscriptions ended (told
/// `presence_watch_ended`), so a message written after reaches the members who
/// stay and not them, and they can't subscribe again.
async fn scenario_a_removed_member_hears_nothing_after(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
) {
    let removed = seed_actor(&world.pool, "rooms_removed").await;
    add_member(&world.pool, cord, removed, CordRole::Member).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (connection, mut removeds) = world.subscribed(removed, cord).await;

    world
        .ok(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": removed }),
        )
        .await;
    let ended = frames(&mut removeds);
    assert_eq!(ended.len(), 1, "{ended:?}");
    assert_eq!(ended[0]["method"], "presence_watch_ended");
    assert_eq!(ended[0]["params"]["set_id"], json!(cord));
    assert_eq!(ended[0]["params"]["reason"], "removed");

    world
        .send(owner, cord, table, "after they left", "r-1")
        .await;
    assert!(frames(&mut removeds).is_empty());
    assert_eq!(chat_events(&frames(&mut owners)).len(), 1);
    assert!(
        world
            .subscribe(removed, connection, &[cord])
            .await
            .is_empty()
    );
}

/// Leave and ban end their member's subscriptions as remove does; a ban
/// reaches every actor of the account.
async fn scenario_leave_and_ban_end_subscriptions_too(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
) {
    let leaver = seed_actor(&world.pool, "rooms_leaver").await;
    add_member(&world.pool, cord, leaver, CordRole::Member).await;
    let (_, mut leavers) = world.subscribed(leaver, cord).await;
    world
        .ok(leaver, "cord_leave", json!({ "cord_id": cord }))
        .await;
    assert_eq!(frames(&mut leavers)[0]["method"], "presence_watch_ended");

    // two actors of one account, each in the cord on a socket of its own:
    // banning one reaches both
    let (banned_account, banned) =
        fuz_testing::seed_account_actor(&world.pool, "rooms_banned").await;
    let other =
        fuz_testing::seed_extra_actor(&world.pool, banned_account, "sets banned other").await;
    add_member(&world.pool, cord, banned, CordRole::Member).await;
    add_member(&world.pool, cord, other, CordRole::Member).await;
    let (_, mut banneds) = world.subscribed(banned, cord).await;
    let (_, mut others) = world.subscribed(other, cord).await;
    world
        .ok(
            owner,
            "cord_member_ban",
            json!({ "cord_id": cord, "actor_id": banned }),
        )
        .await;
    for receiver in [&mut banneds, &mut others] {
        assert_eq!(frames(receiver)[0]["method"], "presence_watch_ended");
    }

    world.send(owner, cord, table, "quiet now", "lb-1").await;
    assert!(frames(&mut leavers).is_empty());
    assert!(frames(&mut banneds).is_empty());
    assert!(frames(&mut others).is_empty());
}

/// Two removals and a message on one cord at once, through the dispatcher:
/// all three answer, and each removed member's last frame is its
/// subscription's end. A smoke test of the shape as built, not a lock-order
/// guard: a second removal waits at the cord's row lock before it reaches
/// the fence, so even a fence moved earlier would serialize and answer. The
/// fence's ordering is pinned by
/// `scenario_a_publish_waits_out_a_removal_holding_the_fence` and the unit
/// tests; the test-wide timeout turns a leaked or re-entrant fence into a
/// failure rather than a hang.
async fn scenario_concurrent_removals_and_a_message_all_answer(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
) {
    let mut removed = Vec::new();
    for name in ["rooms_racer_a", "rooms_racer_b"] {
        let actor = seed_actor(&world.pool, name).await;
        add_member(&world.pool, cord, actor, CordRole::Member).await;
        let (_, receiver) = world.subscribed(actor, cord).await;
        removed.push((actor, receiver));
    }
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let calls = [
        world.spawn_call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": removed[0].0 }),
        ),
        world.spawn_call(
            owner,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": table, "body": "mid-race", "nonce": "race-1" }),
        ),
        world.spawn_call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": removed[1].0 }),
        ),
    ];
    let answered = tokio::time::timeout(Duration::from_secs(30), join_in_order(calls))
        .await
        .expect("no wait cycle: every call answers");
    for result in answered {
        assert_rpc_ok(result.expect("the task"));
    }
    assert_eq!(chat_events(&frames(&mut owners)).len(), 1);
    for (_, receiver) in &mut removed {
        let frames = frames(receiver);
        assert_eq!(
            frames.last().map(|frame| &frame["method"]),
            Some(&json!("presence_watch_ended")),
            "{frames:?}"
        );
    }
}

/// Await every task, in order.
async fn join_in_order<T>(
    tasks: [tokio::task::JoinHandle<T>; 3],
) -> Vec<Result<T, tokio::task::JoinError>> {
    let mut results = Vec::with_capacity(tasks.len());
    for task in tasks {
        results.push(task.await);
    }
    results
}

/// An unsubscribe answers the cords it ended and stops their messages; a
/// cord not subscribed is left out.
async fn scenario_an_unsubscribe_ends_the_stream(
    world: &World,
    cord: Uuid,
    table: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let (connection, mut members) = world.subscribed(member, cord).await;
    let unsubscribed = world
        .perform(
            member,
            CredentialType::Session,
            Some(connection),
            "presence_unwatch",
            json!({ "set_ids": [cord, Uuid::new_v4()] }),
        )
        .await;
    assert_eq!(assert_rpc_ok(unsubscribed), json!({ "set_ids": [cord] }));
    world.send(owner, cord, table, "anyone?", "u-1").await;
    assert!(frames(&mut members).is_empty());
}

// -- Restricted spaces ----------------------------------------------------------

/// How many `method` notifications are among `frames`.
fn count_of(frames: &[Value], method: &str) -> usize {
    frames
        .iter()
        .filter(|frame| frame["method"] == method)
        .count()
}

/// The ids of the messages among `frames`' chat events.
fn heard_messages(frames: &[Value]) -> Vec<Value> {
    chat_events(frames)
        .iter()
        .map(|event| event["message"]["id"].clone())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restricted_space_pushes_to_its_viewers_alone() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "veil_owner").await;
    let steward = seed_actor(pool, "veil_steward").await;
    let listed = seed_actor(pool, "veil_listed").await;
    let unlisted = seed_actor(pool, "veil_unlisted").await;
    let cord = create_cord(pool, "the veil", owner).await.id;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, listed, CordRole::Member).await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    let open = world.chat(owner, cord, "the hall").await;
    let closed = serde_json::from_value::<Uuid>(
        world
            .ok(
                owner,
                "cord_space_create",
                json!({
                    "cord_id": cord,
                    "kind": "chat",
                    "name": "the snug",
                    "restricted": true,
                    "actor_ids": [listed],
                }),
            )
            .await["space"]["id"]
            .clone(),
    )
    .expect("a space id");

    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut stewards) = world.subscribed(steward, cord).await;
    let (_, mut listeds) = world.subscribed(listed, cord).await;
    let (_, mut unlisteds) = world.subscribed(unlisted, cord).await;

    // a message, its edit, its reaction, and its delete reach the viewers
    let message = world
        .send(listed, cord, closed, "for the few", "veil-1")
        .await;
    let target = json!({ "cord_id": cord, "space_id": closed, "message_id": message["id"] });
    let mut edit = target.clone();
    edit["body"] = json!("for the few, edited");
    world.ok(listed, "cord_chat_message_update", edit).await;
    let mut react = target.clone();
    react["emoji"] = json!("\u{1F44D}");
    world.ok(steward, "cord_chat_reaction_add", react).await;
    world
        .ok(owner, "cord_chat_message_delete", target.clone())
        .await;
    for viewer in [&mut owners, &mut stewards, &mut listeds] {
        let frames = frames(viewer);
        assert_eq!(chat_events(&frames).len(), 3, "{frames:?}");
        assert_eq!(reaction_events(&frames).len(), 1, "{frames:?}");
    }
    let frames_unlisted = frames(&mut unlisteds);
    assert!(
        chat_events(&frames_unlisted).is_empty(),
        "{frames_unlisted:?}"
    );
    assert!(reaction_events(&frames_unlisted).is_empty());
    // the open space still reaches everyone, the unlisted member included
    let hello = world
        .send(unlisted, cord, open, "hello hall", "veil-2")
        .await;
    for receiver in [&mut owners, &mut stewards, &mut listeds, &mut unlisteds] {
        assert_eq!(heard_messages(&frames(receiver)), [hello["id"].clone()]);
    }

    // taken off the list: told the spaces changed, nothing after reaches
    // them there, and their subscription to the cord stays
    world
        .ok(
            owner,
            "cord_space_member_remove",
            json!({ "cord_id": cord, "space_id": closed, "actor_ids": [listed] }),
        )
        .await;
    let after_removal = frames(&mut listeds);
    assert_eq!(count_of(&after_removal, "cord_spaces_changed"), 1);
    assert_eq!(count_of(&after_removal, "presence_watch_ended"), 0);
    for others in [&mut owners, &mut stewards, &mut unlisteds] {
        assert_eq!(count_of(&frames(others), "cord_spaces_changed"), 1);
    }
    let later = world
        .send(owner, cord, closed, "just us now", "veil-3")
        .await;
    assert!(heard_messages(&frames(&mut listeds)).is_empty());
    assert_eq!(
        heard_messages(&frames(&mut stewards)),
        [later["id"].clone()]
    );
    frames(&mut owners);
    let hall = world.send(owner, cord, open, "still here?", "veil-4").await;
    assert_eq!(heard_messages(&frames(&mut listeds)), [hall["id"].clone()]);

    // a steward demoted while unlisted hears nothing written there after
    world
        .ok(
            owner,
            "cord_member_role_set",
            json!({ "cord_id": cord, "actor_id": steward, "role": "cord_member" }),
        )
        .await;
    assert_eq!(count_of(&frames(&mut stewards), "cord_spaces_changed"), 1);
    world
        .send(owner, cord, closed, "owners only", "veil-5")
        .await;
    assert!(heard_messages(&frames(&mut stewards)).is_empty());
    frames(&mut owners);
    frames(&mut unlisteds);
    frames(&mut listeds);

    // opened, it's everyone's again
    world
        .ok(
            owner,
            "cord_space_update",
            json!({ "cord_id": cord, "space_id": closed, "restricted": false }),
        )
        .await;
    let opened = world.send(owner, cord, closed, "come in", "veil-6").await;
    for receiver in [&mut owners, &mut stewards, &mut listeds, &mut unlisteds] {
        let frames = frames(receiver);
        assert_eq!(count_of(&frames, "cord_spaces_changed"), 1);
        assert_eq!(heard_messages(&frames), [opened["id"].clone()]);
    }
}

/// A thread started and a reply each reach every subscriber once, the
/// author's own included: the post as the verb answered it, with its thread
/// as the write left it. A repeated nonce and a refused write reach no one; a
/// purged author is nulled in the next push's thread; and a removed member
/// hears nothing after.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forum_writes_reach_every_subscriber() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "board_owner").await;
    let member = seed_actor(pool, "board_member").await;
    let guest = seed_actor(pool, "board_guest").await;
    let cord = create_cord(pool, "the meeting hall", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    add_member(pool, cord, guest, CordRole::Member).await;
    let board = world
        .create_space(
            owner,
            json!({ "cord_id": cord, "kind": "forum", "name": "the board" }),
        )
        .await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let event = |thread: &Value, post: &Value| json!({ "cord_id": cord, "space_id": board, "thread": thread, "post": post });

    let started = world.thread(guest, cord, board, "picnic").await;
    let opening = &started["post"];
    let other = world.thread(member, cord, board, "rota").await;
    let expected = [
        event(&started["thread"], opening),
        event(&other["thread"], &other["post"]),
    ];
    for receiver in [&mut owners, &mut members] {
        assert_eq!(
            forum_events(&frames(receiver)),
            expected.iter().collect::<Vec<_>>()
        );
    }

    // a reply's push carries its thread as the list now answers it, bumped
    let first = world.reply(member, cord, board, opening, "r-1").await;
    let after_first = world
        .listed_thread(owner, cord, board, &started["thread"]["id"])
        .await;
    assert_eq!(after_first["reply_count"], 1);
    assert_eq!(after_first["activity_seq"], first["seq"]);
    assert_eq!(after_first["author_id"], json!(guest));
    let second = world.reply(owner, cord, board, &first, "r-2").await;
    let after_second = world
        .listed_thread(owner, cord, board, &started["thread"]["id"])
        .await;
    assert_eq!(after_second["reply_count"], 2);
    let expected = [event(&after_first, &first), event(&after_second, &second)];
    for receiver in [&mut owners, &mut members] {
        assert_eq!(
            forum_events(&frames(receiver)),
            expected.iter().collect::<Vec<_>>()
        );
    }

    // a repeat answers what was written, and nobody hears it twice
    assert_eq!(
        world.thread(guest, cord, board, "picnic").await["post"],
        *opening
    );
    assert_eq!(
        world.reply(member, cord, board, opening, "r-1").await,
        first
    );
    // and a refused write is heard by no one
    for (method, params) in [
        (
            "cord_forum_post_create",
            reply_params(cord, board, &json!({ "id": Uuid::new_v4() }), "lost"),
        ),
        // a thread's nonce on a reply, and a reply's on a thread
        (
            "cord_forum_post_create",
            reply_params(cord, board, opening, "rota"),
        ),
        (
            "cord_forum_thread_create",
            thread_params(cord, board, "r-1"),
        ),
        (
            "cord_forum_thread_create",
            thread_params(cord, Uuid::new_v4(), "nowhere"),
        ),
    ] {
        let refused = world
            .perform(member, CredentialType::Session, None, method, params)
            .await;
        assert!(refused.is_err(), "{method}: {refused:?}");
    }
    for receiver in [&mut owners, &mut members] {
        let frames = frames(receiver);
        assert!(frames.is_empty(), "{frames:?}");
    }

    // an edit and a delete carry the post they leave and its thread, and a
    // lock or a pin the thread alone, with no post
    let on_post = json!({ "cord_id": cord, "space_id": board, "post_id": first["id"] });
    let on_thread =
        json!({ "cord_id": cord, "space_id": board, "thread_id": started["thread"]["id"] });
    for (actor, method, named, extra) in [
        (
            member,
            "cord_forum_post_update",
            &on_post,
            json!({ "body": "another word" }),
        ),
        (
            owner,
            "cord_forum_thread_update",
            &on_thread,
            json!({ "pinned": true }),
        ),
        (
            owner,
            "cord_forum_thread_update",
            &on_thread,
            json!({ "pinned": false, "locked": true }),
        ),
        (
            owner,
            "cord_forum_thread_update",
            &on_thread,
            json!({ "locked": false }),
        ),
        (owner, "cord_forum_post_delete", &on_post, json!({})),
    ] {
        let params = crate::common::with_params(named.clone(), extra);
        let changed = world.ok(actor, method, params.clone()).await;
        let expected = event(
            &changed["thread"],
            changed.get("post").unwrap_or(&Value::Null),
        );
        // the same again changes nothing, and is told to no one
        assert_eq!(world.ok(actor, method, params).await, changed);
        for receiver in [&mut owners, &mut members] {
            assert_eq!(forum_events(&frames(receiver)), [&expected], "{method}");
        }
    }
    for (method, params) in [
        (
            "cord_forum_post_update",
            crate::common::with_params(on_post, json!({ "body": "back" })),
        ),
        (
            "cord_forum_thread_update",
            crate::common::with_params(on_thread, json!({ "pinned": true })),
        ),
    ] {
        let refused = world
            .perform(member, CredentialType::Session, None, method, params)
            .await;
        assert!(refused.is_err(), "{method}: {refused:?}");
    }
    for receiver in [&mut owners, &mut members] {
        let frames = frames(receiver);
        assert!(frames.is_empty(), "{frames:?}");
    }

    // the opening post's author purged, the next push's thread names no one
    let account = account_of(pool, guest).await;
    Remover::seed(pool)
        .await
        .purge(pool, account)
        .await
        .expect("the purge commits");
    let third = world.reply(owner, cord, board, opening, "r-3").await;
    let heard = frames(&mut members);
    let heard = forum_events(&heard);
    assert_eq!(heard.len(), 1);
    assert_eq!(heard[0]["thread"]["author_id"], Value::Null);
    assert_eq!(
        *heard[0],
        event(
            &world
                .listed_thread(owner, cord, board, &started["thread"]["id"])
                .await,
            &third
        )
    );
    frames(&mut owners);

    // removed, the member hears their subscription end and nothing after
    world
        .ok(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": member }),
        )
        .await;
    world.thread(owner, cord, board, "after").await;
    world.reply(owner, cord, board, &third, "r-4").await;
    let after = frames(&mut members);
    assert_eq!(count_of(&after, "presence_watch_ended"), 1);
    assert!(forum_events(&after).is_empty(), "{after:?}");
    assert_eq!(forum_events(&frames(&mut owners)).len(), 2);
}

/// A restricted forum space's writes reach its viewers alone;
/// someone taken off its list hears nothing written there after, their
/// subscription staying; opened, it reaches everyone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restricted_forum_pushes_to_its_viewers_alone() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (cord, board, owner, listed) = veiled(&world, "closed_board", "forum").await;
    let unlisted = seed_actor(pool, "closed_board_unlisted").await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut listeds) = world.subscribed(listed, cord).await;
    let (_, mut unlisteds) = world.subscribed(unlisted, cord).await;

    let started = world.thread(listed, cord, board, "inside").await;
    let opening = &started["post"];
    let reply = world.reply(owner, cord, board, opening, "r-1").await;
    for viewer in [&mut owners, &mut listeds] {
        assert_eq!(
            heard_posts(&frames(viewer)),
            [opening["id"].clone(), reply["id"].clone()]
        );
    }
    let unheard = frames(&mut unlisteds);
    assert!(unheard.is_empty(), "{unheard:?}");

    // an edit, a delete, a lock, and a pin too
    let change = async |post: &Value| {
        for (method, extra) in [
            (
                "cord_forum_post_update",
                json!({ "post_id": post["id"], "body": "another word" }),
            ),
            ("cord_forum_post_delete", json!({ "post_id": post["id"] })),
            (
                "cord_forum_thread_update",
                json!({ "thread_id": post["thread_id"], "pinned": true, "locked": true }),
            ),
            (
                "cord_forum_thread_update",
                json!({ "thread_id": post["thread_id"], "pinned": false, "locked": false }),
            ),
        ] {
            let params =
                crate::common::with_params(json!({ "cord_id": cord, "space_id": board }), extra);
            world.ok(owner, method, params).await;
        }
    };
    let passing = world.reply(owner, cord, board, opening, "r-passing").await;
    change(&passing).await;
    for viewer in [&mut owners, &mut listeds] {
        assert_eq!(heard_posts(&frames(viewer)).len(), 5);
    }
    let unheard = frames(&mut unlisteds);
    assert!(unheard.is_empty(), "{unheard:?}");

    world
        .ok(
            owner,
            "cord_space_member_remove",
            json!({ "cord_id": cord, "space_id": board, "actor_ids": [listed] }),
        )
        .await;
    world.thread(owner, cord, board, "without-them").await;
    let unheard_of = world.reply(owner, cord, board, opening, "r-2").await;
    change(&unheard_of).await;
    let after_removal = frames(&mut listeds);
    assert!(forum_events(&after_removal).is_empty(), "{after_removal:?}");
    assert_eq!(count_of(&after_removal, "presence_watch_ended"), 0);
    assert_eq!(heard_posts(&frames(&mut owners)).len(), 6);

    world
        .ok(
            owner,
            "cord_space_update",
            json!({ "cord_id": cord, "space_id": board, "restricted": false }),
        )
        .await;
    let opened = world.reply(owner, cord, board, &reply, "r-3").await;
    for receiver in [&mut owners, &mut listeds, &mut unlisteds] {
        assert_eq!(heard_posts(&frames(receiver)), [opened["id"].clone()]);
    }
}

/// The `cord_spaces_changed` params among `frames`.
fn spaces_changed(frames: &[Value]) -> Vec<&Value> {
    frames
        .iter()
        .filter(|frame| frame["method"] == "cord_spaces_changed")
        .map(|frame| &frame["params"])
        .collect()
}

/// Every change to a cord's spaces tells its subscribers, nameless: create,
/// rename, restrict, a list change that changes something, and delete; a
/// list change that changes nothing tells no one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn space_changes_tell_the_cord() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "told_owner").await;
    let member = seed_actor(pool, "told_member").await;
    let cord = create_cord(pool, "the notice board", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let expected = json!({ "cord_id": cord });

    let space = world.chat(owner, cord, "the board").await;
    let named = json!({ "cord_id": cord, "space_id": space });
    let with = |extra: Value| {
        let mut params = named.clone();
        if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
            params.extend(extra.clone());
        }
        params
    };
    let steps: [(&'static str, Value); 5] = [
        ("cord_space_update", with(json!({ "name": "the pinboard" }))),
        ("cord_space_update", with(json!({ "restricted": true }))),
        (
            "cord_space_member_add",
            with(json!({ "actor_ids": [member] })),
        ),
        (
            "cord_space_member_remove",
            with(json!({ "actor_ids": [member] })),
        ),
        ("cord_space_delete", named.clone()),
    ];
    assert_eq!(spaces_changed(&frames(&mut members)), [&expected]);
    for (method, params) in steps {
        if method == "cord_space_delete" {
            // a remove of someone not listed changes nothing, and tells no one
            world
                .ok(
                    owner,
                    "cord_space_member_remove",
                    with(json!({ "actor_ids": [member] })),
                )
                .await;
            assert!(spaces_changed(&frames(&mut members)).is_empty());
        }
        world.ok(owner, method, params).await;
        assert_eq!(
            spaces_changed(&frames(&mut members)),
            [&expected],
            "{method}"
        );
    }
}

/// Any role that changed tells the cord its spaces changed, in a cord with no
/// restricted space too: across the managers' line every space's
/// `posts_wait` follows the role, and between owner and steward what the
/// member may change does. A role set that changes nothing tells no one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_role_that_changed_tells_the_cord() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "line_owner").await;
    let member = seed_actor(pool, "line_member").await;
    let other = seed_actor(pool, "line_other").await;
    let cord = create_cord(pool, "the open hall", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    add_member(pool, cord, other, CordRole::Member).await;
    world.chat(owner, cord, "the hall").await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let (_, mut others) = world.subscribed(other, cord).await;
    let expected = json!({ "cord_id": cord });
    frames(&mut members);
    frames(&mut others);
    let set = |role: &str| json!({ "cord_id": cord, "actor_id": member, "role": role });

    for (role, told) in [
        ("cord_steward", true),
        // the same role again changes nothing
        ("cord_steward", false),
        // owner and steward, both ways, are changes too
        ("cord_owner", true),
        ("cord_owner", false),
        ("cord_steward", true),
        ("cord_member", true),
    ] {
        world.ok(owner, "cord_member_role_set", set(role)).await;
        for receiver in [&mut members, &mut others] {
            let heard = frames(receiver);
            let want: &[&Value] = if told { &[&expected] } else { &[] };
            assert_eq!(spaces_changed(&heard), want, "{role}");
        }
    }
}

/// A chat or forum write and a change to who sees its space meet at the space's
/// counter, on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_and_a_visibility_change_meet_at_the_counter() {
    let db = crate::common::postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_write_after_the_change_reads_it(&world).await;
    scenario_a_change_after_the_write_waits_for_it(&world).await;
    scenario_a_write_after_a_restriction_reads_it(&world).await;
    scenario_a_restriction_after_the_write_waits_for_it(&world).await;
    for reply in [false, true] {
        scenario_a_forum_write_before_the_change_reads_before_it(&world, reply).await;
    }
    for (method, words) in [
        (
            "cord_forum_thread_create",
            json!({ "title": "after", "body": "after", "nonce": "after" }),
        ),
        (
            "cord_forum_post_create",
            json!({ "body": "after", "nonce": "after" }),
        ),
        ("cord_forum_post_update", json!({ "body": "after" })),
        ("cord_forum_post_delete", json!({})),
        ("cord_forum_thread_update", json!({ "locked": true })),
    ] {
        scenario_a_forum_write_after_the_change_reads_it(&world, method, words.clone()).await;
        scenario_a_forum_write_by_someone_taken_off_meanwhile_is_refused(&world, method, words)
            .await;
    }
    scenario_a_demotion_waits_for_a_forum_write(&world).await;
    scenario_a_write_by_someone_taken_off_meanwhile_is_refused(&world).await;
    scenario_a_write_by_someone_demoted_meanwhile_is_refused(&world).await;
    for (i, kind) in ["edit", "react", "delete"].into_iter().enumerate() {
        scenario_a_change_to_a_message_by_someone_demoted_meanwhile_is_refused(
            &world,
            &format!("demoted_change_{i}"),
            kind,
        )
        .await;
    }
    scenario_a_repeated_nonce_by_someone_taken_off_meanwhile_is_refused(&world).await;
}

/// A listed member's write whose gate read came before they were taken off
/// the list waits at the counter, then re-checks them against the audience
/// it reads there and is refused, as the gate would have after the change:
/// nothing lands in the space by someone who can't see it.
async fn scenario_a_write_by_someone_taken_off_meanwhile_is_refused(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, listed) = veiled(world, "taken_off", "chat").await;
    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        space,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let writing = world.spawn_call(
        listed,
        "cord_chat_message_create",
        json!({ "cord_id": cord, "space_id": space, "body": "sneaky", "nonce": "sneaky" }),
    );
    let written =
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await;
    assert_eq!(
        rpc_refusal(&written),
        (StatusCode::NOT_FOUND, Some("cord_space_not_found"))
    );
    assert_eq!(messages_in(pool, space).await, 0);
}

/// The same for a steward demoted while unlisted: the demotion's steps, in
/// the handler's order, held open; the steward's write, past its gate as a
/// manager, waits at the counter and is refused once the demotion commits.
async fn scenario_a_write_by_someone_demoted_meanwhile_is_refused(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, _) = veiled(world, "demoted_mid", "chat").await;
    let steward = seed_actor(pool, "demoted_mid_steward").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    held_tx!(pool, demotion);
    fuz_auth::query_scope_lock_shared(&demotion, cord)
        .await
        .expect("the scope lock");
    cord_server::cord_member_queries::query_cord_lock(&demotion, cord)
        .await
        .expect("the cord lock");
    let restricted = cord_server::cord_space_queries::query_cord_spaces_restricted_lock(
        &demotion,
        cord,
        CordKindMounts::ALL,
    )
    .await
    .expect("the restricted spaces");
    assert_eq!(restricted.len(), 1);
    query_cord_space_counter_audience_lock(&demotion, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_member_queries::query_cord_member_role_set(
        &demotion,
        &cord_server::cord_member_queries::cord_offer_check(&fuz_db::ActionDb::Tx(&demotion)),
        cord,
        owner,
        steward,
        CordRole::Member,
    )
    .await
    .expect("demoted");
    let writing = world.spawn_call(
        steward,
        "cord_chat_message_create",
        json!({ "cord_id": cord, "space_id": space, "body": "sneaky", "nonce": "sneaky" }),
    );
    let written =
        commit_once_waited_on(pool, demotion, writing, "the write waits at the counter").await;
    assert_eq!(
        rpc_refusal(&written),
        (StatusCode::NOT_FOUND, Some("cord_space_not_found"))
    );
    assert_eq!(messages_in(pool, space).await, 0);
}

/// A steward's edit, reaction, or delete (`kind`) of their own message,
/// past its gate as a manager, waits at the counter while a demotion that
/// closes the space to them holds it (its steps in the handler's order),
/// then re-checks them against the audience it reads there and is refused,
/// leaving the message as it was.
async fn scenario_a_change_to_a_message_by_someone_demoted_meanwhile_is_refused(
    world: &World,
    prefix: &str,
    kind: &str,
) {
    let pool = &world.pool;
    let (cord, space, owner, _) = veiled(world, prefix, "chat").await;
    let steward = seed_actor(pool, &format!("{prefix}_steward")).await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    let message = world
        .ok(
            steward,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": space, "body": "orig", "nonce": "orig" }),
        )
        .await["message"]["id"]
        .clone();
    held_tx!(pool, demotion);
    fuz_auth::query_scope_lock_shared(&demotion, cord)
        .await
        .expect("the scope lock");
    cord_server::cord_member_queries::query_cord_lock(&demotion, cord)
        .await
        .expect("the cord lock");
    cord_server::cord_space_queries::query_cord_spaces_restricted_lock(
        &demotion,
        cord,
        CordKindMounts::ALL,
    )
    .await
    .expect("the restricted spaces");
    query_cord_space_counter_audience_lock(&demotion, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_member_queries::query_cord_member_role_set(
        &demotion,
        &cord_server::cord_member_queries::cord_offer_check(&fuz_db::ActionDb::Tx(&demotion)),
        cord,
        owner,
        steward,
        CordRole::Member,
    )
    .await
    .expect("demoted");
    let (method, params) = match kind {
        "edit" => (
            "cord_chat_message_update",
            json!({ "cord_id": cord, "space_id": space, "message_id": message, "body": "changed" }),
        ),
        "react" => (
            "cord_chat_reaction_add",
            json!({ "cord_id": cord, "space_id": space, "message_id": message, "emoji": "\u{1F44D}" }),
        ),
        _ => (
            "cord_chat_message_delete",
            json!({ "cord_id": cord, "space_id": space, "message_id": message }),
        ),
    };
    let changing = world.spawn_call(steward, method, params);
    let changed =
        commit_once_waited_on(pool, demotion, changing, "the change waits at the counter").await;
    assert_eq!(
        rpc_refusal(&changed),
        (StatusCode::NOT_FOUND, Some("cord_space_not_found")),
        "{kind}"
    );
    let row = pool
        .get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT body, revision, reaction_revision, deleted_at IS NULL
             FROM cord_chat_message WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("the message");
    let body: String = row.get(0);
    let revision: i32 = row.get(1);
    let reaction_revision: i32 = row.get(2);
    let live: bool = row.get(3);
    assert_eq!(
        (body.as_str(), revision, reaction_revision, live),
        ("orig", 0, 0, true),
        "{kind}"
    );
}

/// A listed member's repeat of a nonce they already wrote, whose gate read
/// came before they were taken off the list, waits at the counter and is
/// refused there, ahead of the nonce's lookup, rather than answered the
/// message it first wrote.
async fn scenario_a_repeated_nonce_by_someone_taken_off_meanwhile_is_refused(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, listed) = veiled(world, "repeat_taken_off", "chat").await;
    let first = json!({ "cord_id": cord, "space_id": space, "body": "first", "nonce": "same" });
    world
        .ok(listed, "cord_chat_message_create", first.clone())
        .await;
    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        space,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let writing = world.spawn_call(listed, "cord_chat_message_create", first);
    assert_eq!(
        rpc_refusal(
            &commit_once_waited_on(pool, change, writing, "the repeat waits at the counter").await
        ),
        (StatusCode::NOT_FOUND, Some("cord_space_not_found"))
    );
}

/// `audience` is exactly the actors `expected`, a restricted space's.
#[track_caller]
fn assert_reaches(audience: &CordPushAudience, expected: &[Uuid]) {
    let actors = match audience {
        CordPushAudience::Everyone => None,
        CordPushAudience::Actors(actors) => Some(actors),
    }
    .expect("a restricted space's audience");
    let sorted = |ids: &[Uuid]| {
        let mut ids = ids.to_vec();
        ids.sort_unstable();
        ids
    };
    assert_eq!(sorted(actors), sorted(expected));
}

/// How many messages `space` holds.
async fn messages_in(pool: &Pool, space: Uuid) -> i64 {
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

/// A restricted space of `kind` with `listed` on its list, owned by `owner`.
async fn veiled(world: &World, prefix: &str, kind: &str) -> (Uuid, Uuid, Uuid, Uuid) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let listed = seed_actor(pool, &format!("{prefix}_listed")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, listed, CordRole::Member).await;
    let space = serde_json::from_value::<Uuid>(
        world
            .ok(
                owner,
                "cord_space_create",
                json!({
                    "cord_id": cord,
                    "kind": kind,
                    "name": "a closed table",
                    "restricted": true,
                    "actor_ids": [listed],
                }),
            )
            .await["space"]["id"]
            .clone(),
    )
    .expect("a space id");
    (cord, space, owner, listed)
}

/// The change holds the counter first (its steps through the queries, held
/// open): the write waits at the counter, then reads the audience the change
/// left, so its push never reaches the member taken off the list, nor does
/// its mention of them, resolved before the counter.
async fn scenario_a_write_after_the_change_reads_it(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, listed) = veiled(world, "change_first", "chat").await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut listeds) = world.subscribed(listed, cord).await;
    frames(&mut owners);

    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        space,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let writing = world.spawn_call(
        owner,
        "cord_chat_message_create",
        json!({
            "cord_id": cord,
            "space_id": space,
            "body": "after, @change_first_listed",
            "nonce": "after",
        }),
    );
    let written = assert_rpc_ok(
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await,
    );
    // named while still listed, but resolved before the counter: the
    // audience read there leaves them out
    assert_eq!(written["message"]["mentions"], json!([]));
    assert_eq!(
        heard_messages(&frames(&mut owners)),
        [written["message"]["id"].clone()]
    );
    assert!(heard_messages(&frames(&mut listeds)).is_empty());
}

/// The write holds the counter first: the change waits at the counter, and
/// the write's audience, read before the change, holds the member it then
/// takes off, whose push is of a message written before.
async fn scenario_a_change_after_the_write_waits_for_it(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, listed) = veiled(world, "write_first", "chat").await;
    let account = account_of(pool, owner).await;

    held_tx!(pool, write);
    let created = cord_server::cord_chat_queries::query_cord_chat_message_create(
        &write,
        &cord_server::cord_chat_queries::CordChatMessageDraft {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: owner,
                account_id: account,
            },
            body: "before",
            nonce: "before",
            attachments: &[],
        },
    )
    .await
    .expect("the write");
    let created = created.written().expect("an owner's message is written");
    assert_reaches(&created.written.expect("a new message"), &[owner, listed]);
    let changing = world.spawn_call(
        owner,
        "cord_space_member_remove",
        json!({ "cord_id": cord, "space_id": space, "actor_ids": [listed] }),
    );
    let changed = assert_rpc_ok(
        commit_once_waited_on(pool, write, changing, "the change waits at the counter").await,
    );
    assert_eq!(changed, json!({ "restricted": true, "actor_ids": [] }));
}

/// An open chat space of `owner`'s cord, whose `member` is off its list.
async fn unveiled(world: &World, prefix: &str) -> (Uuid, Uuid, Uuid, Uuid) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let member = seed_actor(pool, &format!("{prefix}_member")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let space = world.chat(owner, cord, "an open table").await;
    (cord, space, owner, member)
}

/// Restricting the space (its steps through the queries, held open) holds
/// the counter first: the write waits there, then reads the audience the
/// change left, so its push reaches the owner and not the unlisted member.
async fn scenario_a_write_after_a_restriction_reads_it(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, member) = unveiled(world, "restrict_first").await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut members) = world.subscribed(member, cord).await;
    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        space,
        owner,
        &[],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Chat, space)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_data_set(
        &change,
        &locked,
        None,
        Some(true),
        CordKindMounts::ALL,
    )
    .await
    .expect("restricted");
    let writing = world.spawn_call(
        owner,
        "cord_chat_message_create",
        json!({ "cord_id": cord, "space_id": space, "body": "after", "nonce": "after" }),
    );
    let written = assert_rpc_ok(
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await,
    );
    assert_eq!(
        heard_messages(&frames(&mut owners)),
        [written["message"]["id"].clone()]
    );
    assert!(heard_messages(&frames(&mut members)).is_empty());
}

/// The write holds the counter first: restricting the space, through the
/// verb, waits there, and the write's audience, read before it, is everyone
/// in the cord, the member it then closes the space to among them.
async fn scenario_a_restriction_after_the_write_waits_for_it(world: &World) {
    let pool = &world.pool;
    let (cord, space, owner, member) = unveiled(world, "restrict_after").await;
    let (_, mut members) = world.subscribed(member, cord).await;
    let writer = CordSpaceWriter {
        cord_id: cord,
        space_id: space,
        actor_id: owner,
        account_id: account_of(pool, owner).await,
    };
    held_tx!(pool, write);
    let created = cord_server::cord_chat_queries::query_cord_chat_message_create(
        &write,
        &cord_server::cord_chat_queries::CordChatMessageDraft {
            writer,
            body: "before",
            nonce: "before",
            attachments: &[],
        },
    )
    .await
    .expect("the write");
    let created = created.written().expect("an owner's message is written");
    assert_eq!(created.written, Some(CordPushAudience::Everyone));
    let changing = world.spawn_call(
        owner,
        "cord_space_update",
        json!({ "cord_id": cord, "space_id": space, "restricted": true }),
    );
    let changed = assert_rpc_ok(
        commit_once_waited_on(
            pool,
            write,
            changing,
            "the restriction waits at the counter",
        )
        .await,
    );
    assert_eq!(changed["space"]["restricted"], json!(true));
    // what's written once it's restricted reaches its managers alone
    world
        .ok(
            owner,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": space, "body": "later", "nonce": "later" }),
        )
        .await;
    assert!(heard_messages(&frames(&mut members)).is_empty());
}

/// A restricted forum space and its one thread's opening post, for a write
/// that's a thread or a `reply`.
async fn veiled_board(world: &World, reply: bool, when: &str) -> (Uuid, Uuid, Uuid, Uuid, Value) {
    let write = if reply { "reply" } else { "thread" };
    let (cord, board, owner, listed) =
        veiled(world, &format!("forum_{write}_{when}"), "forum").await;
    let opening = world.thread(owner, cord, board, "inside").await["post"].clone();
    (cord, board, owner, listed, opening)
}

/// `words` with what `method` names in the forum space `board`: the thread or
/// the post that `opening` opens, or the space alone.
fn forum_write_params(
    cord: Uuid,
    board: Uuid,
    opening: &Value,
    method: &str,
    words: Value,
) -> Value {
    let mut params =
        crate::common::with_params(json!({ "cord_id": cord, "space_id": board }), words);
    match method {
        "cord_forum_post_create" => params["parent_id"] = opening["id"].clone(),
        "cord_forum_post_update" | "cord_forum_post_delete" => {
            params["post_id"] = opening["id"].clone();
        }
        "cord_forum_thread_update" => params["thread_id"] = opening["thread_id"].clone(),
        _ => {}
    }
    params
}

/// Someone taken off the space's list while their write waits at the counter
/// is refused there as for a space they can't see, and nothing is written.
async fn scenario_a_forum_write_by_someone_taken_off_meanwhile_is_refused(
    world: &World,
    method: &'static str,
    words: Value,
) {
    let pool = &world.pool;
    let (cord, board, owner, listed) = veiled(world, &format!("taken_off_{method}"), "forum").await;
    let started = world.thread(listed, cord, board, "inside").await;
    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        board,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Forum, board)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let writing = world.spawn_call(
        listed,
        method,
        forum_write_params(cord, board, &started["post"], method, words),
    );
    let refused =
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await;
    assert_eq!(
        rpc_refusal(&refused),
        (StatusCode::NOT_FOUND, Some("cord_space_not_found"))
    );
    assert_eq!(
        world
            .listed_thread(owner, cord, board, &started["thread"]["id"])
            .await,
        started["thread"],
        "{method}"
    );
}

/// The change holds the forum's counter first, held open: the write waits
/// there, then reads the audience the change left, so its push
/// reaches the owner and not the member taken off the list.
async fn scenario_a_forum_write_after_the_change_reads_it(
    world: &World,
    method: &'static str,
    words: Value,
) {
    let pool = &world.pool;
    let (cord, board, owner, listed) = veiled(world, &format!("after_{method}"), "forum").await;
    let opening = world.thread(owner, cord, board, "inside").await["post"].clone();
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (_, mut listeds) = world.subscribed(listed, cord).await;
    held_tx!(pool, change);
    let locked = cord_server::cord_space_queries::query_cord_space_lock_for_visibility(
        &change,
        cord,
        board,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Forum, board)
        .await
        .expect("the audience lock");
    cord_server::cord_space_queries::query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let writing = world.spawn_call(
        owner,
        method,
        forum_write_params(cord, board, &opening, method, words),
    );
    let written = assert_rpc_ok(
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await,
    );
    assert_eq!(
        heard_posts(&frames(&mut owners)),
        [written["post"]["id"].clone()],
        "{method}"
    );
    let unheard = frames(&mut listeds);
    assert!(forum_events(&unheard).is_empty(), "{unheard:?}");
}

/// The write holds the counter first: the change waits there, and the
/// write's audience, read before it, still holds the member it takes off.
async fn scenario_a_forum_write_before_the_change_reads_before_it(world: &World, reply: bool) {
    use cord_server::cord_forum_queries::{
        CordForumReplyDraft, CordForumThreadDraft, query_cord_forum_reply_create,
        query_cord_forum_thread_create,
    };
    let pool = &world.pool;
    let (cord, board, owner, listed, opening) = veiled_board(world, reply, "before").await;
    let author = CordSpaceWriter {
        cord_id: cord,
        space_id: board,
        actor_id: owner,
        account_id: account_of(pool, owner).await,
    };
    held_tx!(pool, write);
    let audience = if reply {
        query_cord_forum_reply_create(
            &write,
            &CordForumReplyDraft {
                writer: author,
                parent_id: serde_json::from_value(opening["id"].clone()).expect("a post id"),
                body: "before",
                nonce: "before",
            },
        )
        .await
        .expect("the reply")
        .written()
        .expect("an owner's reply is written")
        .written
        .expect("a new reply")
        .audience
    } else {
        query_cord_forum_thread_create(
            &write,
            &CordForumThreadDraft {
                writer: author,
                title: "before",
                body: "before",
                nonce: "before",
            },
        )
        .await
        .expect("the thread")
        .written()
        .expect("an owner's thread is written")
        .written
        .expect("a new thread")
    };
    assert_reaches(&audience, &[owner, listed]);
    let changing = world.spawn_call(
        owner,
        "cord_space_member_remove",
        json!({ "cord_id": cord, "space_id": board, "actor_ids": [listed] }),
    );
    assert_rpc_ok(
        commit_once_waited_on(pool, write, changing, "the change waits at the counter").await,
    );
}

/// A thread create holds the counter first, its audience read while a
/// steward off the list still manages the cord: the steward's demotion waits
/// there, so every post they no longer see is written after it.
async fn scenario_a_demotion_waits_for_a_forum_write(world: &World) {
    use cord_server::cord_forum_queries::{CordForumThreadDraft, query_cord_forum_thread_create};
    let pool = &world.pool;
    let (cord, board, owner, listed) = veiled(world, "forum_demotion", "forum").await;
    let steward = seed_actor(pool, "forum_demotion_steward").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    let (_, mut stewards) = world.subscribed(steward, cord).await;
    let author = CordSpaceWriter {
        cord_id: cord,
        space_id: board,
        actor_id: owner,
        account_id: account_of(pool, owner).await,
    };
    held_tx!(pool, write);
    let written = query_cord_forum_thread_create(
        &write,
        &CordForumThreadDraft {
            writer: author,
            title: "before",
            body: "before",
            nonce: "before",
        },
    )
    .await
    .expect("the thread")
    .written()
    .expect("an owner's thread is written");
    assert_reaches(
        &written.written.expect("a new thread"),
        &[owner, steward, listed],
    );
    let demoting = world.spawn_call(
        owner,
        "cord_member_role_set",
        json!({ "cord_id": cord, "actor_id": steward, "role": "cord_member" }),
    );
    assert_rpc_ok(
        commit_once_waited_on(pool, write, demoting, "the demotion waits at the counter").await,
    );
    world.thread(owner, cord, board, "after").await;
    let unheard = frames(&mut stewards);
    assert!(forum_events(&unheard).is_empty(), "{unheard:?}");
}
