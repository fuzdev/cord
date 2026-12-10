//! A cord's lines as the spine's rooms.
//!
//! The room registry the room verbs run over, the authorizer that decides
//! each join and watch, and the evictions the member and space verbs queue
//! after they commit. Lines are a space kind a binary mounts
//! ([`crate::cord_kinds`]); the room verbs mount only with them, and the
//! member and space verbs reach the evictions through the kinds' hooks.
//!
//! A line's room key is its space's id, in the wire's lowercase hyphenated
//! form and no other, so one space is one room and an eviction by room
//! reaches every seat on it. The authorizer ([`CordLineAuthorize`]) admits a
//! live member of a live cord into a live line of that cord they may see
//! (`crate::cord_space_queries` §Who sees a space), to join or to watch,
//! under the cord as the room scope
//! ([`crate::cord_rooms::cord_room_scope`], the cord rooms' too); anyone
//! else, and any key that isn't a canonical space id, is denied, which the
//! verbs answer `room_not_found`, as for a room that doesn't exist (the IDOR
//! mask). It reads that authority from the database inside the registry's
//! reserve window ([`crate::cord_space_queries::query_cord_line_cord_for_member`]),
//! never from the request's role grants.
//!
//! **Credentials.** Join and watch take a cookie session only
//! ([`CredentialGate::SESSION_ONLY`], the spine's `admit_credentials` gate
//! on its room verbs): a seat hears the line live and a watch sees who is on
//! it, which a leaked API token mustn't reach, though a token can open
//! `/api/ws`. A token gets the spine's `credential_type_required`. Leave,
//! send, state set, and unwatch take any credential, as the spine builds
//! them: each acts only on a seat or watch its own connection holds, which
//! only join and watch grant.
//!
//! The registry is exclusive (a member sits on one line across the
//! instance, the newest join winning; the seat it displaces is told where
//! the member went) and seats at most [`CORD_LINE_MEMBER_MAX`] per line, the
//! full mesh's voice size. The per-connection room limiter stays at the
//! spine's default, in every mode.
//!
//! **Eviction.** Each verb that ends someone's place in a line queues the
//! eviction on its `post_commit_effects` (through
//! [`crate::cord_kinds::CordKinds`]'s hooks) with the spine's
//! [`queue_room_evict`], a revocation: it runs once the change commits, and
//! also when the commit step fails, since that commit may have landed, while a
//! rollback drops it. Remove, leave, and ban evict each actor they took out of
//! the cord from the cord's scope (seats, joins in flight, and watches), each
//! ended `evicted`; a space delete closes the space's room. A change to who
//! sees a restricted line (it's restricted, someone is taken off its list,
//! or an unlisted steward is demoted to member) ends each one who lost it on
//! that line alone (`RoomEvictTarget::ActorInRoom`), as `access_ended`: they
//! stay in the cord, and its push room keeps them. Any other role change
//! evicts no one. Evicting for a change that didn't land ends the member's
//! call or watch as a removal would (the client doesn't rejoin, and says
//! why); they join again by hand, and the authorizer reads afresh. That is
//! rare and recoverable, where missing one that landed would leak the line.
//! The join and eviction race closes in the spine's two-phase join: an
//! eviction either commits before the authorizer reads, which then denies, or
//! reaches the join in flight.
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
    DEFAULT_ROOM_RATE_LIMIT, IceEnv, RoomAuthorize, RoomAuthorizeInput, RoomJoinExtra,
    RoomRateLimiter, RoomSpecSetError, RoomSpecSetOptions, RoomVerdict, build_room_spec_set,
    queue_room_evict,
};
use fuz_actions::{ActionSpec, PostCommitEffects};
use fuz_auth::CredentialGate;
use fuz_db::ActionDb;
use fuz_http::{JsonrpcError, internal_error_with_source};
use fuz_realtime::{
    ConnectionRegistry, RoomEvictReason, RoomEvictTarget, RoomId, RoomRegistry, RoomRegistryOptions,
};
use uuid::Uuid;

use crate::cord_rooms::cord_room_scope;
use crate::cord_space_queries::query_cord_line_cord_for_member;

/// The most members a line seats: the full mesh's voice size, where every
/// member holds a peer connection to every other. The TS twin is
/// `CORD_LINE_MEMBER_MAX` in `cord_action_specs.ts`.
pub const CORD_LINE_MEMBER_MAX: usize = 8;

/// The room key of the line `space_id`: the space's id as the wire writes
/// it.
#[must_use]
pub fn cord_line_room_id(space_id: Uuid) -> RoomId {
    RoomId::from_uuid(space_id)
}

/// The lines' room state, built once over the WebSocket endpoint's
/// connection registry and held by [`crate::cord_kinds::CordKinds`] when
/// lines are mounted.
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
    /// `extra`, join and watch taking a cookie session only (module doc).
    ///
    /// # Errors
    ///
    /// [`RoomSpecSetError`] when the limiter can't cover a request the
    /// registry's bounds admit (a build defect).
    pub fn action_specs(&self) -> Result<Vec<ActionSpec>, RoomSpecSetError> {
        build_room_spec_set(RoomSpecSetOptions {
            registry: Arc::clone(&self.registry),
            authorizer: Arc::new(CordLineAuthorize),
            limiter: Some(Arc::clone(&self.limiter)),
            join_extra: Some(Arc::clone(&self.join_extra)),
            admit_credentials: CredentialGate::SESSION_ONLY,
        })
    }
}

/// Evict each of `actor_ids` from the cord `cord_id`'s lines once the
/// request's transaction commits, or its commit step fails (module doc):
/// their seats, joins in flight, and watches admitted under the cord.
pub(crate) fn queue_cord_line_evictions(
    effects: &PostCommitEffects,
    registry: &Arc<RoomRegistry>,
    cord_id: Uuid,
    actor_ids: &[Uuid],
) {
    for actor_id in actor_ids {
        queue_room_evict(
            effects,
            registry,
            RoomEvictTarget::ActorInScope {
                actor_id: *actor_id,
                scope: cord_room_scope(cord_id),
            },
            RoomEvictReason::Evicted,
        );
    }
}

/// End each of `actor_ids`' seat, join in flight, and watch on the line
/// `space_id` once the request's transaction commits, or its commit step
/// fails (module doc): they're still in the cord but may no longer see the
/// line, so each ends with `access_ended`, not `evicted`, and the cord's own
/// push room keeps them.
pub(crate) fn queue_cord_line_access_ended(
    effects: &PostCommitEffects,
    registry: &Arc<RoomRegistry>,
    space_id: Uuid,
    actor_ids: &[Uuid],
) {
    for actor_id in actor_ids {
        queue_room_evict(
            effects,
            registry,
            RoomEvictTarget::ActorInRoom {
                actor_id: *actor_id,
                room_id: cord_line_room_id(space_id),
            },
            RoomEvictReason::AccessEnded,
        );
    }
}

/// Close the line `space_id`'s room once the request's transaction commits,
/// or its commit step fails (module doc): every seat, join in flight, and
/// watch on it.
pub(crate) fn queue_cord_line_close(
    effects: &PostCommitEffects,
    registry: &Arc<RoomRegistry>,
    space_id: Uuid,
) {
    queue_room_evict(
        effects,
        registry,
        RoomEvictTarget::Room(cord_line_room_id(space_id)),
        RoomEvictReason::RoomClosed,
    );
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
            // a canonical space id only, so a space has one room key
            let Some(space_id) = input.room_id.to_uuid() else {
                return Ok(RoomVerdict::Deny);
            };
            let cord_id = fuz_db::action_db_dispatch!(db, client => {
                query_cord_line_cord_for_member(client, space_id, input.actor_id).await
            })
            .map_err(|e| internal_error_with_source("cord line authorizer", &e))?;
            Ok(
                cord_id.map_or(RoomVerdict::Deny, |cord_id| RoomVerdict::Allow {
                    scope: Some(cord_room_scope(cord_id)),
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
        assert_eq!(room_id.to_uuid(), Some(space_id));
        for other in [
            "01234567-89AB-4CDE-8F01-23456789ABCD",
            "0123456789ab4cde8f0123456789abcd",
            "{01234567-89ab-4cde-8f01-23456789abcd}",
            "urn:uuid:01234567-89ab-4cde-8f01-23456789abcd",
            "a-line",
        ] {
            let room_id = RoomId::parse(other).expect("a room id");
            assert_eq!(room_id.to_uuid(), None, "{other}");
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
            let gate = if matches!(spec.method, "room_join" | "room_watch") {
                CredentialGate::SESSION_ONLY
            } else {
                CredentialGate::Any
            };
            assert_eq!(spec.auth, AuthSpec::authenticated(gate), "{}", spec.method);
        }
    }
}
