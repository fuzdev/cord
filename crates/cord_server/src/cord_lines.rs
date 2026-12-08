//! A cord's lines as the spine's rooms.
//!
//! The room registry `cordd` mounts the room verbs over, the authorizer that
//! decides each join and watch, and the evictions the member and space verbs
//! queue after they commit.
//!
//! A line's room key is its space's id, in the wire's lowercase hyphenated
//! form and no other, so one space is one room and an eviction by room
//! reaches every seat on it. The authorizer ([`CordLineAuthorize`]) admits a
//! live member of a live cord into a live line of that cord, to join or to
//! watch, under the cord as the room scope ([`cord_line_scope`]); anyone
//! else, and any key that isn't a canonical space id, is denied, which the
//! verbs answer `room_not_found`, as for a room that doesn't exist (the IDOR
//! mask). It reads that authority from the database inside the registry's
//! reserve window ([`crate::cord_space_queries::query_cord_line_cord_for_member`]),
//! never from the request's role grants.
//!
//! **Credentials.** Join and watch take a cookie session only
//! ([`CredentialGate::SESSION_ONLY`]): a seat hears the line live and a
//! watch sees who is on it, which a leaked API token mustn't reach, though
//! a token can open `/api/ws`. The spine builds them for any credential, so
//! [`CordLines::action_specs`] restates their gate, the rest of their auth
//! as the spine set it. A token gets the spine's `credential_type_required`.
//! Leave, send, state set, and unwatch keep any credential: each acts only
//! on a seat or watch its own connection holds, which only join and watch
//! grant.
//!
//! The registry is exclusive (a member sits on one line across the
//! instance, the newest join winning; the seat it displaces is told where
//! the member went) and seats at most [`CORD_LINE_MEMBER_MAX`] per line, the
//! full mesh's voice size. The per-connection room limiter stays at the
//! spine's default, in every mode.
//!
//! **Eviction.** Each verb that ends someone's place in a line queues the
//! eviction on its `post_commit_effects`, so it runs only once the change
//! has committed: remove, leave, and ban evict each actor they took out of
//! the cord from the cord's scope (seats, joins in flight, and watches); a
//! space delete closes the space's room. A role change evicts no one: every
//! role may be on a line. The join and eviction race closes in the spine's
//! two-phase join: an eviction either commits before the authorizer reads,
//! which then denies, or reaches the join in flight. A commit step that
//! fails runs none of these, so a change that landed regardless leaves its
//! seats until their sockets close.
//!
//! **ICE servers.** Every admitted join answers the spine's
//! [`IceEnv::join_extra`] as its `extra`, `{ice_servers: [...]}`: the
//! operator's STUN and TURN servers, with a TURN credential minted for the
//! seat, or an empty list when none are configured (host candidates only, so
//! a call connects only within one network). The client hands the list to
//! its peer connections.

use std::future::Future;
use std::num::NonZeroUsize;
use std::pin::Pin;
use std::sync::Arc;

use fuz_actions::room::{
    DEFAULT_ROOM_RATE_LIMIT, IceEnv, ROOM_JOIN_METHOD, ROOM_WATCH_METHOD, RoomAuthorize,
    RoomAuthorizeInput, RoomJoinExtra, RoomRateLimiter, RoomSpecSetError, RoomSpecSetOptions,
    RoomVerdict, build_room_spec_set,
};
use fuz_actions::{
    ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, PostCommitEffects,
    action_handler,
};
use fuz_auth::CredentialGate;
use fuz_db::ActionDb;
use fuz_http::{JsonrpcError, internal_error_with_source};
use fuz_realtime::{
    ConnectionRegistry, RoomEvictReason, RoomEvictTarget, RoomId, RoomRegistry,
    RoomRegistryOptions, RoomScope,
};
use serde_json::Value;
use uuid::Uuid;

use crate::cord_space_queries::query_cord_line_cord_for_member;

/// The most members a line seats: the full mesh's voice size, where every
/// member holds a peer connection to every other. The TS twin is
/// `CORD_LINE_MEMBER_MAX` in `cord_action_specs.ts`.
pub const CORD_LINE_MEMBER_MAX: usize = 8;

/// The room scope a line's seats and watches are admitted under: their
/// cord's id, which the membership evictions target.
#[must_use]
pub fn cord_line_scope(cord_id: Uuid) -> RoomScope {
    RoomScope::new(cord_id.to_string())
}

/// The room key of the line `space_id`: the space's id as the wire writes
/// it.
///
/// # Panics
///
/// Never: a hyphenated UUID is a valid room id.
#[must_use]
#[expect(
    clippy::expect_used,
    reason = "a hyphenated UUID is 36 printable ASCII characters, inside the room id's bounds"
)]
pub fn cord_line_room_id(space_id: Uuid) -> RoomId {
    RoomId::parse(&space_id.to_string()).expect("a UUID is a valid room id")
}

/// The space a room key names, when the key is a space id in its canonical
/// form; `None` for anything else, so a space has one room key.
fn space_id_of(room_id: &RoomId) -> Option<Uuid> {
    let raw = room_id.as_str();
    Uuid::parse_str(raw)
        .ok()
        .filter(|id| id.hyphenated().to_string() == raw)
}

/// The lines' room state, built once over the WebSocket endpoint's
/// connection registry and held by [`crate::app::CordApp`].
///
/// Every field is an `Arc`, so `Clone` is cheap; the ICE servers, and the
/// TURN secret among them, live only in the join extra built from them.
#[derive(Clone)]
pub struct CordLines {
    /// Every line's seats and watches; exclusive, at most
    /// [`CORD_LINE_MEMBER_MAX`] a line.
    pub registry: Arc<RoomRegistry>,
    /// The per-connection room limiter, at the spine's default.
    limiter: Arc<RoomRateLimiter>,
    /// What each admitted join answers as its `extra`: the ICE servers
    /// (module doc).
    join_extra: RoomJoinExtra,
}

impl std::fmt::Debug for CordLines {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CordLines")
            .field("registry", &self.registry)
            .field("limiter", &self.limiter)
            .finish_non_exhaustive()
    }
}

impl CordLines {
    /// The lines over `connections`, the registry `/api/ws` serves, their
    /// joins answering `ice`'s servers.
    #[must_use]
    pub fn new(connections: Arc<ConnectionRegistry>, ice: IceEnv) -> Self {
        Self {
            registry: Arc::new(RoomRegistry::new(
                connections,
                RoomRegistryOptions {
                    exclusive: true,
                    max_members_per_room: NonZeroUsize::new(CORD_LINE_MEMBER_MAX)
                        .unwrap_or(NonZeroUsize::MIN),
                    ..RoomRegistryOptions::default()
                },
            )),
            limiter: Arc::new(RoomRateLimiter::new(DEFAULT_ROOM_RATE_LIMIT)),
            join_extra: ice.join_extra(),
        }
    }

    /// Lines over a registry no socket serves, answering no ICE servers:
    /// for unit tests that need only the specs or the registry.
    #[cfg(test)]
    pub(crate) fn detached() -> Self {
        Self::new(Arc::new(ConnectionRegistry::new()), IceEnv::default())
    }

    /// The spine's room verbs over these lines, decided by
    /// [`CordLineAuthorize`], each join answering the ICE servers as its
    /// `extra`, with join and watch restated as
    /// [`CORD_LINE_SESSION_ONLY_METHODS`] (module doc).
    ///
    /// # Errors
    ///
    /// [`CordLineSpecsError`] when the limiter can't cover a request the
    /// registry's bounds admit, or when the spine's set lacks a verb the
    /// restatement names (build defects).
    pub fn action_specs(&self) -> Result<Vec<ActionSpec>, CordLineSpecsError> {
        let mut specs = build_room_spec_set(RoomSpecSetOptions {
            registry: Arc::clone(&self.registry),
            authorizer: Arc::new(CordLineAuthorize),
            limiter: Some(Arc::clone(&self.limiter)),
            join_extra: Some(Arc::clone(&self.join_extra)),
        })?;
        for method in CORD_LINE_SESSION_ONLY_METHODS {
            let spec = specs
                .iter_mut()
                .find(|spec| spec.method == method)
                .ok_or(CordLineSpecsError::MissingVerb(method))?;
            spec.auth.credentials = CredentialGate::SESSION_ONLY;
        }
        Ok(specs)
    }
}

/// The room verbs that take a cookie session only: those that seat or
/// watch, so a leaked API token never hears a line or sees who is on it
/// (module doc).
pub const CORD_LINE_SESSION_ONLY_METHODS: [&str; 2] = [ROOM_JOIN_METHOD, ROOM_WATCH_METHOD];

/// Why the lines' room verbs didn't build.
#[derive(Debug, thiserror::Error)]
pub enum CordLineSpecsError {
    /// The spine refused the registry and limiter.
    #[error(transparent)]
    RoomSpecSet(#[from] RoomSpecSetError),
    /// The spine's set has no verb of this name to restate.
    #[error("the spine's room verbs have no {0}")]
    MissingVerb(&'static str),
}

/// An action handler that takes the lines' registry beside its params and
/// context, for the verbs that queue an eviction or a close on it.
pub(crate) fn cord_lines_handler<F>(registry: &Arc<RoomRegistry>, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, Arc<RoomRegistry>) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let registry = Arc::clone(registry);
    action_handler(move |params, ctx| handle(params, ctx, Arc::clone(&registry)))
}

/// Evict each of `actor_ids` from the cord `cord_id`'s lines once the
/// request's transaction commits: their seats, joins in flight, and
/// watches admitted under the cord.
pub(crate) fn queue_cord_line_evictions(
    effects: &PostCommitEffects,
    registry: &Arc<RoomRegistry>,
    cord_id: Uuid,
    actor_ids: Vec<Uuid>,
) {
    if actor_ids.is_empty() {
        return;
    }
    let registry = Arc::clone(registry);
    effects.push_fn(move || async move {
        for actor_id in actor_ids {
            registry.evict(
                &RoomEvictTarget::ActorInScope {
                    actor_id,
                    scope: cord_line_scope(cord_id),
                },
                RoomEvictReason::Evicted,
            );
        }
    });
}

/// Close the line `space_id`'s room once the request's transaction commits:
/// every seat, join in flight, and watch on it.
pub(crate) fn queue_cord_line_close(
    effects: &PostCommitEffects,
    registry: &Arc<RoomRegistry>,
    space_id: Uuid,
) {
    let registry = Arc::clone(registry);
    effects.push_fn(move || async move {
        registry.evict(
            &RoomEvictTarget::Room(cord_line_room_id(space_id)),
            RoomEvictReason::RoomClosed,
        );
    });
}

/// The lines' [`RoomAuthorize`]: a live member of a live cord, into a live
/// line of that cord, to join or watch, under the cord's scope; anything
/// else is [`RoomVerdict::Deny`] (module doc).
#[derive(Debug, Clone, Copy, Default)]
pub struct CordLineAuthorize;

impl RoomAuthorize for CordLineAuthorize {
    fn authorize<'a>(
        &'a self,
        input: &'a RoomAuthorizeInput<'a>,
        db: &'a ActionDb<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<RoomVerdict, JsonrpcError>> + Send + 'a>> {
        Box::pin(async move {
            let Some(space_id) = space_id_of(input.room_id) else {
                return Ok(RoomVerdict::Deny);
            };
            let cord_id = fuz_db::action_db_dispatch!(db, client => {
                query_cord_line_cord_for_member(client, space_id, input.actor_id).await
            })
            .map_err(|e| internal_error_with_source("cord line authorizer", &e))?;
            Ok(
                cord_id.map_or(RoomVerdict::Deny, |cord_id| RoomVerdict::Allow {
                    scope: Some(cord_line_scope(cord_id)),
                    // the registry's cap, CORD_LINE_MEMBER_MAX
                    max_members: None,
                }),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use fuz_auth::AuthSpec;

    use super::*;

    #[test]
    fn a_space_has_one_room_key() {
        let space_id = Uuid::from_u128(0x0123_4567_89ab_4cde_8f01_2345_6789_abcd);
        let room_id = cord_line_room_id(space_id);
        assert_eq!(room_id.as_str(), "01234567-89ab-4cde-8f01-23456789abcd");
        assert_eq!(space_id_of(&room_id), Some(space_id));
        for other in [
            "01234567-89AB-4CDE-8F01-23456789ABCD",
            "0123456789ab4cde8f0123456789abcd",
            "{01234567-89ab-4cde-8f01-23456789abcd}",
            "urn:uuid:01234567-89ab-4cde-8f01-23456789abcd",
            "a-line",
        ] {
            let room_id = RoomId::parse(other).expect("a room id");
            assert_eq!(space_id_of(&room_id), None, "{other}");
        }
    }

    #[test]
    fn the_registry_is_exclusive_and_seats_a_voice_mesh() {
        let lines = CordLines::detached();
        let options = lines.registry.options();
        assert!(options.exclusive);
        assert_eq!(options.max_members_per_room.get(), CORD_LINE_MEMBER_MAX);
        let specs = lines.action_specs().expect("the room verbs build");
        let methods: Vec<&str> = specs.iter().map(|spec| spec.method).collect();
        assert_eq!(
            methods,
            [
                "room_join",
                "room_leave",
                "room_send",
                "room_state_set",
                "room_watch",
                "room_unwatch"
            ]
        );
        assert!(specs.iter().all(|spec| spec.ws_only));
    }

    #[test]
    fn join_and_watch_take_a_cookie_session_only() {
        let lines = CordLines::detached();
        for spec in lines.action_specs().expect("the room verbs build") {
            let gate = if CORD_LINE_SESSION_ONLY_METHODS.contains(&spec.method) {
                CredentialGate::SESSION_ONLY
            } else {
                CredentialGate::Any
            };
            assert_eq!(spec.auth, AuthSpec::authenticated(gate), "{}", spec.method);
        }
    }
}
