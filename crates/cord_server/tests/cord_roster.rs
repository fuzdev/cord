//! Database tests for the online roster: the setting
//! (`cord_server::cord_presence_queries`, its verbs in
//! `cord_server::cord_presence_actions`) and the roster seats in a cord's
//! room (`cord_server::cord_rooms` §The roster).
//!
//! What only the database can show: nobody is shown until they turn it on;
//! `cord_presence_get` and `cord_presence_set` read and write the flag and
//! the overrides, a cord outside the caller's masked as missing and the set
//! then writing nothing, a token refused the set; `cord_roster_join` seats a
//! connection only where its actor is a live member shown there (an
//! override off under the flag on, an override on under the flag off), a
//! cord it isn't in simply absent; `cord_subscribe` answers each cord's
//! roster, a seat's own connection subscribing later included; hiding ends
//! the actor's seats on every connection, each told `access_ended`, while
//! its subscriptions stay and still hear what the cord publishes; showing
//! tells the actor's own subscriptions `cord_presence_changed` and no one
//! else's, and a set that turns nothing pushes nothing; a removal ends the
//! seats; a join in flight when a hide commits is refused; a purge takes the
//! rows; `cord_roster_leave` ends only this connection's seat; and a repeat
//! join on a seated connection answers it seated and tells the room
//! nothing. On PostgreSQL alone, a join's read racing a hide and an accept
//! into another cord waits at the actor's `cord_presence` row and reads the
//! hide; and one racing a set that turns the flag on and an override off
//! reads the new flag beside the old overrides and seats the actor, in a
//! cord the set leaves hidden and so evicts in, the seat gone once its
//! effects run.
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
use cord_server::cord_rooms::{CordRooms, cord_room_id, cord_room_scope};
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::router::cord_server_action_specs;
use fuz_actions::ActionOutput;
use fuz_actions::perform_action::{PerformActionInput, PerformActionOptions, perform_action};
use fuz_auth::CredentialType;
use fuz_db::Pool;
use fuz_http::JsonrpcError;
use fuz_realtime::{
    ConnectionId, ConnectionIdentity, ConnectionReceiver, ConnectionRegistry, RoomError,
    RoomSeatAdmit, RoomSeatRequest, SignalToken, connection_channel,
};
use fuz_testing::{assert_rpc_ok, dispatch_options, resolve_test_credential, rpc_refusal};
use serde_json::{Value, json};
use uuid::Uuid;

/// The dispatcher over `cordd`'s specs, every kind mounted, and the
/// connection registry the sockets sit on.
struct World {
    pool: Pool,
    connections: Arc<ConnectionRegistry>,
    rooms: CordRooms,
    options: Arc<PerformActionOptions>,
}

impl World {
    fn new(pool: Pool) -> Self {
        let connections = Arc::new(ConnectionRegistry::new());
        let (kinds, rooms) = common::kinds_over(CordKindMounts::ALL, Arc::clone(&connections));
        let options = dispatch_options(
            &pool,
            cord_server_action_specs(
                Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
                Arc::new(fuz_auth::NoopConnectionCloser),
                None,
                &kinds,
                &rooms,
            )
            .expect("the specs build"),
        );
        Self {
            pool,
            connections,
            rooms,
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

    /// `method` (a cord-ids verb) on `connection` as `actor`, answering the
    /// whole result.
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
                json!({ "cord_ids": cord_ids }),
            )
            .await,
        )
    }

    /// Seat `connection` on `cord_ids`' rosters as `actor`, answering the
    /// cords seated.
    async fn join(&self, actor: Uuid, connection: ConnectionId, cord_ids: &[Uuid]) -> Vec<Uuid> {
        ids(&self
            .on(actor, connection, "cord_roster_join", cord_ids)
            .await)
    }

    /// A connection of `actor`'s subscribed to `cord`.
    async fn subscribed(&self, actor: Uuid, cord: Uuid) -> (ConnectionId, ConnectionReceiver) {
        let (connection, receiver) = self.connect();
        let answered = self.on(actor, connection, "cord_subscribe", &[cord]).await;
        assert_eq!(ids(&answered), [cord]);
        (connection, receiver)
    }

    /// Set `actor`'s presence to `params`, answering the setting.
    async fn set(&self, actor: Uuid, params: Value) -> Value {
        self.call(actor, "cord_presence_set", params).await
    }
}

/// The `cord_ids` a cord-ids verb answered.
fn ids(answered: &Value) -> Vec<Uuid> {
    serde_json::from_value(answered["cord_ids"].clone()).expect("cord ids")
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

/// The actors seated on `cord`'s roster now, sorted, one entry per seat.
fn seated(world: &World, cord: Uuid) -> Vec<Uuid> {
    let mut actors: Vec<Uuid> = world
        .rooms
        .registry
        .occupancy(&cord_room_id(cord))
        .map_or_default(|occupancy| {
            occupancy
                .members
                .iter()
                .map(|member| member.actor_id)
                .collect()
        });
    actors.sort_unstable();
    actors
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
    scenario_a_join_seats_only_where_shown(&world, owner).await;
    scenario_subscribe_answers_the_roster(&world, cord, owner, member).await;
    scenario_hiding_ends_every_seat_and_keeps_the_stream(&world, cord, owner, member).await;
    scenario_showing_tells_the_actors_own_tabs(&world, cord, owner, member).await;
    scenario_a_removal_ends_the_seats(&world, cord, owner).await;
    scenario_a_join_in_flight_is_refused_by_a_hide(&world, cord, owner).await;
    scenario_a_leave_ends_only_this_connections_seat(&world, cord, owner).await;
    scenario_a_repeat_join_changes_nothing(&world, cord, owner, member).await;
    scenario_a_purge_takes_the_rows(&world, cord).await;
}

/// No row is hidden: the get answers the flag off and no overrides, and a
/// join seats nothing.
async fn scenario_nobody_is_shown_by_default(world: &World, cord: Uuid, member: Uuid) {
    assert_eq!(
        world.call(member, "cord_presence_get", json!({})).await,
        json!({ "visible": false, "cords": [] })
    );
    let (connection, _receiver) = world.connect();
    assert!(world.join(member, connection, &[cord]).await.is_empty());
    assert!(seated(world, cord).is_empty());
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
            "cord_roster_join",
            json!({ "cord_ids": [cord] }),
        )
        .await;
    assert_eq!(rpc_refusal(&over_http), (StatusCode::NOT_FOUND, None));
    let token_join = world
        .perform(
            owner,
            CredentialType::ApiToken,
            Some(world.connect().0),
            "cord_roster_join",
            json!({ "cord_ids": [cord] }),
        )
        .await;
    assert_eq!(
        rpc_refusal(&token_join),
        (StatusCode::FORBIDDEN, Some("credential_type_required"))
    );
}

/// The override wins either way, and a cord the caller isn't in, or that
/// doesn't exist, is simply absent.
async fn scenario_a_join_seats_only_where_shown(world: &World, owner: Uuid) {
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
    let mut joined = world.join(owner, connection, &all).await;
    joined.sort_unstable();
    let mut want = vec![follows, shown_on];
    want.sort_unstable();
    assert_eq!(joined, want);
    assert!(seated(world, shown_off).is_empty());
    assert!(seated(world, theirs).is_empty());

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
    assert_eq!(world.join(owner, connection, &all).await, [shown_on]);
    // the first connection's seat in `follows` went with the flag
    assert!(seated(world, follows).is_empty());
    assert_eq!(
        seated(world, shown_on),
        [owner, owner],
        "two tabs, two seats"
    );
}

/// A subscribe answers the cord's roster: the seats of everyone shown, its
/// own connection's included when it sits there already.
async fn scenario_subscribe_answers_the_roster(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    world.set(member, json!({ "visible": true })).await;
    let (seat, _seat_rx) = world.connect();
    assert_eq!(world.join(member, seat, &[cord]).await, [cord]);

    let (connection, _receiver) = world.connect();
    let answered = world.on(owner, connection, "cord_subscribe", &[cord]).await;
    let rosters = answered["rosters"].as_array().expect("rosters");
    assert_eq!(rosters.len(), 1);
    assert_eq!(rosters[0]["cord_id"], json!(cord));
    assert!(rosters[0]["seq"].as_u64().is_some());
    let members = rosters[0]["members"].as_array().expect("members");
    assert_eq!(members.len(), 1);
    assert_eq!(members[0]["actor_id"], json!(member));
    assert!(members[0]["member_id"].is_string());
    assert_eq!(members[0]["state"], Value::Null, "a seat carries no state");

    // the seat's own connection subscribing later sees itself
    let own = world.on(member, seat, "cord_subscribe", &[cord]).await;
    assert_eq!(own["rosters"][0]["members"][0]["actor_id"], json!(member));
    world.set(member, json!({ "visible": false })).await;
    assert!(seated(world, cord).is_empty());
}

/// Hiding ends the actor's seats on every connection, `access_ended`; its
/// subscriptions stay and still hear what's published, and the others in the
/// room see it leave.
async fn scenario_hiding_ends_every_seat_and_keeps_the_stream(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    world.set(member, json!({ "visible": true })).await;
    let (first, mut first_rx) = world.subscribed(member, cord).await;
    let (second, mut second_rx) = world.subscribed(member, cord).await;
    let (_, mut owners) = world.subscribed(owner, cord).await;
    assert_eq!(world.join(member, first, &[cord]).await, [cord]);
    assert_eq!(world.join(member, second, &[cord]).await, [cord]);
    assert_eq!(of(&frames(&mut owners), "room_member_joined").len(), 2);
    frames(&mut first_rx);
    frames(&mut second_rx);

    world
        .set(
            member,
            json!({ "cords": [{ "cord_id": cord, "visible": false }] }),
        )
        .await;
    assert!(seated(world, cord).is_empty());
    for receiver in [&mut first_rx, &mut second_rx] {
        let heard = frames(receiver);
        let lost = of(&heard, "room_seat_lost");
        assert_eq!(lost.len(), 1, "{heard:?}");
        assert_eq!(lost[0]["reason"], "access_ended");
        assert!(of(&heard, "room_watch_ended").is_empty(), "the watch stays");
    }
    let left = frames(&mut owners);
    let left = of(&left, "room_member_left");
    assert_eq!(left.len(), 2);
    assert!(left.iter().all(|params| params["reason"] == "access_ended"));

    // the stream stays: what the cord publishes still reaches both tabs
    let sent = world
        .rooms
        .publish(cord, "cord_test_event", &json!({}))
        .await
        .expect("published");
    assert_eq!(sent, 3);
    for receiver in [&mut first_rx, &mut second_rx] {
        assert_eq!(of(&frames(receiver), "cord_test_event").len(), 1);
    }
    // and a join reads them hidden
    assert!(world.join(member, first, &[cord]).await.is_empty());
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

/// A removal ends the removed member's roster seats with their watch.
async fn scenario_a_removal_ends_the_seats(world: &World, cord: Uuid, owner: Uuid) {
    let removed = seed_actor(&world.pool, "roster_removed").await;
    add_member(&world.pool, cord, removed, CordRole::Member).await;
    world.set(removed, json!({ "visible": true })).await;
    let (connection, mut receiver) = world.subscribed(removed, cord).await;
    assert_eq!(world.join(removed, connection, &[cord]).await, [cord]);
    frames(&mut receiver);

    world
        .call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord, "actor_id": removed }),
        )
        .await;
    assert!(seated(world, cord).is_empty());
    let heard = frames(&mut receiver);
    assert_eq!(of(&heard, "room_seat_lost")[0]["reason"], "evicted");
    assert_eq!(of(&heard, "room_watch_ended").len(), 1);
    // the override row stays, read by nothing: the get lists member cords only
    assert_eq!(
        world.call(removed, "cord_presence_get", json!({})).await,
        json!({ "visible": true, "cords": [] })
    );
}

/// A join reserved before a hide commits and admitted after it is refused:
/// the hide's eviction reaches the join in flight.
async fn scenario_a_join_in_flight_is_refused_by_a_hide(world: &World, cord: Uuid, owner: Uuid) {
    world.set(owner, json!({ "visible": true })).await;
    let (connection, _receiver) = world.connect();
    // the join's first phase, as `cord_roster_join` runs it, and its read
    let pending = world
        .rooms
        .registry
        .reserve_seat(RoomSeatRequest {
            connection_id: connection,
            actor_id: owner,
            room_id: cord_room_id(cord),
            rejoin_of: None,
        })
        .expect("reserved");
    let client = world.pool.get().await.expect("pool.get");
    let shown =
        cord_server::cord_presence_queries::query_cord_roster_cord_ids(&client, &[cord], owner)
            .await
            .expect("read");
    assert_eq!(shown, [cord], "the read came before the hide");
    drop(client);

    world.set(owner, json!({ "visible": false })).await;
    let admitted = world.rooms.registry.admit_seat(
        pending,
        RoomSeatAdmit {
            scope: Some(cord_room_scope(cord)),
            ..RoomSeatAdmit::default()
        },
    );
    assert_eq!(admitted.err(), Some(RoomError::Evicted));
    assert!(seated(world, cord).is_empty());
}

/// A leave ends this connection's seat and no other's, answering the cords
/// it held one in.
async fn scenario_a_leave_ends_only_this_connections_seat(world: &World, cord: Uuid, owner: Uuid) {
    world.set(owner, json!({ "visible": true })).await;
    let (first, _first_rx) = world.connect();
    let (second, _second_rx) = world.connect();
    assert_eq!(world.join(owner, first, &[cord]).await, [cord]);
    assert_eq!(world.join(owner, second, &[cord]).await, [cord]);
    let other = Uuid::new_v4();
    assert_eq!(
        ids(&world
            .on(owner, first, "cord_roster_leave", &[cord, other])
            .await),
        [cord]
    );
    assert_eq!(seated(world, cord), [owner]);
    assert!(
        ids(&world.on(owner, first, "cord_roster_leave", &[cord]).await).is_empty(),
        "nothing left to end"
    );
    world.set(owner, json!({ "visible": false })).await;
    assert!(seated(world, cord).is_empty());
}

/// A join of a cord the connection already sits in answers it seated and
/// tells the room nothing; once the seat is gone, a join seats again.
async fn scenario_a_repeat_join_changes_nothing(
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
    assert_eq!(world.join(member, connection, &[cord]).await, [cord]);
    assert_eq!(of(&frames(&mut owners), "room_member_joined").len(), 1);
    let before = world
        .rooms
        .registry
        .occupancy(&cord_room_id(cord))
        .expect("the room");
    for _ in 0..3 {
        assert_eq!(world.join(member, connection, &[cord]).await, [cord]);
    }
    assert!(
        frames(&mut owners).is_empty(),
        "a repeat tells the room nothing"
    );
    let after = world
        .rooms
        .registry
        .occupancy(&cord_room_id(cord))
        .expect("the room");
    assert_eq!(after.members, before.members, "the same seat");
    assert_eq!(after.seq, before.seq);

    // left, the seat is gone, and a join seats anew
    world
        .on(member, connection, "cord_roster_leave", &[cord])
        .await;
    assert_eq!(world.join(member, connection, &[cord]).await, [cord]);
    let heard = frames(&mut owners);
    assert_eq!(of(&heard, "room_member_left").len(), 1);
    assert_eq!(of(&heard, "room_member_joined").len(), 1);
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
/// cords before an accept into another cord commits, and a roster join's
/// read of that cord lands while the set is still open. The join's read
/// waits at the actor's `cord_presence` row until the set commits, then
/// reads the flag off, so it seats nothing there; the set's eviction never
/// had to reach it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: a lock wait observed through `pg_stat_activity`, and pglet holds the accept behind the open set"]
async fn a_join_racing_a_hide_and_an_accept_reads_the_hide() {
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

    // a roster join's read of the second cord, while the set is open
    let reading = tokio::spawn({
        let pool = pool.clone();
        async move {
            let reader = pool.get().await.expect("pool.get");
            query_cord_roster_cord_ids(&reader, &[second], member)
                .await
                .expect("the read")
        }
    });
    fuz_testing::until_blocked_by(&pool, set_pid, "the join's read waits at the set's row").await;
    tx.commit().await.expect("commit");
    assert!(
        reading.await.expect("joined").is_empty(),
        "the join reads the hide, and seats nothing in the second cord"
    );
}

/// A set that turns the flag on and an override off at once, racing a
/// join's read: the read waits at the actor's `cord_presence` row, then
/// reads the new flag and the overrides as of its start (none), so it seats
/// the actor in the cord the set leaves hidden. The set evicts in every
/// cord it leaves hidden, so that one is among them, and once its effects
/// run the seat is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: a lock wait observed through `pg_stat_activity`"]
async fn a_join_racing_a_flag_on_override_off_set_is_evicted() {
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
        "the set evicts in every cord it leaves hidden"
    );
    assert!(set.shown.is_empty());

    // a roster join's read, while the set is open
    let reading = tokio::spawn({
        let pool = pool.clone();
        async move {
            let reader = pool.get().await.expect("pool.get");
            query_cord_roster_cord_ids(&reader, &[cord], member)
                .await
                .expect("the read")
        }
    });
    fuz_testing::until_blocked_by(&pool, set_pid, "the join's read waits at the set's row").await;
    tx.commit().await.expect("commit");
    assert_eq!(
        reading.await.expect("joined"),
        [cord],
        "the read takes the new flag and the overrides as of its start"
    );

    // end to end: a seat admitted on that read goes once the set's effects run
    let (connection, _rx) = world.connect();
    let pending = world
        .rooms
        .registry
        .reserve_seat(RoomSeatRequest {
            connection_id: connection,
            actor_id: member,
            room_id: cord_room_id(cord),
            rejoin_of: None,
        })
        .expect("reserved");
    world
        .rooms
        .registry
        .admit_seat(
            pending,
            RoomSeatAdmit {
                scope: Some(cord_room_scope(cord)),
                ..RoomSeatAdmit::default()
            },
        )
        .expect("seated");
    assert_eq!(seated(&world, cord), [member]);
    let effects = fuz_actions::PostCommitEffects::new(Arc::default());
    world
        .rooms
        .queue_roster_hidden(&effects, member, &set.hidden);
    effects.drain_all().await;
    assert!(
        seated(&world, cord).is_empty(),
        "the hide's eviction ends it"
    );
}
