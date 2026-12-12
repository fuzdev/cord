//! Database tests for the online roster: the setting
//! (`cord_server::cord_presence_queries`, its verbs in
//! `cord_server::cord_presence_actions`) and the holds in a cord's presence
//! set (`cord_server::cord_sets` §The roster).
//!
//! What only the database can show: nobody is shown until they turn it on;
//! `cord_presence_get` and `cord_presence_set` read and write the flag and
//! the overrides, a cord outside the caller's masked as missing and the set
//! then writing nothing, a token refused the set; `presence_hold` holds a
//! cord only where its actor is a live member shown there (an override off
//! under the flag on, an override on under the flag off), a cord it isn't in,
//! or one named in any but its canonical form, simply absent, and two tabs of
//! one member are one person present; `presence_watch` answers each cord's
//! snapshot, a hold's own connection watching later included; hiding
//! withdraws the actor's holds on every connection, each told
//! `presence_hold_lost` (`withdrawn`), the set one `presence_left`, while its
//! watches stay and still hear what the cord publishes; showing tells the
//! actor's own subscriptions `cord_presence_changed` and no one else's, and a
//! set that turns nothing pushes nothing; a removal ends the holds; a hold in
//! flight when a hide commits is refused; a purge takes the rows;
//! `presence_release` ends only this connection's hold; and a repeat hold on a
//! holding connection answers it held and tells the set nothing. On
//! PostgreSQL alone, a hold's read racing a hide and an accept into another
//! cord waits at the actor's `cord_presence` row and reads the hide; and one
//! racing a set that turns the flag on and an override off reads the new flag
//! beside the old overrides and holds the actor, in a cord the set leaves
//! hidden and so withdraws in, the hold gone once its effects run.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, each socket a connection of a real connection registry
//! whose frames the test reads, as `/api/ws` would hold it. The dispatcher
//! drains a request's post-commit effects before it answers, so what an
//! eviction or a publish queued is on the connection when the call returns.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use axum::http::StatusCode;
use common::{Remover, account_of, add_member, create_cord, full_chain_db, seed_actor};
use cord_server::cord_authz::CordRole;
use cord_server::cord_sets::{CordSets, cord_presence_set_id, cord_scope};
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::router::cord_server_action_specs;
use fuz_actions::ActionOutput;
use fuz_actions::perform_action::{PerformActionInput, PerformActionOptions, perform_action};
use fuz_auth::CredentialType;
use fuz_db::Pool;
use fuz_http::JsonrpcError;
use fuz_realtime::{
    ConnectionId, ConnectionIdentity, ConnectionReceiver, ConnectionRegistry, PendingPresenceHold,
    PresenceHeld, PresenceHoldAdmit, PresenceSnapshot, SignalToken, connection_channel,
};
use fuz_testing::{assert_rpc_ok, dispatch_options, resolve_test_credential, rpc_refusal};
use serde_json::{Value, json};
use uuid::Uuid;

/// The dispatcher over `cordd`'s specs, every kind mounted, and the
/// connection registry the sockets sit on.
struct World {
    pool: Pool,
    connections: Arc<ConnectionRegistry>,
    sets: CordSets,
    options: Arc<PerformActionOptions>,
}

impl World {
    fn new(pool: Pool) -> Self {
        let connections = Arc::new(ConnectionRegistry::new());
        let (kinds, sets) = common::kinds_over(CordKindMounts::ALL, Arc::clone(&connections));
        let options = dispatch_options(
            &pool,
            cord_server_action_specs(
                Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
                Arc::new(fuz_auth::NoopConnectionCloser),
                None,
                &kinds,
                &sets,
            )
            .expect("the specs build"),
        );
        Self {
            pool,
            connections,
            sets,
            options: Arc::new(options),
        }
    }

    /// A fresh connection, and the channel its frames land on.
    fn connect(&self) -> (ConnectionId, ConnectionReceiver) {
        let (sender, receiver) = connection_channel(1 << 20);
        let connection = self.connections.add_connection(
            sender,
            ConnectionIdentity::default(),
            SignalToken::new(),
        );
        (connection.id, receiver)
    }

    /// Dispatch `method` as `actor` (named as the acting actor) over
    /// `credential_type`, on `connection` as a socket's request is, or none,
    /// as HTTP's is.
    async fn perform(
        &self,
        actor: Uuid,
        credential_type: CredentialType,
        connection: Option<ConnectionId>,
        method: &'static str,
        mut params: Value,
    ) -> Result<ActionOutput, JsonrpcError> {
        params["acting"] = json!(actor);
        let account = account_of(&self.pool, actor).await;
        let auth = resolve_test_credential(&self.pool, account, credential_type).await;
        let request_id = json!(1);
        let signal = SignalToken::new();
        let span = tracing::Span::none();
        let notify: &(dyn Fn(&str, &Value) + Send + Sync) = &fuz_realtime::http_no_op_notify;
        perform_action(
            PerformActionInput {
                method,
                params,
                request_id: &request_id,
                auth: Some(&auth),
                client_ip: None,
                connection_id: connection,
                notify,
                signal: &signal,
                log: &span,
            },
            &self.options,
        )
        .await
    }

    /// Dispatch `method` as `actor` over a session, expecting it to succeed.
    async fn call(&self, actor: Uuid, method: &'static str, params: Value) -> Value {
        assert_rpc_ok(
            self.perform(actor, CredentialType::Session, None, method, params)
                .await,
        )
    }

    /// `method` (a presence verb) on `connection` as `actor`, naming
    /// `cord_ids`' sets, answering the whole result.
    async fn on(
        &self,
        actor: Uuid,
        connection: ConnectionId,
        method: &'static str,
        cord_ids: &[Uuid],
    ) -> Value {
        assert_rpc_ok(
            self.perform(
                actor,
                CredentialType::Session,
                Some(connection),
                method,
                json!({ "set_ids": cord_ids }),
            )
            .await,
        )
    }

    /// Hold `cord_ids`' sets from `connection` as `actor`
    /// (`presence_hold`), answering the cords held.
    async fn hold(&self, actor: Uuid, connection: ConnectionId, cord_ids: &[Uuid]) -> Vec<Uuid> {
        ids(&self.on(actor, connection, "presence_hold", cord_ids).await)
    }

    /// A connection of `actor`'s subscribed to `cord` (`presence_watch`).
    async fn subscribed(&self, actor: Uuid, cord: Uuid) -> (ConnectionId, ConnectionReceiver) {
        let (connection, receiver) = self.connect();
        let answered = self.on(actor, connection, "presence_watch", &[cord]).await;
        assert_eq!(answered["snapshots"][0]["set_id"], json!(cord));
        (connection, receiver)
    }

    /// Set `actor`'s presence to `params`, answering the setting.
    async fn set(&self, actor: Uuid, params: Value) -> Value {
        self.call(actor, "cord_presence_set", params).await
    }
}

/// The cords a presence verb answered, by their sets.
fn ids(answered: &Value) -> Vec<Uuid> {
    serde_json::from_value(answered["set_ids"].clone()).expect("cords' set ids")
}

/// Every frame queued on `receiver` so far, parsed.
fn frames(receiver: &mut ConnectionReceiver) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = receiver.try_recv() {
        frames.push(serde_json::from_str(frame.as_str()).expect("a JSON frame"));
    }
    frames
}

/// The params of each frame with `method`.
fn of<'f>(frames: &'f [Value], method: &str) -> Vec<&'f Value> {
    frames
        .iter()
        .filter(|frame| frame["method"] == method)
        .map(|frame| &frame["params"])
        .collect()
}

/// The actors present on `cord`'s roster now, sorted, one entry per person.
fn present(world: &World, cord: Uuid) -> Vec<Uuid> {
    let mut actors: Vec<Uuid> = snapshot(world, cord).map_or_default(|snapshot| {
        snapshot
            .members
            .iter()
            .map(|member| member.actor_id)
            .collect()
    });
    actors.sort_unstable();
    actors
}

/// `cord`'s set as it stands, if anyone holds or watches it.
fn snapshot(world: &World, cord: Uuid) -> Option<PresenceSnapshot> {
    world.sets.registry.snapshot(&cord_presence_set_id(cord))
}

/// A hold of `cord` by `actor` on `connection`, reserved as `presence_hold`
/// reserves it, before its read.
fn reserve_hold(
    world: &World,
    connection: ConnectionId,
    actor: Uuid,
    cord: Uuid,
) -> PendingPresenceHold {
    world
        .sets
        .registry
        .reserve_holds(connection, actor, vec![cord_presence_set_id(cord)])
        .expect("reserved")
        .pop()
        .expect("one hold")
}

/// Admit `pending` under `cord`'s scope, as `presence_hold` admits a hold
/// its read allowed.
fn admit_hold(world: &World, pending: PendingPresenceHold, cord: Uuid) -> Option<PresenceHeld> {
    world
        .sets
        .registry
        .admit_holds(vec![(
            pending,
            PresenceHoldAdmit {
                scope: Some(cord_scope(cord)),
                max_present: None,
            },
        )])
        .expect("admitted or absent")
        .pop()
        .expect("one answer")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_roster_shows_whom_its_members_choose() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "roster_owner").await;
    let member = seed_actor(pool, "roster_member").await;
    let cord = create_cord(pool, "the porch", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_nobody_is_shown_by_default(&world, cord, member).await;
    scenario_set_and_get(&world, cord, owner, member).await;
    scenario_a_hold_holds_only_where_shown(&world, owner).await;
    scenario_a_watch_answers_the_roster(&world, cord, owner, member).await;
    scenario_hiding_withdraws_every_hold_and_keeps_the_stream(&world, cord, owner, member).await;
    scenario_showing_tells_the_actors_own_tabs(&world, cord, owner, member).await;
    scenario_a_removal_ends_the_holds(&world, cord, owner).await;
    scenario_a_hold_in_flight_is_refused_by_a_hide(&world, cord, owner).await;
    scenario_a_release_ends_only_this_connections_hold(&world, cord, owner).await;
    scenario_a_repeat_hold_changes_nothing(&world, cord, owner, member).await;
    scenario_a_purge_takes_the_rows(&world, cord).await;
}

/// No row is hidden: the get answers the flag off and no overrides, and a
/// hold holds nothing.
async fn scenario_nobody_is_shown_by_default(world: &World, cord: Uuid, member: Uuid) {
    assert_eq!(
        world.call(member, "cord_presence_get", json!({})).await,
        json!({ "visible": false, "cords": [] })
    );
    let (connection, _receiver) = world.connect();
    assert!(world.hold(member, connection, &[cord]).await.is_empty());
    assert!(present(world, cord).is_empty());
}

/// The flag and the overrides, set and cleared; a cord the caller isn't in
/// masked as missing, writing nothing; a token refused the set, not the get.
async fn scenario_set_and_get(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    assert_eq!(
        world.set(member, json!({ "visible": true })).await,
        json!({ "visible": true, "cords": [] })
    );
    assert_eq!(
        world
            .set(
                member,
                json!({ "cords": [{ "cord_id": cord, "visible": false }] })
            )
            .await,
        json!({ "visible": true, "cords": [{ "cord_id": cord, "visible": false }] })
    );
    assert_eq!(
        world.call(member, "cord_presence_get", json!({})).await,
        json!({ "visible": true, "cords": [{ "cord_id": cord, "visible": false }] })
    );
    assert_eq!(
        world
            .set(
                member,
                json!({ "visible": false, "cords": [{ "cord_id": cord, "visible": null }] })
            )
            .await,
        json!({ "visible": false, "cords": [] })
    );

    // a cord the caller isn't in, or none at all: the mask, all or nothing
    let stranger = seed_actor(&world.pool, "roster_stranger").await;
    let theirs = create_cord(&world.pool, "their porch", stranger).await.id;
    for outside in [theirs, Uuid::new_v4()] {
        let refused = world
            .perform(
                member,
                CredentialType::Session,
                None,
                "cord_presence_set",
                json!({
                    "visible": true,
                    "cords": [
                        { "cord_id": cord, "visible": true },
                        { "cord_id": outside, "visible": true },
                    ],
                }),
            )
            .await;
        assert_eq!(
            rpc_refusal(&refused),
            (StatusCode::NOT_FOUND, Some("cord_not_found"))
        );
    }
    assert_eq!(
        world.call(member, "cord_presence_get", json!({})).await,
        json!({ "visible": false, "cords": [] }),
        "a refused set writes nothing"
    );

    // the set shows its caller in their name: a session only
    let token = world
        .perform(
            owner,
            CredentialType::ApiToken,
            None,
            "cord_presence_set",
            json!({ "visible": true }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&token),
        (StatusCode::FORBIDDEN, Some("credential_type_required"))
    );
    assert_rpc_ok(
        world
            .perform(
                owner,
                CredentialType::ApiToken,
                None,
                "cord_presence_get",
                json!({}),
            )
            .await,
    );
    // the roster verbs ride the socket alone
    let over_http = world
        .perform(
            owner,
            CredentialType::Session,
            None,
            "presence_hold",
            json!({ "set_ids": [cord] }),
        )
        .await;
    assert_eq!(rpc_refusal(&over_http), (StatusCode::NOT_FOUND, None));
    let token_hold = world
        .perform(
            owner,
            CredentialType::ApiToken,
            Some(world.connect().0),
            "presence_hold",
            json!({ "set_ids": [cord] }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&token_hold),
        (StatusCode::FORBIDDEN, Some("credential_type_required"))
    );
}

/// The override wins either way, and a cord the caller isn't in, that
/// doesn't exist, or named in any but its canonical form, is simply absent;
/// two tabs of one member are one person present.
async fn scenario_a_hold_holds_only_where_shown(world: &World, owner: Uuid) {
    let pool = &world.pool;
    let shown_off = create_cord(pool, "off here", owner).await.id;
    let follows = create_cord(pool, "follows", owner).await.id;
    let shown_on = create_cord(pool, "on here", owner).await.id;
    let stranger = seed_actor(pool, "roster_stranger_2").await;
    let theirs = create_cord(pool, "theirs", stranger).await.id;
    world.set(stranger, json!({ "visible": true })).await;
    let all = [shown_off, follows, shown_on, theirs, Uuid::new_v4()];

    // the flag on, an override off
    world
        .set(
            owner,
            json!({ "visible": true, "cords": [{ "cord_id": shown_off, "visible": false }] }),
        )
        .await;
    let (connection, _receiver) = world.connect();
    let mut joined = world.hold(owner, connection, &all).await;
    joined.sort_unstable();
    let mut want = vec![follows, shown_on];
    want.sort_unstable();
    assert_eq!(joined, want);
    assert!(present(world, shown_off).is_empty());
    assert!(present(world, theirs).is_empty());
    // a cord the caller is shown in, named in another form, names no set
    let (other_form, _other_rx) = world.connect();
    let held = world
        .perform(
            owner,
            CredentialType::Session,
            Some(other_form),
            "presence_hold",
            json!({ "set_ids": [follows.to_string().to_uppercase(), follows.simple().to_string()] }),
        )
        .await;
    assert_eq!(assert_rpc_ok(held), json!({ "set_ids": [] }));

    // the flag off, an override on
    world
        .set(
            owner,
            json!({
                "visible": false,
                "cords": [
                    { "cord_id": shown_off, "visible": null },
                    { "cord_id": shown_on, "visible": true },
                ],
            }),
        )
        .await;
    let (connection, _receiver) = world.connect();
    assert_eq!(world.hold(owner, connection, &all).await, [shown_on]);
    // the first connection's hold of `follows` went with the flag
    assert!(present(world, follows).is_empty());
    assert_eq!(present(world, shown_on), [owner], "two tabs, one person");
}

/// A watch answers the cord's roster: everyone present, its own connection's
/// actor included when it holds the set already.
async fn scenario_a_watch_answers_the_roster(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    world.set(member, json!({ "visible": true })).await;
    let (holder, _holder_rx) = world.connect();
    assert_eq!(world.hold(member, holder, &[cord]).await, [cord]);

    let (connection, _receiver) = world.connect();
    let answered = world.on(owner, connection, "presence_watch", &[cord]).await;
    let snapshots = answered["snapshots"].as_array().expect("snapshots");
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0]["set_id"], json!(cord));
    assert!(snapshots[0]["seq"].as_u64().is_some());
    assert_eq!(
        snapshots[0]["members"],
        json!([{ "actor_id": member }]),
        "the actor alone: no tab, no state"
    );

    // the hold's own connection watching later sees itself
    let own = world.on(member, holder, "presence_watch", &[cord]).await;
    assert_eq!(own["snapshots"][0]["members"][0]["actor_id"], json!(member));
    world.set(member, json!({ "visible": false })).await;
    assert!(present(world, cord).is_empty());
}

/// Hiding withdraws the actor's holds on every connection, each told
/// `withdrawn`; its watches stay and still hear what's published, and the
/// others watching see the person leave once.
async fn scenario_hiding_withdraws_every_hold_and_keeps_the_stream(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    world.set(member, json!({ "visible": true })).await;
    let (first, mut first_rx) = world.subscribed(member, cord).await;
    let (second, mut second_rx) = world.subscribed(member, cord).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    assert_eq!(world.hold(member, first, &[cord]).await, [cord]);
    assert_eq!(world.hold(member, second, &[cord]).await, [cord]);
    assert_eq!(
        of(&frames(&mut owners), "presence_joined").len(),
        1,
        "the second tab tells no one"
    );
    frames(&mut first_rx);
    frames(&mut second_rx);

    world
        .set(
            member,
            json!({ "cords": [{ "cord_id": cord, "visible": false }] }),
        )
        .await;
    assert!(present(world, cord).is_empty());
    for receiver in [&mut first_rx, &mut second_rx] {
        let heard = frames(receiver);
        let lost = of(&heard, "presence_hold_lost");
        assert_eq!(lost.len(), 1, "{heard:?}");
        assert_eq!(
            lost[0],
            &json!({ "set_id": cord, "actor_id": member, "reason": "withdrawn" })
        );
        assert!(
            of(&heard, "presence_watch_ended").is_empty(),
            "the watch stays"
        );
    }
    let left = frames(&mut owners);
    let left = of(&left, "presence_left");
    assert_eq!(left.len(), 1, "one person left");
    assert_eq!(left[0]["actor_id"], json!(member));
    assert!(left[0].get("reason").is_none(), "no one learns why");

    // the stream stays: what the cord publishes still reaches both tabs
    let sent = world
        .sets
        .registry
        .publish(&cord_presence_set_id(cord), "cord_test_event", &json!({}))
        .await
        .expect("published");
    assert_eq!(sent, 3);
    for receiver in [&mut first_rx, &mut second_rx] {
        assert_eq!(of(&frames(receiver), "cord_test_event").len(), 1);
    }
    // and a hold reads them hidden
    assert!(world.hold(member, first, &[cord]).await.is_empty());
}

/// Showing tells the actor's own subscriptions, and no one else's; a set
/// that turns nothing pushes nothing.
async fn scenario_showing_tells_the_actors_own_tabs(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let (_, mut first_rx) = world.subscribed(member, cord).await;
    let (_, mut second_rx) = world.subscribed(member, cord).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;

    // the override off stands: turning the flag on shows nothing here
    world.set(member, json!({ "visible": false })).await;
    world.set(member, json!({ "visible": true })).await;
    assert!(frames(&mut first_rx).is_empty());

    world
        .set(
            member,
            json!({ "cords": [{ "cord_id": cord, "visible": null }] }),
        )
        .await;
    for receiver in [&mut first_rx, &mut second_rx] {
        let heard = frames(receiver);
        assert_eq!(
            of(&heard, "cord_presence_changed"),
            [&json!({ "cord_id": cord })],
            "{heard:?}"
        );
    }
    assert!(frames(&mut owners).is_empty(), "nobody else hears it");

    // already shown: an override on turns nothing, and pushes nothing
    world
        .set(
            member,
            json!({ "cords": [{ "cord_id": cord, "visible": true }] }),
        )
        .await;
    assert!(frames(&mut first_rx).is_empty());
    world
        .set(
            member,
            json!({ "visible": false, "cords": [{ "cord_id": cord, "visible": null }] }),
        )
        .await;
}

/// A removal ends the removed member's holds with their watch.
async fn scenario_a_removal_ends_the_holds(world: &World, cord: Uuid, owner: Uuid) {
    let removed = seed_actor(&world.pool, "roster_removed").await;
    add_member(&world.pool, cord, removed, CordRole::Member).await;
    world.set(removed, json!({ "visible": true })).await;
    let (connection, mut receiver) = world.subscribed(removed, cord).await;
    assert_eq!(world.hold(removed, connection, &[cord]).await, [cord]);
    frames(&mut receiver);

    world
        .call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": removed }),
        )
        .await;
    assert!(present(world, cord).is_empty());
    let heard = frames(&mut receiver);
    assert_eq!(of(&heard, "presence_hold_lost")[0]["reason"], "removed");
    assert_eq!(of(&heard, "presence_watch_ended").len(), 1);
    // the override row stays, read by nothing: the get lists member cords only
    assert_eq!(
        world.call(removed, "cord_presence_get", json!({})).await,
        json!({ "visible": true, "cords": [] })
    );
}

/// A hold reserved before a hide commits and admitted after it is refused:
/// the hide's withdrawal reaches the hold in flight.
async fn scenario_a_hold_in_flight_is_refused_by_a_hide(world: &World, cord: Uuid, owner: Uuid) {
    world.set(owner, json!({ "visible": true })).await;
    let (connection, _receiver) = world.connect();
    // the hold's first phase, as `presence_hold` runs it, and its read
    let pending = reserve_hold(world, connection, owner, cord);
    let client = world.pool.get().await.expect("pool.get");
    let shown =
        cord_server::cord_presence_queries::query_cord_roster_cord_ids(&client, &[cord], owner)
            .await
            .expect("read");
    assert_eq!(shown, [cord], "the read came before the hide");
    drop(client);

    world.set(owner, json!({ "visible": false })).await;
    assert_eq!(admit_hold(world, pending, cord), None, "refused in flight");
    assert!(present(world, cord).is_empty());
}

/// A release ends this connection's hold and no other's, answering the
/// cords it held; the person stays present through the other tab.
async fn scenario_a_release_ends_only_this_connections_hold(
    world: &World,
    cord: Uuid,
    owner: Uuid,
) {
    world.set(owner, json!({ "visible": true })).await;
    let (first, _first_rx) = world.connect();
    let (second, _second_rx) = world.connect();
    assert_eq!(world.hold(owner, first, &[cord]).await, [cord]);
    assert_eq!(world.hold(owner, second, &[cord]).await, [cord]);
    let other = Uuid::new_v4();
    assert_eq!(
        ids(&world
            .on(owner, first, "presence_release", &[cord, other])
            .await),
        [cord]
    );
    let set_id = cord_presence_set_id(cord);
    assert!(!world.sets.registry.holds(first, owner, &set_id));
    assert!(world.sets.registry.holds(second, owner, &set_id));
    assert_eq!(present(world, cord), [owner]);
    assert!(
        ids(&world.on(owner, first, "presence_release", &[cord]).await).is_empty(),
        "nothing left to end"
    );
    world.set(owner, json!({ "visible": false })).await;
    assert!(present(world, cord).is_empty());
}

/// A hold of a cord the connection already holds answers it held and tells
/// the set nothing; once the hold is gone, a hold holds again.
async fn scenario_a_repeat_hold_changes_nothing(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    world
        .set(
            member,
            json!({ "visible": true, "cords": [{ "cord_id": cord, "visible": null }] }),
        )
        .await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    let (connection, _rx) = world.connect();
    assert_eq!(world.hold(member, connection, &[cord]).await, [cord]);
    assert_eq!(of(&frames(&mut owners), "presence_joined").len(), 1);
    let before = snapshot(world, cord).expect("the set");
    for _ in 0..3 {
        assert_eq!(world.hold(member, connection, &[cord]).await, [cord]);
    }
    assert!(
        frames(&mut owners).is_empty(),
        "a repeat tells the set nothing"
    );
    let after = snapshot(world, cord).expect("the set");
    assert_eq!(after.members, before.members);
    assert_eq!(after.seq, before.seq);

    // released, the hold is gone, and a hold holds anew
    world
        .on(member, connection, "presence_release", &[cord])
        .await;
    assert_eq!(world.hold(member, connection, &[cord]).await, [cord]);
    let heard = frames(&mut owners);
    assert_eq!(of(&heard, "presence_left").len(), 1);
    assert_eq!(of(&heard, "presence_joined").len(), 1);
    world.set(member, json!({ "visible": false })).await;
}

/// A purge of the actor takes its flag and its overrides.
async fn scenario_a_purge_takes_the_rows(world: &World, cord: Uuid) {
    let purged = seed_actor(&world.pool, "roster_purged").await;
    add_member(&world.pool, cord, purged, CordRole::Member).await;
    world
        .set(
            purged,
            json!({ "visible": true, "cords": [{ "cord_id": cord, "visible": false }] }),
        )
        .await;
    let count = |table: &'static str| {
        let pool = world.pool.clone();
        async move {
            let client = pool.get().await.expect("pool.get");
            let row = client
                .query_one(
                    &format!("SELECT count(*) FROM {table} WHERE actor_id = $1"),
                    &[&purged],
                )
                .await
                .expect("count");
            row.get::<_, i64>(0)
        }
    };
    assert_eq!(count("cord_presence").await, 1);
    assert_eq!(count("cord_presence_cord").await, 1);
    let account = account_of(&world.pool, purged).await;
    Remover::seed(&world.pool)
        .await
        .purge(&world.pool, account)
        .await
        .expect("purged");
    assert_eq!(count("cord_presence").await, 0);
    assert_eq!(count("cord_presence_cord").await, 0);
}

/// A hide racing an accept: a set turning the flag off reads the actor's
/// cords before an accept into another cord commits, and a hold's read of
/// that cord lands while the set is still open. The hold's read waits at the
/// actor's `cord_presence` row until the set commits, then reads the flag
/// off, so it holds nothing there; the set's withdrawal never had to reach
/// it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: a lock wait observed through `pg_stat_activity`, and pglet holds the accept behind the open set"]
async fn a_hold_racing_a_hide_and_an_accept_reads_the_hide() {
    use cord_server::cord_presence_queries::{
        CordPresenceChange, query_cord_presence_set, query_cord_roster_cord_ids,
    };

    let db = common::postgres_full_chain_db().await;
    let pool = db.pool().clone();
    let owner = seed_actor(&pool, "race_owner").await;
    let member = seed_actor(&pool, "race_member").await;
    let first = create_cord(&pool, "first", owner).await.id;
    let second = create_cord(&pool, "second", owner).await.id;
    add_member(&pool, first, member, CordRole::Member).await;
    let account = account_of(&pool, member).await;
    {
        let client = pool.get().await.expect("pool.get");
        query_cord_presence_set(
            &client,
            member,
            account,
            &CordPresenceChange {
                visible: Some(true),
                cords: Vec::new(),
            },
        )
        .await
        .expect("shown");
    }

    let mut set_client = pool.get().await.expect("pool.get");
    let set_pid = fuz_testing::backend_pid(&set_client).await;
    let tx = set_client.transaction().await.expect("begin");
    let set = query_cord_presence_set(
        &tx,
        member,
        account,
        &CordPresenceChange {
            visible: Some(false),
            cords: Vec::new(),
        },
    )
    .await
    .expect("the set");
    assert_eq!(set.hidden, [first], "the set saw only the first cord");

    // the accept into the second cord commits while the set is open
    add_member(&pool, second, member, CordRole::Member).await;

    // a hold's read of the second cord, while the set is open
    let reading = tokio::spawn({
        let pool = pool.clone();
        async move {
            let reader = pool.get().await.expect("pool.get");
            query_cord_roster_cord_ids(&reader, &[second], member)
                .await
                .expect("the read")
        }
    });
    fuz_testing::until_blocked_by(&pool, set_pid, "the hold's read waits at the set's row").await;
    tx.commit().await.expect("commit");
    assert!(
        reading.await.expect("joined").is_empty(),
        "the hold reads the hide, and holds nothing in the second cord"
    );
}

/// A set that turns the flag on and an override off at once, racing a
/// hold's read: the read waits at the actor's `cord_presence` row, then
/// reads the new flag and the overrides as of its start (none), so it holds
/// the actor in the cord the set leaves hidden. The set withdraws in every
/// cord it leaves hidden, so that one is among them, and once its effects
/// run the hold is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: a lock wait observed through `pg_stat_activity`"]
async fn a_hold_racing_a_flag_on_override_off_set_is_withdrawn() {
    use cord_server::cord_presence_queries::{
        CordPresenceChange, query_cord_presence_set, query_cord_roster_cord_ids,
    };

    let db = common::postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = world.pool.clone();
    let owner = seed_actor(&pool, "leak_owner").await;
    let member = seed_actor(&pool, "leak_member").await;
    let cord = create_cord(&pool, "the cord", owner).await.id;
    add_member(&pool, cord, member, CordRole::Member).await;
    let account = account_of(&pool, member).await;
    // the flag off, as a set leaves it, and no override
    world.set(member, json!({ "visible": false })).await;

    let mut set_client = pool.get().await.expect("pool.get");
    let set_pid = fuz_testing::backend_pid(&set_client).await;
    let tx = set_client.transaction().await.expect("begin");
    let set = query_cord_presence_set(
        &tx,
        member,
        account,
        &CordPresenceChange {
            visible: Some(true),
            cords: vec![(cord, Some(false))],
        },
    )
    .await
    .expect("the set");
    assert_eq!(
        set.hidden,
        [cord],
        "the set withdraws in every cord it leaves hidden"
    );
    assert!(set.shown.is_empty());

    // a hold's read, while the set is open
    let reading = tokio::spawn({
        let pool = pool.clone();
        async move {
            let reader = pool.get().await.expect("pool.get");
            query_cord_roster_cord_ids(&reader, &[cord], member)
                .await
                .expect("the read")
        }
    });
    fuz_testing::until_blocked_by(&pool, set_pid, "the hold's read waits at the set's row").await;
    tx.commit().await.expect("commit");
    assert_eq!(
        reading.await.expect("joined"),
        [cord],
        "the read takes the new flag and the overrides as of its start"
    );

    // end to end: a hold admitted on that read goes once the set's effects run
    let (connection, _rx) = world.connect();
    let pending = reserve_hold(&world, connection, member, cord);
    assert!(admit_hold(&world, pending, cord).is_some(), "held");
    assert_eq!(present(&world, cord), [member]);
    let effects = fuz_actions::PostCommitEffects::new(Arc::default());
    world
        .sets
        .queue_roster_hidden(&effects, member, &set.hidden);
    effects.drain_all().await;
    assert!(
        present(&world, cord).is_empty(),
        "the hide's withdrawal ends it"
    );
}
