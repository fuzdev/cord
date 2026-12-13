//! Database tests for a cord's lines as rooms (`cord_server::cord_lines`).
//!
//! What only the database can show: the authorizer admits a live member of
//! a live cord (any role) into a live line of that cord, to join and to
//! watch, under the cord's scope, and denies everyone and everything else
//! alike — someone outside the cord, a member of another cord, a removed or
//! banned member, a soft-deleted account, a deleted space, a space of a kind
//! that isn't a line, a deleted cord, a space that doesn't exist, and a key
//! that isn't the space id's canonical form. Join and watch take a cookie
//! session only, a token refused at the dispatcher. And the verbs that end a
//! member's place evict after they commit, through the dispatcher's
//! post-commit queue: remove, leave, and ban (every actor of the account)
//! end the member's seats and watches on the cord's lines and no one
//! else's, a space delete closes its line for everyone on it, and a role
//! change leaves everyone where they were on an open line. A restricted
//! line: restricting it, taking someone off its list, and demoting an
//! unlisted steward each end the seat and watch of each member it closes it
//! to, told `access_ended`, and only theirs; the authorizer then refuses
//! them.
//!
//! The seats and watches sit on a real room registry over a connection
//! registry whose connections are channels the test reads, each admitted on
//! the authorizer's own verdict, as the room verbs admit them.
//!
//! The scenarios run in order from one test function, over a database of
//! their own (`common::DB`).

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use axum::http::StatusCode;
use common::{DB, Remover, account_of, add_member, create_cord};
use cord_server::cord_authz::CordRole;
use cord_server::cord_kinds::CordKinds;
use cord_server::cord_lines::{CordLineAuthorize, CordLines, cord_line_room_id};
use cord_server::cord_queries::CordRow;
use cord_server::cord_sets::{CordSets, cord_scope};
use cord_server::cord_space_queries::{
    CordSpaceAudience, CordSpaceKind, CordSpaceRow, query_cord_space_create,
};
use cord_server::router::cord_server_action_specs;
use fuz_actions::ActionOutput;
use fuz_actions::perform_action::{PerformActionInput, PerformActionOptions, perform_action};
use fuz_actions::room::{RoomAccess, RoomAuthorize, RoomAuthorizeInput, RoomVerdict};
use fuz_auth::CredentialType;
use fuz_db::{ActionDb, Pool};
use fuz_http::JsonrpcError;
use fuz_realtime::{
    ConnectionIdentity, ConnectionReceiver, ConnectionRegistry, RoomId, RoomSeatAdmit,
    RoomSeatRequest, SignalToken, connection_channel,
};
use fuz_testing::{
    assert_rpc_ok, dispatch_options, in_tx, perform_as, resolve_test_credential, rpc_refusal,
    seed_account_actor,
};
use serde_json::{Value, json};
use uuid::Uuid;

/// A cord with an owner and a line, and the dispatcher over a room registry.
struct World {
    pool: Pool,
    connections: Arc<ConnectionRegistry>,
    lines: CordLines,
    options: PerformActionOptions,
}

impl World {
    fn new(pool: Pool) -> Self {
        let connections = Arc::new(ConnectionRegistry::new());
        let lines = CordLines::new(
            Arc::clone(&connections),
            fuz_actions::room::IceEnv::default(),
        );
        let options = dispatch_options(
            &pool,
            cord_server_action_specs(
                Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
                Arc::new(fuz_auth::NoopConnectionCloser),
                None,
                &CordKinds {
                    line: Some(lines.clone()),
                    chat: None,
                    forum: false,
                },
                &CordSets::new(Arc::clone(&connections)),
            )
            .expect("the specs build"),
        );
        Self {
            pool,
            connections,
            lines,
            options,
        }
    }

    /// The authorizer's verdict on `room` for `actor`, over a pooled client,
    /// as a room verb reads it.
    async fn verdict(&self, actor: Uuid, room: &RoomId, access: RoomAccess) -> RoomVerdict {
        let client = self.pool.get().await.expect("pool.get");
        let db = ActionDb::Pool(&client);
        let input = RoomAuthorizeInput {
            actor_id: actor,
            account_id: account_of(&self.pool, actor).await,
            room_id: room,
            access,
        };
        CordLineAuthorize
            .authorize(&input, &db)
            .await
            .expect("the authorizer reads")
    }

    /// A fresh connection, and the channel its frames land on.
    fn connect(&self) -> (fuz_realtime::ConnectionId, ConnectionReceiver) {
        let (sender, receiver) = connection_channel(1 << 20);
        let connection = self.connections.add_connection(
            sender,
            ConnectionIdentity::default(),
            SignalToken::new(),
        );
        (connection.id, receiver)
    }

    /// Seat `actor` on `space`'s line over a fresh connection, on the
    /// authorizer's verdict, as `room_join` does.
    async fn sit(&self, actor: Uuid, space: Uuid) -> ConnectionReceiver {
        let (connection_id, receiver) = self.connect();
        let room_id = cord_line_room_id(space);
        let pending = self
            .lines
            .registry
            .reserve_seat(RoomSeatRequest {
                connection_id,
                actor_id: actor,
                room_id: room_id.clone(),
                rejoin_of: None,
            })
            .expect("reserved");
        let RoomVerdict::Allow { scope, max_members } =
            self.verdict(actor, &room_id, RoomAccess::Join).await
        else {
            panic!("{actor} may not join {space}");
        };
        self.lines
            .registry
            .admit_seat(
                pending,
                RoomSeatAdmit {
                    scope,
                    max_members,
                    state: None,
                },
            )
            .expect("seated");
        receiver
    }

    /// Have `actor` watch `space`'s line over a fresh connection, on the
    /// authorizer's verdict, as `room_watch` does.
    async fn watch(&self, actor: Uuid, space: Uuid) -> ConnectionReceiver {
        let (connection_id, receiver) = self.connect();
        let room_id = cord_line_room_id(space);
        let pending = self
            .lines
            .registry
            .reserve_watch(connection_id, actor, room_id.clone())
            .expect("reserved");
        let RoomVerdict::Allow { scope, .. } =
            self.verdict(actor, &room_id, RoomAccess::Watch).await
        else {
            panic!("{actor} may not watch {space}");
        };
        self.lines
            .registry
            .admit_watch(pending, scope)
            .expect("watching");
        receiver
    }

    /// The actors seated on `space`'s line.
    fn seated(&self, space: Uuid) -> Vec<Uuid> {
        self.lines
            .registry
            .occupancy(&cord_line_room_id(space))
            .map_or_else(Vec::new, |room| {
                room.members.iter().map(|m| m.actor_id).collect()
            })
    }

    /// Dispatch `method` as `actor`'s account over `credential_type` on a
    /// fresh socket's connection, as `/api/ws` does.
    async fn perform_on_socket(
        &self,
        actor: Uuid,
        credential_type: CredentialType,
        method: &str,
        params: Value,
    ) -> Result<ActionOutput, JsonrpcError> {
        let account = account_of(&self.pool, actor).await;
        let auth = resolve_test_credential(&self.pool, account, credential_type).await;
        let (connection, _receiver) = self.connect();
        let request_id = json!(1);
        let signal = SignalToken::new();
        let span = tracing::Span::none();
        let notify: &(dyn Fn(&str, &Value) + Send + Sync) = &fuz_realtime::http_no_op_notify;
        let output = perform_action(
            PerformActionInput {
                method,
                params,
                request_id: &request_id,
                auth: Some(&auth),
                client_ip: None,
                connection_id: Some(connection),
                notify,
                signal: &signal,
                log: &span,
            },
            &self.options,
        )
        .await;
        self.connections.remove_connection(connection);
        output
    }

    /// Dispatch `method` as `actor`'s account over a session, expecting it to
    /// succeed; the dispatcher has drained the post-commit queue on return.
    async fn call(&self, actor: Uuid, method: &str, params: Value) -> Value {
        let account = account_of(&self.pool, actor).await;
        assert_rpc_ok(
            perform_as(
                &self.options,
                method,
                params,
                account,
                CredentialType::Session,
            )
            .await,
        )
    }

    async fn line(&self, cord: &CordRow, owner: Uuid, name: &str) -> CordSpaceRow {
        in_tx!(&self.pool, |tx| query_cord_space_create(
            &tx,
            cord.id,
            owner,
            CordSpaceKind::Line,
            name,
            &CordSpaceAudience::Everyone
        ))
        .expect("a line")
    }

    /// A cord owned by a fresh account, with one line.
    async fn cord(&self, name: &str) -> (CordRow, Uuid, CordSpaceRow) {
        let owner = seed_account_actor(&self.pool, &format!("{name}_owner"))
            .await
            .1;
        let cord = create_cord(&self.pool, name, owner).await;
        let line = self.line(&cord, owner, &format!("{name} line")).await;
        (cord, owner, line)
    }

    /// A fresh actor holding `role` on `cord`.
    async fn member(&self, cord: &CordRow, username: &str, role: CordRole) -> Uuid {
        let actor = seed_account_actor(&self.pool, username).await.1;
        add_member(&self.pool, cord.id, actor, role).await;
        actor
    }
}

/// Every frame queued on `receiver` so far, as text.
fn frames(receiver: &mut ConnectionReceiver) -> Vec<String> {
    let mut frames = Vec::new();
    while let Ok(frame) = receiver.try_recv() {
        frames.push(frame.as_str().to_owned());
    }
    frames
}

/// The `reason` of the `method` notification among `frames`, if any.
fn heard(frames: &[String], method: &str) -> Option<String> {
    frames.iter().find_map(|frame| {
        let frame: Value = serde_json::from_str(frame).expect("a JSON frame");
        (frame["method"] == method).then(|| {
            frame["params"]["reason"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
    })
}

fn allowed(cord: &CordRow) -> RoomVerdict {
    RoomVerdict::Allow {
        scope: Some(cord_scope(cord.id)),
        max_members: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn lines_admit_live_members_and_evict_after_commit() {
    let db = DB.open().await;
    let world = World::new(db.pool().clone());

    scenario_the_authorizer(&world).await;
    scenario_join_and_watch_take_a_session_only(&world).await;
    scenario_remove_evicts(&world).await;
    scenario_leave_evicts(&world).await;
    scenario_ban_evicts_every_actor(&world).await;
    scenario_space_delete_closes_the_line(&world).await;
    scenario_a_role_change_evicts_no_one(&world).await;
    scenario_an_eviction_reaches_a_join_in_flight(&world).await;
    scenario_restricting_ends_the_unlisted(&world).await;
    scenario_taken_off_the_list_ends_access(&world).await;
    scenario_a_demotion_ends_unlisted_lines(&world).await;
}

/// Restricting a line ends the seat and watch of each member it closes it
/// to, told `access_ended`, while its listed members and managers stay; the
/// authorizer then refuses them.
async fn scenario_restricting_ends_the_unlisted(world: &World) {
    let (cord, owner, line) = world.cord("booth").await;
    let listed = world.member(&cord, "booth_listed", CordRole::Member).await;
    let unlisted = world
        .member(&cord, "booth_unlisted", CordRole::Member)
        .await;
    let steward = world
        .member(&cord, "booth_steward", CordRole::Steward)
        .await;
    let mut seat = world.sit(unlisted, line.id).await;
    let mut watch = world.watch(unlisted, line.id).await;
    let mut listed_seat = world.sit(listed, line.id).await;
    let mut steward_watch = world.watch(steward, line.id).await;
    world
        .call(
            owner,
            "cord_space_member_add",
            json!({ "cord_id": cord.id, "space_id": line.id, "actor_ids": [listed] }),
        )
        .await;
    frames(&mut seat);
    frames(&mut listed_seat);
    frames(&mut steward_watch);

    world
        .call(
            owner,
            "cord_space_update",
            json!({ "cord_id": cord.id, "space_id": line.id, "restricted": true }),
        )
        .await;

    assert_eq!(world.seated(line.id), [listed]);
    assert_eq!(
        heard(&frames(&mut seat), "room_seat_lost").as_deref(),
        Some("access_ended")
    );
    assert_eq!(
        heard(&frames(&mut watch), "room_watch_ended").as_deref(),
        Some("access_ended")
    );
    assert_eq!(
        heard(&frames(&mut listed_seat), "room_member_left").as_deref(),
        Some(""),
        "the room hears who left, never why"
    );
    assert_eq!(heard(&frames(&mut steward_watch), "room_watch_ended"), None);
    let room = cord_line_room_id(line.id);
    assert_eq!(
        world.verdict(unlisted, &room, RoomAccess::Join).await,
        RoomVerdict::Deny
    );
    assert_eq!(
        world.verdict(listed, &room, RoomAccess::Join).await,
        allowed(&cord)
    );
}

/// Taken off a restricted line's list, a member's seat ends `access_ended`;
/// a steward taken off it keeps theirs, as a manager.
async fn scenario_taken_off_the_list_ends_access(world: &World) {
    let (cord, owner, line) = world.cord("nook").await;
    let member = world.member(&cord, "nook_member", CordRole::Member).await;
    let steward = world.member(&cord, "nook_steward", CordRole::Steward).await;
    world
        .call(
            owner,
            "cord_space_update",
            json!({ "cord_id": cord.id, "space_id": line.id, "restricted": true }),
        )
        .await;
    world
        .call(
            owner,
            "cord_space_member_add",
            json!({ "cord_id": cord.id, "space_id": line.id, "actor_ids": [member, steward] }),
        )
        .await;
    let mut seat = world.sit(member, line.id).await;
    let mut steward_seat = world.sit(steward, line.id).await;
    frames(&mut seat);

    world
        .call(
            owner,
            "cord_space_member_remove",
            json!({ "cord_id": cord.id, "space_id": line.id, "actor_ids": [member, steward] }),
        )
        .await;

    assert_eq!(world.seated(line.id), [steward]);
    assert_eq!(
        heard(&frames(&mut seat), "room_seat_lost").as_deref(),
        Some("access_ended")
    );
    assert_eq!(heard(&frames(&mut steward_seat), "room_seat_lost"), None);
}

/// A steward demoted to member loses the restricted lines they aren't
/// listed on, told `access_ended`, and keeps the one they are and the open
/// one.
async fn scenario_a_demotion_ends_unlisted_lines(world: &World) {
    let (cord, owner, open) = world.cord("loft").await;
    let steward = world.member(&cord, "loft_steward", CordRole::Steward).await;
    let restricted = |actor_ids: Vec<Uuid>| {
        json!({
            "cord_id": cord.id,
            "kind": "line",
            "name": "a closed line",
            "restricted": true,
            "actor_ids": actor_ids,
        })
    };
    let space_id = |created: Value| -> Uuid {
        serde_json::from_value(created["space"]["id"].clone()).expect("a space id")
    };
    let theirs = space_id(
        world
            .call(owner, "cord_space_create", restricted(vec![steward]))
            .await,
    );
    let others = space_id(
        world
            .call(owner, "cord_space_create", restricted(Vec::new()))
            .await,
    );
    let mut seat = world.sit(steward, others).await;
    let mut theirs_watch = world.watch(steward, theirs).await;
    let mut open_watch = world.watch(steward, open.id).await;

    world
        .call(
            owner,
            "cord_member_role_set",
            json!({ "cord_id": cord.id, "actor_id": steward, "role": "cord_member" }),
        )
        .await;

    assert!(world.seated(others).is_empty());
    assert_eq!(
        heard(&frames(&mut seat), "room_seat_lost").as_deref(),
        Some("access_ended")
    );
    assert_eq!(heard(&frames(&mut theirs_watch), "room_watch_ended"), None);
    assert_eq!(heard(&frames(&mut open_watch), "room_watch_ended"), None);
}

/// The authorizer, for every way in and every way out.
async fn scenario_the_authorizer(world: &World) {
    let pool = &world.pool;
    let (cord, owner, line) = world.cord("hearth").await;
    let steward = world
        .member(&cord, "hearth_steward", CordRole::Steward)
        .await;
    let member = world.member(&cord, "hearth_member", CordRole::Member).await;
    let room = cord_line_room_id(line.id);
    let both = [RoomAccess::Join, RoomAccess::Watch];

    // every role, both accesses, under the cord's scope
    for actor in [owner, steward, member] {
        for access in both {
            assert_eq!(
                world.verdict(actor, &room, access).await,
                allowed(&cord),
                "{actor} {access:?}"
            );
        }
    }

    // someone outside, and a member of another cord, on this cord's line
    let outsider = seed_account_actor(pool, "hearth_outsider").await.1;
    let (other_cord, other_owner, other_line) = world.cord("yonder").await;
    for actor in [outsider, other_owner] {
        for access in both {
            assert_eq!(
                world.verdict(actor, &room, access).await,
                RoomVerdict::Deny,
                "{actor} {access:?}"
            );
        }
    }
    // and the other cord's own line answers for its owner
    assert_eq!(
        world
            .verdict(
                other_owner,
                &cord_line_room_id(other_line.id),
                RoomAccess::Join
            )
            .await,
        allowed(&other_cord)
    );

    // the key must be the space id as the wire writes it
    for key in [
        line.id.hyphenated().to_string().to_uppercase(),
        line.id.simple().to_string(),
        format!("{{{}}}", line.id),
        "hearth-line".to_owned(),
    ] {
        let room = RoomId::parse(&key).expect("a room id");
        assert_eq!(
            world.verdict(member, &room, RoomAccess::Join).await,
            RoomVerdict::Deny,
            "{key}"
        );
    }
    // a space that doesn't exist
    assert_eq!(
        world
            .verdict(member, &cord_line_room_id(Uuid::new_v4()), RoomAccess::Join)
            .await,
        RoomVerdict::Deny
    );

    // removed, banned, and a soft-deleted account
    let removed = world
        .member(&cord, "hearth_removed", CordRole::Member)
        .await;
    let banned = world.member(&cord, "hearth_banned", CordRole::Member).await;
    let deleted = world
        .member(&cord, "hearth_deleted", CordRole::Member)
        .await;
    for actor in [removed, banned, deleted] {
        assert_eq!(
            world.verdict(actor, &room, RoomAccess::Join).await,
            allowed(&cord)
        );
    }
    world
        .call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord.id, "actor_id": removed }),
        )
        .await;
    world
        .call(
            owner,
            "cord_member_ban",
            json!({ "cord_id": cord.id, "actor_id": banned }),
        )
        .await;
    let remover = Remover::seed(pool).await;
    let deleted_account = account_of(pool, deleted).await;
    in_tx!(pool, |tx| async {
        remover.delete(&tx, deleted_account).await
    })
    .expect("soft-delete the account");
    for actor in [removed, banned, deleted] {
        for access in both {
            assert_eq!(
                world.verdict(actor, &room, access).await,
                RoomVerdict::Deny,
                "{actor} {access:?}"
            );
        }
    }

    // a space that isn't a line (no such kind is built yet, so written here)
    let not_a_line = world.line(&cord, owner, "hearth not a line").await;
    let not_a_line_room = cord_line_room_id(not_a_line.id);
    assert_eq!(
        world
            .verdict(member, &not_a_line_room, RoomAccess::Join)
            .await,
        allowed(&cord)
    );
    let client = pool.get().await.expect("pool.get");
    client
        .execute(
            "UPDATE cell SET data = $2::text::jsonb WHERE id = $1",
            &[
                &not_a_line.id,
                &json!({ "kind": "chat", "name": "hearth not a line" }).to_string(),
            ],
        )
        .await
        .expect("rewrite the kind");
    for access in both {
        assert_eq!(
            world.verdict(member, &not_a_line_room, access).await,
            RoomVerdict::Deny,
            "{access:?}"
        );
    }

    // a deleted space
    let doomed = world.line(&cord, owner, "hearth doomed").await;
    world
        .call(
            owner,
            "cord_space_delete",
            json!({ "cord_id": cord.id, "space_id": doomed.id }),
        )
        .await;
    for access in both {
        assert_eq!(
            world
                .verdict(member, &cord_line_room_id(doomed.id), access)
                .await,
            RoomVerdict::Deny,
            "{access:?}"
        );
    }

    // a deleted cord, its live line and grants untouched (nothing soft-deletes
    // a cord yet, so written here)
    client
        .execute(
            "UPDATE cell SET deleted_at = NOW() WHERE id = $1",
            &[&cord.id],
        )
        .await
        .expect("delete the cord");
    for actor in [owner, member] {
        for access in both {
            assert_eq!(
                world.verdict(actor, &room, access).await,
                RoomVerdict::Deny,
                "{actor} {access:?}"
            );
        }
    }
}

/// A removed member's seat and watch end, told `removed`; the rest stay.
async fn scenario_remove_evicts(world: &World) {
    let (cord, owner, line) = world.cord("porch").await;
    let target = world.member(&cord, "porch_target", CordRole::Member).await;
    let bystander = world
        .member(&cord, "porch_bystander", CordRole::Member)
        .await;
    let mut seat = world.sit(target, line.id).await;
    let mut watch = world.watch(target, line.id).await;
    let mut bystander_seat = world.sit(bystander, line.id).await;
    world.sit(owner, line.id).await;
    frames(&mut seat);
    frames(&mut bystander_seat);

    world
        .call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord.id, "actor_id": target }),
        )
        .await;

    assert_eq!(world.seated(line.id), [bystander, owner]);
    assert_eq!(
        heard(&frames(&mut seat), "room_seat_lost").as_deref(),
        Some("removed")
    );
    assert_eq!(
        heard(&frames(&mut watch), "room_watch_ended").as_deref(),
        Some("removed")
    );
    let bystander_frames = frames(&mut bystander_seat);
    assert_eq!(
        heard(&bystander_frames, "room_member_left").as_deref(),
        Some(""),
        "the room hears who left, never why"
    );
    assert_eq!(heard(&bystander_frames, "room_seat_lost"), None);
}

/// A member who leaves loses their seat and watch.
async fn scenario_leave_evicts(world: &World) {
    let (cord, owner, line) = world.cord("stoop").await;
    let leaver = world.member(&cord, "stoop_leaver", CordRole::Member).await;
    let mut seat = world.sit(leaver, line.id).await;
    let mut watch = world.watch(leaver, line.id).await;
    world.sit(owner, line.id).await;

    world
        .call(leaver, "cord_leave", json!({ "cord_id": cord.id }))
        .await;

    assert_eq!(world.seated(line.id), [owner]);
    assert_eq!(
        heard(&frames(&mut seat), "room_seat_lost").as_deref(),
        Some("removed")
    );
    assert_eq!(
        heard(&frames(&mut watch), "room_watch_ended").as_deref(),
        Some("removed")
    );
}

/// A ban ends the seats and watches of every actor of the account it
/// removes, on every line of the cord.
async fn scenario_ban_evicts_every_actor(world: &World) {
    let (cord, owner, line) = world.cord("yard").await;
    let second_line = world.line(&cord, owner, "yard second").await;
    let (account, first) = seed_account_actor(&world.pool, "yard_banned").await;
    let second = fuz_testing::seed_extra_actor(&world.pool, account, "yard banned alt").await;
    add_member(&world.pool, cord.id, first, CordRole::Member).await;
    add_member(&world.pool, cord.id, second, CordRole::Member).await;
    let mut first_seat = world.sit(first, line.id).await;
    let mut second_seat = world.sit(second, second_line.id).await;
    let mut first_watch = world.watch(first, second_line.id).await;
    world.sit(owner, line.id).await;

    world
        .call(
            owner,
            "cord_member_ban",
            json!({ "cord_id": cord.id, "actor_id": first }),
        )
        .await;

    assert_eq!(world.seated(line.id), [owner]);
    assert_eq!(world.seated(second_line.id), Vec::<Uuid>::new());
    for seat in [&mut first_seat, &mut second_seat] {
        assert_eq!(
            heard(&frames(seat), "room_seat_lost").as_deref(),
            Some("removed")
        );
    }
    assert_eq!(
        heard(&frames(&mut first_watch), "room_watch_ended").as_deref(),
        Some("removed")
    );
}

/// A space delete closes its line for everyone on it, told `room_closed`;
/// the cord's other lines stay.
async fn scenario_space_delete_closes_the_line(world: &World) {
    let (cord, owner, line) = world.cord("attic").await;
    let other_line = world.line(&cord, owner, "attic other").await;
    let member = world.member(&cord, "attic_member", CordRole::Member).await;
    let elsewhere = world
        .member(&cord, "attic_elsewhere", CordRole::Member)
        .await;
    let mut seat = world.sit(member, line.id).await;
    let mut owner_seat = world.sit(owner, line.id).await;
    let mut watch = world.watch(elsewhere, line.id).await;
    world.sit(elsewhere, other_line.id).await;

    world
        .call(
            owner,
            "cord_space_delete",
            json!({ "cord_id": cord.id, "space_id": line.id }),
        )
        .await;

    assert_eq!(world.seated(line.id), Vec::<Uuid>::new());
    assert_eq!(world.seated(other_line.id), [elsewhere]);
    for seat in [&mut seat, &mut owner_seat] {
        assert_eq!(
            heard(&frames(seat), "room_seat_lost").as_deref(),
            Some("room_closed")
        );
    }
    assert_eq!(
        heard(&frames(&mut watch), "room_watch_ended").as_deref(),
        Some("room_closed")
    );
}

/// A role change, up or down, leaves every seat and watch where it was.
async fn scenario_a_role_change_evicts_no_one(world: &World) {
    let (cord, owner, line) = world.cord("den").await;
    let member = world.member(&cord, "den_member", CordRole::Member).await;
    let mut seat = world.sit(member, line.id).await;
    let mut watch = world.watch(member, line.id).await;
    world.sit(owner, line.id).await;
    frames(&mut seat);
    frames(&mut watch);

    for role in ["cord_steward", "cord_owner", "cord_member"] {
        world
            .call(
                owner,
                "cord_member_role_set",
                json!({ "cord_id": cord.id, "actor_id": member, "role": role }),
            )
            .await;
    }

    assert_eq!(world.seated(line.id), [member, owner]);
    assert_eq!(heard(&frames(&mut seat), "room_seat_lost"), None);
    assert_eq!(heard(&frames(&mut watch), "room_watch_ended"), None);
}

/// Through the dispatcher on a socket: a member's API token is refused
/// join and watch at the spine's credential gate (`admit_credentials`),
/// before any reserve, while their session joins and watches.
async fn scenario_join_and_watch_take_a_session_only(world: &World) {
    let (cord, _, line) = world.cord("socket_gate").await;
    let member = world
        .member(&cord, "socket_gate_member", CordRole::Member)
        .await;
    let room_id = cord_line_room_id(line.id);
    for method in ["room_join", "room_watch"] {
        let token = world
            .perform_on_socket(
                member,
                CredentialType::ApiToken,
                method,
                json!({ "room_id": room_id.as_str() }),
            )
            .await;
        assert_eq!(
            rpc_refusal(&token),
            (StatusCode::FORBIDDEN, Some("credential_type_required")),
            "{method}"
        );
        assert_rpc_ok(
            world
                .perform_on_socket(
                    member,
                    CredentialType::Session,
                    method,
                    json!({ "room_id": room_id.as_str() }),
                )
                .await,
        );
    }
}

/// A join whose authorizer read the member before their removal committed
/// is refused at its admit: the eviction reaches it in flight, under the
/// scope the verdict names. A watch in flight alike.
async fn scenario_an_eviction_reaches_a_join_in_flight(world: &World) {
    let (cord, owner, line) = world.cord("gate").await;
    let target = world.member(&cord, "gate_target", CordRole::Member).await;
    let room_id = cord_line_room_id(line.id);
    let (seat_connection, _seat_frames) = world.connect();
    let (watch_connection, _watch_frames) = world.connect();
    let seat = world
        .lines
        .registry
        .reserve_seat(RoomSeatRequest {
            connection_id: seat_connection,
            actor_id: target,
            room_id: room_id.clone(),
            rejoin_of: None,
        })
        .expect("reserved");
    let watch = world
        .lines
        .registry
        .reserve_watch(watch_connection, target, room_id.clone())
        .expect("reserved");
    let RoomVerdict::Allow { scope, max_members } =
        world.verdict(target, &room_id, RoomAccess::Join).await
    else {
        panic!("{target} may join before the removal");
    };

    world
        .call(
            owner,
            "cord_member_remove",
            json!({ "cord_id": cord.id, "actor_id": target }),
        )
        .await;

    assert_eq!(
        world
            .lines
            .registry
            .admit_seat(
                seat,
                RoomSeatAdmit {
                    scope: scope.clone(),
                    max_members,
                    state: None,
                },
            )
            .map(|_| ()),
        Err(fuz_realtime::RoomError::Revoked)
    );
    assert_eq!(
        world.lines.registry.admit_watch(watch, scope).map(|_| ()),
        Err(fuz_realtime::RoomError::Revoked)
    );
    assert_eq!(world.seated(line.id), Vec::<Uuid>::new());
}
