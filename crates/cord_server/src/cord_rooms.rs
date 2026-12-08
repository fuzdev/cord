//! A cord's push room: the room each cord has for what the server pushes to
//! its members (a chat message written), whatever kinds are mounted.
//!
//! [`CordRooms`] sits on [`crate::app::CordApp`] beside the kinds
//! ([`crate::cord_kinds`]): one non-exclusive room registry over the
//! backend's WebSocket registry, a room per cord. A cord's room key is its
//! id in the wire's lowercase hyphenated form ([`cord_room_id`]), and each
//! watch in it is admitted under the cord as its scope ([`cord_room_scope`]),
//! the scope a line's seats and watches take too, so an eviction from the
//! cord's scope reaches both registries' alike.
//!
//! **Subscriptions are watches.** A tab enters a cord's room with
//! `cord_subscribe` (`{cord_ids}`, WebSocket-only), which holds a watch per
//! cord on the tab's connection: a watcher hears what the server publishes
//! to the room ([`fuz_realtime::RoomRegistry::publish`]) and no one sees
//! it there, so subscribing tells no member anything. The verb reserves a
//! watch per cord, reads which of them the caller is a member of in one
//! query ([`query_cord_ids_for_member`]: a live grant on a live actor and
//! account, of a live cord), admits those under the cord's scope, and
//! drops the rest; it answers the cords it subscribed, so a cord the caller
//! isn't in, or that doesn't exist, is simply absent (the IDOR mask). The
//! read runs inside the registry's reserve window, so a removal that commits
//! before it is seen and one that commits after it reaches the watch in
//! flight (the spine's two-phase watch). `cord_unsubscribe` ends the
//! connection's watches of the cords it names and answers which it held.
//!
//! **Credentials and budgets.** Subscribe takes a cookie session only
//! ([`CredentialGate::SESSION_ONLY`]): a watch hears every chat message
//! written in the cord, which a leaked API token mustn't reach, though a
//! token can open `/api/ws`. It charges the per-account budget, once per
//! call however many cords it names, for its one read. Unsubscribe takes
//! any credential and no budget, as the spine's `room_unwatch` does: it acts
//! only on watches its own connection holds. A call names at most
//! [`CORD_SUBSCRIBE_CORD_IDS_MAX`] cords, deduplicated, and a connection
//! holds at most [`CORD_SUBSCRIPTION_MAX`]; a subscribe past that answers
//! the spine's `room_watch_limit`, the cords it admitted before reaching it
//! staying subscribed.
//!
//! **Exact audience after a removal.** The registry orders a publish against
//! an eviction *call*, not against the commits behind them: a message that
//! commits after a removal, but publishes before that removal's post-commit
//! eviction runs, would still reach the removed member. So each cord has an
//! in-process read-write lock here, the **cord guard**. Every verb that takes
//! someone out of a cord (remove, leave, ban) acquires the cord's guard for
//! writing inside its transaction, after every database lock it takes,
//! and moves it into its post-commit effect, which evicts the members it
//! took out from the cord's scope and only then drops it
//! (`CordRooms::queue_members_left`); a rollback, or a commit step that
//! fails, drops the effect and the guard with it, evicting nothing. Every
//! publish takes the cord's guard for reading around the publish call alone
//! (`CordRooms::queue_publish`), after its own commit. A message whose
//! commit follows the removal's commit therefore publishes after the
//! eviction, never reaching the removed member: the removal held the guard
//! before it committed. A message that committed before the removal and
//! publishes after the eviction reaches everyone still in the cord.
//!
//! No holder waits on anyone waiting for the same cord's guard. A remover
//! acquires it last in its handler, after every lock its own work takes;
//! the only database work left is the dispatcher's: the role reconfirm
//! (`fuz_auth::confirm_role_grants_active`, which locks the caller's own
//! role grants for share) and the commit. Neither can wait on anyone
//! waiting for this cord's guard: another removal of the same cord waits
//! for the guard only after taking the cord's row lock, which this one
//! keeps until it commits, so it queues behind that lock, not behind the
//! guard; and a publish waits for the guard only in a post-commit effect,
//! whose request has already handed its database client back
//! (`dispatch_in_tx` releases it before settling the effects). A publisher holds the guard only across the registry's
//! non-blocking publish, with no database client in hand.
//!
//! **What the guard covers.** It orders cord's own removal verbs against the
//! publishes, and nothing else. An account soft-delete or purge (the spine's)
//! closes the account's sockets after its commit, without the guard, so a
//! message that commits between the two can still reach them; and a removal
//! whose commit step failed though the commit landed evicts nobody, so the
//! removed member keeps hearing the cord until their socket closes. Both
//! are residual, as they are for a line's seats and watches. The guard is in
//! memory, one per process, as the rooms are: a restart empties both.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::{Arc, Mutex, PoisonError};

use fuz_actions::room::ERROR_ROOM_WATCH_LIMIT;
use fuz_actions::{ActionContext, ActionSpec, PostCommitEffects, action_handler};
use fuz_auth::{
    AuthSpec, CredentialGate, IdAccess, IdAccessGrain, RateLimitClass, RequestActorContext,
};
use fuz_http::{InputShape, JsonrpcError, internal_error_with_source, parse_strict_params};
use fuz_realtime::{
    ConnectionId, ConnectionRegistry, PendingWatch, RoomError, RoomEvictReason, RoomEvictTarget,
    RoomId, RoomRegistry, RoomRegistryOptions, RoomScope,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

use crate::cord_kinds::CordKinds;
use crate::cord_member_queries::query_cord_ids_for_member;

/// The most cords one connection subscribes to at once: its cap of watches
/// on the cord rooms. The TS twin is `CORD_SUBSCRIPTION_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_SUBSCRIPTION_MAX: usize = 256;

/// The most cords one `cord_subscribe` or `cord_unsubscribe` names, at most
/// [`CORD_SUBSCRIPTION_MAX`], so a tab's whole rail fits one call. The TS
/// twin is `CORD_SUBSCRIBE_CORD_IDS_MAX`.
pub const CORD_SUBSCRIBE_CORD_IDS_MAX: usize = 256;

const _: () = assert!(CORD_SUBSCRIBE_CORD_IDS_MAX <= CORD_SUBSCRIPTION_MAX);

/// The room scope a cord's watches and a line's seats and watches are
/// admitted under: the cord's id, which the membership evictions target.
#[must_use]
pub fn cord_room_scope(cord_id: Uuid) -> RoomScope {
    RoomScope::new(cord_id.to_string())
}

/// A room key from an id, in the wire's lowercase hyphenated form: a
/// cord's push room ([`cord_room_id`]), or a line's
/// (`crate::cord_lines::cord_line_room_id`).
///
/// # Panics
///
/// Never: a hyphenated UUID is a valid room id.
#[must_use]
#[expect(
    clippy::expect_used,
    reason = "a hyphenated UUID is 36 printable ASCII characters, inside the room id's bounds"
)]
pub fn uuid_room_id(id: Uuid) -> RoomId {
    RoomId::parse(&id.to_string()).expect("a UUID is a valid room id")
}

/// The push room of the cord `cord_id`.
#[must_use]
pub fn cord_room_id(cord_id: Uuid) -> RoomId {
    uuid_room_id(cord_id)
}

/// The cord guards (module doc), one lock per cord while anyone holds or
/// awaits it; a cord's entry is dropped once nobody does.
#[derive(Debug, Default)]
struct CordGuards(Mutex<HashMap<Uuid, Arc<RwLock<()>>>>);

impl CordGuards {
    /// The guard of `cord_id`, made when nobody holds it.
    fn of(&self, cord_id: Uuid) -> Arc<RwLock<()>> {
        let mut guards = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        // an entry only the map holds is idle: nobody holds or awaits it, and
        // each holder takes its clone under this mutex, so it's safe to drop
        guards.retain(|_, guard| Arc::strong_count(guard) > 1);
        match guards.entry(cord_id) {
            Entry::Occupied(entry) => Arc::clone(entry.get()),
            Entry::Vacant(entry) => Arc::clone(entry.insert(Arc::default())),
        }
    }

    /// How many cords have a guard held or awaited.
    #[cfg(test)]
    fn len(&self) -> usize {
        let mut guards = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        guards.retain(|_, guard| Arc::strong_count(guard) > 1);
        guards.len()
    }
}

/// A cord's guard held for writing by a verb that takes someone out of the
/// cord, from inside its transaction until its post-commit eviction has run
/// (module doc).
#[derive(Debug)]
pub struct CordRemovalGuard(
    #[expect(dead_code, reason = "held for its drop")] OwnedRwLockWriteGuard<()>,
);

/// The cord rooms: every cord's push room and its guard (module doc).
///
/// Every field is an `Arc`, so `Clone` is cheap.
#[derive(Clone, Debug)]
pub struct CordRooms {
    /// Every cord's push room; non-exclusive, its watches capped at
    /// [`CORD_SUBSCRIPTION_MAX`] per connection.
    pub registry: Arc<RoomRegistry>,
    guards: Arc<CordGuards>,
}

impl CordRooms {
    /// The cord rooms over `connections`, the registry `/api/ws` serves.
    #[must_use]
    pub fn new(connections: Arc<ConnectionRegistry>) -> Self {
        Self {
            registry: Arc::new(RoomRegistry::new(
                connections,
                RoomRegistryOptions {
                    exclusive: false,
                    max_watches_per_connection: CORD_SUBSCRIPTION_MAX,
                    ..RoomRegistryOptions::default()
                },
            )),
            guards: Arc::default(),
        }
    }

    /// Cord rooms over a registry no socket serves: for tests that need
    /// only the specs or the guard.
    #[must_use]
    pub fn detached() -> Self {
        Self::new(Arc::new(ConnectionRegistry::new()))
    }

    /// Acquire the cord `cord_id`'s guard for writing, waiting out its
    /// publishes and any other removal's hold (module doc). A removal calls
    /// it last in its transaction, after every database lock it takes.
    pub async fn hold_for_removal(&self, cord_id: Uuid) -> CordRemovalGuard {
        CordRemovalGuard(self.guards.of(cord_id).write_owned().await)
    }

    /// Publish `method` with `params` to the cord `cord_id`'s room, under the
    /// cord's guard held for reading: once a removal holds it, this waits for
    /// that removal's eviction (module doc). Answers how many connections
    /// took the frame.
    ///
    /// # Errors
    ///
    /// [`fuz_realtime::RoomPublishError`] when `method` is one of the
    /// spine's own or `params` don't serialize (build defects).
    pub async fn publish(
        &self,
        cord_id: Uuid,
        method: &str,
        params: &(impl Serialize + Sync),
    ) -> Result<usize, fuz_realtime::RoomPublishError> {
        let guard = self.guards.of(cord_id);
        let _read = guard.read().await;
        self.registry
            .publish(&cord_room_id(cord_id), method, params)
    }

    /// Once the request's transaction commits, publish `method` with
    /// `params` to the cord `cord_id`'s room ([`Self::publish`]); a rollback
    /// publishes nothing. A failed publish is logged: the write it announces
    /// has committed.
    pub(crate) fn queue_publish(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        method: &'static str,
        params: Value,
    ) {
        let rooms = self.clone();
        effects.push_fn(move || async move {
            if let Err(e) = rooms.publish(cord_id, method, &params).await {
                tracing::error!(
                    error = %fuz_sys::cli::format_error_chain(&e),
                    method,
                    %cord_id,
                    "cord room publish failed"
                );
            }
        });
    }

    /// Tell everything that holds a member of the cord `cord_id` in memory
    /// that `actor_ids` left it: hold the cord's guard
    /// ([`Self::hold_for_removal`]), then, once the request's transaction
    /// commits, evict each actor's watches from the cord's room and drop the
    /// guard; and the mounted kinds' own evictions
    /// (`CordKinds::queue_members_left`: a line's seats and watches).
    ///
    /// Call it last in the transaction, after every database lock the verb
    /// takes (module doc). With no actors it holds nothing.
    pub(crate) async fn queue_members_left(
        &self,
        effects: &PostCommitEffects,
        kinds: &CordKinds,
        cord_id: Uuid,
        actor_ids: &[Uuid],
    ) {
        if actor_ids.is_empty() {
            return;
        }
        let guard = self.hold_for_removal(cord_id).await;
        let registry = Arc::clone(&self.registry);
        let actors = actor_ids.to_vec();
        effects.push_fn(move || async move {
            evict_from_cord(&registry, cord_id, &actors);
            drop(guard);
        });
        kinds.queue_members_left(effects, cord_id, actor_ids);
    }

    /// The subscription verbs over these rooms (module doc).
    #[must_use]
    pub fn action_specs(&self) -> Vec<ActionSpec> {
        let subscribe = {
            let rooms = self.clone();
            action_handler(move |params, ctx| {
                let rooms = rooms.clone();
                Box::pin(async move { rooms.subscribe(params, &ctx).await })
            })
        };
        let unsubscribe = {
            let rooms = self.clone();
            action_handler(move |params, ctx| {
                let rooms = rooms.clone();
                Box::pin(async move { rooms.unsubscribe(params, &ctx) })
            })
        };
        vec![
            ActionSpec::read_only(
                "cord_subscribe",
                AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
                InputShape::Object,
                subscribe,
            )
            .with_ws_only()
            .with_id_access(&[("cord_ids[]", IdAccess::Member)])
            .with_rate_limit(RateLimitClass::Account),
            ActionSpec::read_only(
                "cord_unsubscribe",
                AuthSpec::authenticated(CredentialGate::Any),
                InputShape::Object,
                unsubscribe,
            )
            .with_ws_only()
            .with_id_access(&[("cord_ids[]", IdAccess::Own(IdAccessGrain::Connection))]),
        ]
    }

    async fn subscribe(
        &self,
        params: Value,
        ctx: &ActionContext<'_>,
    ) -> Result<Value, JsonrpcError> {
        let input = parse_cord_ids_input(params)?;
        let (auth, connection_id) = caller(ctx, "cord_subscribe")?;
        // each watch in flight before the read, so a removal committing
        // after it reaches the watch (module doc)
        let mut pending: Vec<(Uuid, PendingWatch)> = Vec::with_capacity(input.len());
        for cord_id in &input {
            let watch = self
                .registry
                .reserve_watch(connection_id, auth.actor.id, cord_room_id(*cord_id))
                .map_err(subscribe_error)?;
            pending.push((*cord_id, watch));
        }
        let members = fuz_db::action_db_dispatch!(&ctx.db, client => {
            query_cord_ids_for_member(client, &input, auth.actor.id).await
        })
        .map_err(|e| internal_error_with_source("cord_subscribe", &e))?;
        if ctx.signal.is_cancelled() {
            return Err(fuz_http::request_cancelled("request cancelled"));
        }
        let mut subscribed = Vec::with_capacity(members.len());
        for (cord_id, watch) in pending {
            if !members.contains(&cord_id) {
                // dropping the watch withdraws it
                continue;
            }
            match self
                .registry
                .admit_watch(watch, Some(cord_room_scope(cord_id)))
            {
                Ok(_) => subscribed.push(cord_id),
                // evicted in flight: as if never a member
                Err(RoomError::Evicted) => {}
                Err(e) => return Err(subscribe_error(e)),
            }
        }
        Ok(json!({ "cord_ids": subscribed }))
    }

    fn unsubscribe(&self, params: Value, ctx: &ActionContext<'_>) -> Result<Value, JsonrpcError> {
        let input = parse_cord_ids_input(params)?;
        let (_, connection_id) = caller(ctx, "cord_unsubscribe")?;
        let unsubscribed: Vec<Uuid> = input
            .into_iter()
            .filter(|cord_id| {
                self.registry
                    .unwatch(connection_id, &cord_room_id(*cord_id))
            })
            .collect();
        Ok(json!({ "cord_ids": unsubscribed }))
    }
}

/// Evict each of `actor_ids` from the cord `cord_id`'s room: the watches
/// admitted under the cord's scope, and those in flight.
fn evict_from_cord(registry: &RoomRegistry, cord_id: Uuid, actor_ids: &[Uuid]) {
    for actor_id in actor_ids {
        registry.evict(
            &RoomEvictTarget::ActorInScope {
                actor_id: *actor_id,
                scope: cord_room_scope(cord_id),
            },
            RoomEvictReason::Evicted,
        );
    }
}

// -- Wire inputs --------------------------------------------------------------

/// The input of `cord_subscribe` and `cord_unsubscribe`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordIdsInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid_vec")]
    cord_ids: Vec<Uuid>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// Decode a subscription verb's input: at most
/// [`CORD_SUBSCRIBE_CORD_IDS_MAX`] ids, each once, in the order first named.
fn parse_cord_ids_input(params: Value) -> Result<Vec<Uuid>, JsonrpcError> {
    let input: CordIdsInput = parse_strict_params(params)?;
    if input.cord_ids.len() > CORD_SUBSCRIBE_CORD_IDS_MAX {
        return Err(fuz_http::invalid_input_params(
            &format!("cord_ids names at most {CORD_SUBSCRIBE_CORD_IDS_MAX} cords"),
            None,
        ));
    }
    let mut cord_ids: Vec<Uuid> = Vec::with_capacity(input.cord_ids.len());
    for cord_id in input.cord_ids {
        if !cord_ids.contains(&cord_id) {
            cord_ids.push(cord_id);
        }
    }
    Ok(cord_ids)
}

/// The caller's actor and socket. The dispatcher resolved the actor (the
/// specs require one) and refuses the specs over HTTP, so both are there;
/// the refusals are defense.
fn caller<'c>(
    ctx: &'c ActionContext<'_>,
    method: &str,
) -> Result<(&'c RequestActorContext, ConnectionId), JsonrpcError> {
    let auth = ctx.auth.require_actor()?;
    let connection_id = ctx
        .connection_id
        .ok_or_else(|| fuz_http::method_not_found(method))?;
    Ok((auth, connection_id))
}

/// The answer for a registry refusal of a subscribe.
fn subscribe_error(error: RoomError) -> JsonrpcError {
    match error {
        RoomError::WatchLimit => {
            fuz_http::conflict("too many subscriptions", Some(ERROR_ROOM_WATCH_LIMIT))
        }
        // the socket is closing; nothing will read this
        _ => fuz_http::request_cancelled("request cancelled"),
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use fuz_auth::AuthSpec;
    use fuz_http::{INVALID_PARAMS_MESSAGE, JsonrpcErrorCode};
    use fuz_realtime::{ConnectionIdentity, SignalToken, connection_channel};

    use super::*;

    const CORD_ID: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn the_specs_are_ws_only_with_their_gates() {
        let specs = CordRooms::detached().action_specs();
        let methods: Vec<&str> = specs.iter().map(|spec| spec.method).collect();
        assert_eq!(methods, ["cord_subscribe", "cord_unsubscribe"]);
        let [subscribe, unsubscribe] = specs.as_slice() else {
            panic!("two specs");
        };
        assert!(subscribe.ws_only && unsubscribe.ws_only);
        assert!(!subscribe.side_effects && !unsubscribe.side_effects);
        assert_eq!(
            subscribe.auth,
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY)
        );
        assert_eq!(
            unsubscribe.auth,
            AuthSpec::authenticated(CredentialGate::Any)
        );
        assert_eq!(subscribe.rate_limit, Some(RateLimitClass::Account));
        assert_eq!(unsubscribe.rate_limit, None);
    }

    #[test]
    fn the_registry_is_shared_and_capped_per_connection() {
        let rooms = CordRooms::detached();
        let options = rooms.registry.options();
        assert!(!options.exclusive);
        assert_eq!(options.max_watches_per_connection, CORD_SUBSCRIPTION_MAX);
    }

    #[test]
    fn a_cord_has_one_room_key() {
        let cord_id = Uuid::from_u128(0x0123_4567_89ab_4cde_8f01_2345_6789_abcd);
        assert_eq!(
            cord_room_id(cord_id).as_str(),
            "01234567-89ab-4cde-8f01-23456789abcd"
        );
        assert_eq!(
            cord_room_scope(cord_id).as_str(),
            cord_room_id(cord_id).as_str()
        );
    }

    #[test]
    fn an_input_is_bounded_and_deduplicated() {
        let other = "22222222-2222-4222-8222-222222222222";
        assert_eq!(
            parse_cord_ids_input(json!({ "cord_ids": [CORD_ID, other, CORD_ID] })).unwrap(),
            [
                Uuid::parse_str(CORD_ID).unwrap(),
                Uuid::parse_str(other).unwrap()
            ]
        );
        assert!(
            parse_cord_ids_input(json!({ "cord_ids": [] }))
                .unwrap()
                .is_empty()
        );
        let ids = |count: usize| -> Vec<String> {
            (0..count)
                .map(|i| format!("00000000-0000-4000-8000-{i:012x}"))
                .collect()
        };
        assert_eq!(
            parse_cord_ids_input(json!({ "cord_ids": ids(CORD_SUBSCRIBE_CORD_IDS_MAX) }))
                .unwrap()
                .len(),
            CORD_SUBSCRIBE_CORD_IDS_MAX
        );
        for params in [
            json!({}),
            json!({ "cord_ids": null }),
            json!({ "cord_ids": [CORD_ID], "extra": 1 }),
            json!({ "cord_ids": ["not-a-uuid"] }),
            json!({ "cord_ids": ids(CORD_SUBSCRIBE_CORD_IDS_MAX + 1) }),
        ] {
            let err = parse_cord_ids_input(params.clone()).expect_err(&params.to_string());
            assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{params}");
            assert_eq!(err.message, INVALID_PARAMS_MESSAGE, "{params}");
            assert_eq!(err.data, None, "{params}");
        }
    }

    /// A watcher of the cord's room over a fresh connection, admitted under
    /// the cord's scope, and the channel its frames land on.
    fn watch(
        rooms: &CordRooms,
        connections: &ConnectionRegistry,
        actor_id: Uuid,
        cord_id: Uuid,
    ) -> fuz_realtime::ConnectionReceiver {
        let (sender, receiver) = connection_channel(1 << 20);
        let connection =
            connections.add_connection(sender, ConnectionIdentity::default(), SignalToken::new());
        let pending = rooms
            .registry
            .reserve_watch(connection.id, actor_id, cord_room_id(cord_id))
            .expect("reserved");
        rooms
            .registry
            .admit_watch(pending, Some(cord_room_scope(cord_id)))
            .expect("watching");
        receiver
    }

    /// The frames waiting on `receiver`, by method.
    fn methods(receiver: &mut fuz_realtime::ConnectionReceiver) -> Vec<String> {
        let mut methods = Vec::new();
        while let Ok(frame) = receiver.try_recv() {
            let value: Value = serde_json::from_str(frame.as_str()).expect("a JSON frame");
            methods.push(value["method"].as_str().unwrap_or_default().to_owned());
        }
        methods
    }

    /// The ordering the guard exists for: a publish that starts while a
    /// removal holds the cord's guard waits until the removal's eviction has
    /// run and the guard is dropped, so the removed member never hears it,
    /// while the member who stays does.
    #[tokio::test]
    async fn a_publish_waits_out_a_removal_holding_the_guard() {
        let connections = Arc::new(ConnectionRegistry::new());
        let rooms = CordRooms::new(Arc::clone(&connections));
        let cord_id = Uuid::from_u128(1);
        let (gone, stays) = (Uuid::from_u128(2), Uuid::from_u128(3));
        let mut gone_rx = watch(&rooms, &connections, gone, cord_id);
        let mut stays_rx = watch(&rooms, &connections, stays, cord_id);

        let guard = rooms.hold_for_removal(cord_id).await;
        let publishing = tokio::spawn({
            let rooms = rooms.clone();
            async move { rooms.publish(cord_id, "cord_test_event", &json!({})).await }
        });
        // the publish can't take the guard while the removal holds it
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!publishing.is_finished());
        assert!(methods(&mut gone_rx).is_empty());

        evict_from_cord(&rooms.registry, cord_id, &[gone]);
        drop(guard);
        let sent = publishing.await.expect("joined").expect("published");
        assert_eq!(sent, 1);
        assert_eq!(methods(&mut gone_rx), ["room_watch_ended"]);
        assert_eq!(methods(&mut stays_rx), ["cord_test_event"]);
    }

    #[tokio::test]
    async fn a_guard_is_per_cord_and_dropped_once_idle() {
        let rooms = CordRooms::detached();
        let (a, b) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let held = rooms.hold_for_removal(a).await;
        // another cord's publish doesn't wait on it
        tokio::time::timeout(
            Duration::from_secs(5),
            rooms.publish(b, "cord_test_event", &json!({})),
        )
        .await
        .expect("not blocked")
        .expect("published");
        assert_eq!(rooms.guards.len(), 1);
        drop(held);
        assert_eq!(rooms.guards.len(), 0);
    }

    #[tokio::test]
    async fn a_rolled_back_removal_drops_its_guard_unevicted() {
        let connections = Arc::new(ConnectionRegistry::new());
        let rooms = CordRooms::new(Arc::clone(&connections));
        let kinds = CordKinds::new(
            crate::cord_space_queries::CordKindMounts {
                line: false,
                chat: false,
            },
            Arc::clone(&connections),
            fuz_actions::room::IceEnv::default(),
            &rooms,
        );
        let cord_id = Uuid::from_u128(1);
        let actor = Uuid::from_u128(2);
        let mut rx = watch(&rooms, &connections, actor, cord_id);
        let effects = PostCommitEffects::new(Arc::default());
        rooms
            .queue_members_left(&effects, &kinds, cord_id, &[actor])
            .await;
        assert_eq!(rooms.guards.len(), 1);
        effects.clear();
        assert_eq!(rooms.guards.len(), 0);
        rooms
            .publish(cord_id, "cord_test_event", &json!({}))
            .await
            .expect("published");
        assert_eq!(methods(&mut rx), ["cord_test_event"]);

        // committed, the eviction runs and the guard goes
        rooms
            .queue_members_left(&effects, &kinds, cord_id, &[actor])
            .await;
        effects.drain_all().await;
        assert_eq!(rooms.guards.len(), 0);
        assert_eq!(methods(&mut rx), ["room_watch_ended"]);
    }
}
