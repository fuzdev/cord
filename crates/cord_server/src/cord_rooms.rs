//! A cord's presence set: what the server pushes to a cord's members (a
//! chat message written, edited, or deleted, a reaction, its spaces changed)
//! and who's online there, whatever kinds are mounted.
//!
//! [`CordRooms`] sits on [`crate::app::CordApp`] beside the kinds
//! ([`crate::cord_kinds`]): one [`PresenceRegistry`] over the backend's
//! WebSocket registry, a set per cord. A cord's set key is its id in the
//! wire's lowercase hyphenated form ([`cord_presence_set_id`]), and each watch
//! and hold in it is admitted under the cord as its scope
//! ([`cord_room_scope`]), the scope a line's seats and watches take too, so an
//! eviction from the cord's scope reaches both registries alike.
//!
//! **Subscriptions are watches.** A tab hears a cord through the spine's
//! `presence_watch` (`{set_ids}`, WebSocket-only), which holds a watch per
//! cord on the tab's connection: a watcher hears what the server publishes to
//! the set ([`PresenceRegistry::publish`]) and who is present there, and no
//! one sees the watch, so subscribing tells no member anything. The spine
//! owns the verbs ([`build_presence_spec_set`]: `presence_watch`,
//! `presence_unwatch`, `presence_hold`, `presence_release`); cord supplies
//! the authorizer, [`CordPresenceAuthorize`], which reads in one query
//! which of the named cords the caller may watch or hold, inside the
//! registry's reserve window. A watch admits a live member of a live cord
//! ([`query_cord_ids_for_member`]: a live grant on a live actor and account);
//! anything else, a set id that isn't a canonical cord id included, is simply
//! absent from the answer (the IDOR mask). A removal that commits before the
//! read is seen, and one that commits after it reaches the watch in flight
//! (the spine's two phases). A watch answers each cord's snapshot, the
//! actors present as of its `seq`, so a tab has the roster from the start and
//! drops the events at or below it.
//!
//! **Credentials and budgets.** Watch and hold take a cookie session only
//! ([`CredentialGate::SESSION_ONLY`]): a watch hears every chat message
//! written in the cord, and a hold shows the member to the cord in their own
//! name, which a leaked API token mustn't reach, though a token can open
//! `/api/ws`. Each charges the per-account budget once per call however many
//! cords it names, for its one read. Unwatch and release take any credential
//! and no budget: they act only on what the connection's own watch or hold
//! granted. A call names at most [`CORD_SUBSCRIBE_CORD_IDS_MAX`] cords,
//! repeats included (`presence_set_ids_too_many` past it), and a connection
//! holds at most [`CORD_SUBSCRIPTION_MAX`] watches and as many holds. A batch
//! the connection's watches or holds can't all take is refused whole
//! (`presence_watch_limit`, `presence_hold_limit`), a cord it already watches
//! or holds counting nothing.
//!
//! **Exact audience after a removal.** The registry orders a publish against
//! an eviction *call*, not against the commits behind them: a message that
//! commits after a removal, but publishes before that removal's post-commit
//! eviction runs, would still reach the removed member. So each cord has an
//! in-process read-write lock here, the **cord guard**. Every verb that takes
//! someone out of a cord (remove, leave, ban) acquires the cord's guard for
//! writing inside its transaction, after every database lock it takes, and
//! moves it into its post-commit effect, which evicts the members it took out
//! from the cord's scope and only then drops it
//! (`CordRooms::queue_members_left`; the spine's `queue_presence_evict`
//! can't carry the guard, so the effect is cord's own). The effect is a
//! revocation ([`PostCommitEffects::push_revocation`]): a commit step that
//! fails runs it too, since that commit may have landed the removal, so the
//! eviction runs and the guard drops either way; a rollback drops the effect
//! and the guard with it, evicting nothing. Evicting for a removal that
//! didn't land ends the member's subscription as a removal would: the client
//! drops the cord from the rail and doesn't resubscribe, and the cord comes
//! back on reload or on the home page, the membership read afresh. That is
//! rare and recoverable, where missing one that landed would leak the cord's
//! messages. Every publish takes the cord's guard for reading around the
//! publish call alone (`CordRooms::queue_publish`), after its own commit. A
//! message whose commit follows the removal's commit therefore publishes
//! after the eviction, never reaching the removed member: the removal held
//! the guard before it committed. A message that committed before the
//! removal and publishes after the eviction reaches everyone still in the
//! cord.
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
//! (`dispatch_in_tx` releases it before settling the effects). A publisher
//! holds the guard only across the registry's non-blocking publish, with no
//! database client in hand.
//!
//! **Restricted spaces.** One presence set per cord stays the audience for
//! every space, and a push about a restricted space narrows it: a chat write
//! in one reads its viewers in its own transaction, under the space's counter
//! lock (`crate::cord_space_queries::query_cord_space_audience`), and its
//! publish reaches only the watches admitted as those actors
//! ([`CordRooms::publish_to`], over the registry's `publish_to_actors`). A
//! change to who sees the space takes that counter `FOR UPDATE` before it
//! writes (`crate::cord_kinds::CordKinds::lock_space_audience`), so a message
//! committed after the change reads the audience after it: someone the change
//! closed the space to hears nothing written there after it, while their
//! subscription to the cord, and everything else it carries, stays. A message
//! committed before the change may publish after it, to the audience it read,
//! which saw it legitimately. The filter is by actor, and a connection is one
//! account's: another actor of the same account on that socket hears what
//! the filter lets through, so visibility is per person in effect, as bans
//! treat an account's actors. A space's visibility change never ends a cord
//! subscription (`access_ended` ends a line's seat or watch, never a cord's
//! watch): the client reads any end of a cord's watch as removal from the
//! cord. A nameless `cord_spaces_changed` (`{cord_id}`) goes to the whole set
//! after any change to the cord's spaces or to who sees them, so a client
//! refetches its spaces and unread counts.
//!
//! **What the guard covers.** It orders cord's own removal verbs against the
//! publishes, and nothing else. An account soft-delete or purge (the spine's)
//! closes the account's sockets after its commit, without the guard, so a
//! message that commits between the two can still reach them. That is
//! residual, as it is for a line's seats and watches. The guard is in
//! memory, one per process, as the sets are: a restart empties both. A
//! change to who sees a space needs no guard: its exactness is the counter's
//! (§Restricted spaces).
//!
//! **The roster.** A cord's set also says who's online there: a member who
//! chose to be seen in the cord (`crate::cord_presence_queries`: a per-cord
//! override, else a global flag, hidden by default) holds the set from each
//! tab (`presence_hold`), and is present while any tab holds it, so every
//! watch of the set hears `presence_joined` on the member's first hold and
//! `presence_left` on the end of their last, and nothing in between: the
//! cord learns who's online, never how many tabs anyone has, nor where they
//! are. A hold admits a live member of a live cord shown there
//! ([`query_cord_roster_cord_ids`], inside the reserve window); anything else
//! is absent from the answer (the IDOR mask), as is a cord whose set has
//! [`CORD_ROSTER_MEMBER_MAX`] people present already, or one an eviction
//! reached in flight. A cord the connection already holds as that actor is
//! answered held with no new hold and no read (the registry's `holds`), so a
//! repeated hold tells the set nothing. It charges the per-account budget
//! once per call, for its read, and takes no per-connection room limiter: a
//! new hold is at most one event, once per cord the caller is shown in until
//! its hold ends. `presence_release` ends this connection's own holds.
//!
//! **Hiding is exact.** After a set, the actor holds nothing in any cord its
//! setting hides: every `cord_presence_set` queues, after commit, a
//! withdrawal of that actor's holds on every connection in each of its cords
//! it leaves hidden, shown before or not
//! ([`queue_presence_withdraw`], each connection told `presence_hold_lost`
//! `withdrawn`, the set one `presence_left`), which also refuses its holds in
//! flight there and leaves its watches, so the cord's stream never ends for a
//! presence change. The set reads the actor's cords after locking the actor's
//! `cord_presence` row, and the hold's read takes that row `FOR KEY SHARE`
//! ([`query_cord_roster_cord_ids`]). A read that takes the row first makes
//! the set wait, so the set's read counts every cord this one saw, a cord
//! joined by an accept meanwhile included. A read that meets the set's lock
//! waits it out and reads the flag as the set left it, but the overrides as
//! of its own start, which can hold the actor in a cord the racing set hides
//! by an override; that cord is one the set leaves hidden, so its withdrawal
//! reaches the hold in flight or admitted either way. One that turns the
//! actor shown publishes `cord_presence_changed` (`{cord_id}`) to the actor's
//! own subscriptions of the cord, so its tabs hold it. Removal, leave, and
//! ban reach the holds too: they're admitted under the cord's scope, which
//! those evictions target.

use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroUsize;
use std::sync::{Arc, Mutex, PoisonError};

use futures::future::BoxFuture;
use fuz_actions::presence::{
    PresenceAccess, PresenceAuthorize, PresenceAuthorizeInput, PresenceSpecSetOptions,
    PresenceVerdict, build_presence_spec_set, queue_presence_withdraw,
};
use fuz_actions::{ActionSpec, PostCommitEffects};
use fuz_auth::CredentialGate;
use fuz_db::ActionDb;
use fuz_http::{JsonrpcError, internal_error_with_source};
use fuz_realtime::{
    ConnectionRegistry, EvictReason, PresenceEvictTarget, PresencePublishError, PresenceRegistry,
    PresenceRegistryOptions, PresenceSetId, RealtimeScope,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::{OwnedRwLockWriteGuard, RwLock};
use uuid::Uuid;

use crate::cord_kinds::CordKinds;
use crate::cord_member_queries::query_cord_ids_for_member;
use crate::cord_presence_queries::query_cord_roster_cord_ids;

/// The most cords one connection watches at once, and the most it holds:
/// its cap of watches, and of holds, in the cords' presence sets. The TS
/// twin is `CORD_SUBSCRIPTION_MAX` in `cord_action_specs.ts`.
pub const CORD_SUBSCRIPTION_MAX: usize = 256;

/// The most cords one presence verb names, repeats included, at most
/// [`CORD_SUBSCRIPTION_MAX`], so a tab's whole rail fits one call. The TS
/// twin is `CORD_SUBSCRIBE_CORD_IDS_MAX`.
pub const CORD_SUBSCRIBE_CORD_IDS_MAX: usize = 256;

const _: () = assert!(CORD_SUBSCRIBE_CORD_IDS_MAX <= CORD_SUBSCRIPTION_MAX);

/// The most people present in one cord's set at once.
///
/// Actors, not tabs, since a member's tabs are one presence. A hold that
/// would add one more holds nothing in that cord; a further tab of someone
/// present is never refused by it. The TS twin is `CORD_ROSTER_MEMBER_MAX`.
pub const CORD_ROSTER_MEMBER_MAX: usize = 512;

/// The notification telling an actor's tabs to hold a cord's set.
///
/// A `cord_presence_set` that turns its actor shown in a cord pushes it,
/// `{cord_id}`, to that actor's subscriptions of the cord. The TS twin is
/// `cord_presence_changed_action_spec`.
pub const CORD_PRESENCE_CHANGED_METHOD: &str = "cord_presence_changed";

/// The scope a cord's watches and holds, and a line's seats and watches,
/// are admitted under: the cord's id, which the membership evictions target.
#[must_use]
pub fn cord_room_scope(cord_id: Uuid) -> RealtimeScope {
    RealtimeScope::new(cord_id.to_string())
}

/// The presence set of the cord `cord_id`: the cord's id as the wire writes
/// it.
#[must_use]
pub fn cord_presence_set_id(cord_id: Uuid) -> PresenceSetId {
    PresenceSetId::from_uuid(cord_id)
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

/// The cords' presence sets and their guards (module doc).
///
/// Every field is an `Arc`, so `Clone` is cheap.
#[derive(Clone, Debug)]
pub struct CordRooms {
    /// Every cord's presence set; its watches and holds capped at
    /// [`CORD_SUBSCRIPTION_MAX`] per connection and its people present at
    /// [`CORD_ROSTER_MEMBER_MAX`] per cord.
    pub registry: Arc<PresenceRegistry>,
    guards: Arc<CordGuards>,
}

impl CordRooms {
    /// The cords' sets over `connections`, the registry `/api/ws` serves.
    #[must_use]
    pub fn new(connections: Arc<ConnectionRegistry>) -> Self {
        Self {
            registry: Arc::new(PresenceRegistry::new(
                connections,
                PresenceRegistryOptions {
                    max_present_per_set: NonZeroUsize::new(CORD_ROSTER_MEMBER_MAX)
                        .unwrap_or(NonZeroUsize::MIN),
                    max_watches_per_connection: CORD_SUBSCRIPTION_MAX,
                    max_holds_per_connection: CORD_SUBSCRIPTION_MAX,
                },
            )),
            guards: Arc::default(),
        }
    }

    /// The cords' sets over a registry no socket serves: for tests that need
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

    /// Publish `method` with `params` to the cord `cord_id`'s set, under the
    /// cord's guard held for reading: once a removal holds it, this waits for
    /// that removal's eviction (module doc). Answers how many connections
    /// took the frame.
    ///
    /// # Errors
    ///
    /// [`PresencePublishError`] when `method` takes one of the spine's
    /// reserved prefixes or `params` don't serialize (build defects).
    pub async fn publish(
        &self,
        cord_id: Uuid,
        method: &str,
        params: &(impl Serialize + Sync),
    ) -> Result<usize, PresencePublishError> {
        self.publish_to(cord_id, None, method, params).await
    }

    /// [`Self::publish`] narrowed to `audience`, when given: only the
    /// watches admitted as one of those actors hear it (the registry's
    /// `publish_to_actors`), so a push about a restricted space reaches its
    /// viewers alone (module doc §Restricted spaces). `None` is the whole
    /// set.
    ///
    /// # Errors
    ///
    /// As [`Self::publish`].
    pub async fn publish_to(
        &self,
        cord_id: Uuid,
        audience: Option<&HashSet<Uuid>>,
        method: &str,
        params: &(impl Serialize + Sync),
    ) -> Result<usize, PresencePublishError> {
        let guard = self.guards.of(cord_id);
        let _read = guard.read().await;
        let set_id = cord_presence_set_id(cord_id);
        audience.map_or_else(
            || self.registry.publish(&set_id, method, params),
            |actor_ids| {
                self.registry
                    .publish_to_actors(&set_id, actor_ids, method, params)
            },
        )
    }

    /// Once the request's transaction commits, publish `method` with
    /// `params` to the cord `cord_id`'s set ([`Self::publish`]); a rollback
    /// publishes nothing. A failed publish is logged: the write it announces
    /// has committed.
    pub(crate) fn queue_publish(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        method: &'static str,
        params: Value,
    ) {
        self.queue_publish_to(effects, cord_id, None, method, params);
    }

    /// [`Self::queue_publish`] narrowed to `audience`, when given
    /// ([`Self::publish_to`]): the audience its write read in its
    /// transaction.
    pub(crate) fn queue_publish_to(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        audience: Option<Vec<Uuid>>,
        method: &'static str,
        params: Value,
    ) {
        let rooms = self.clone();
        let audience: Option<HashSet<Uuid>> = audience.map(|ids| ids.into_iter().collect());
        effects.push_fn(move || async move {
            if let Err(e) = rooms
                .publish_to(cord_id, audience.as_ref(), method, &params)
                .await
            {
                tracing::error!(
                    error = %fuz_sys::cli::format_error_chain(&e),
                    method,
                    %cord_id,
                    "cord publish failed"
                );
            }
        });
    }

    /// Tell everything that holds a member of the cord `cord_id` in memory
    /// that `actor_ids` left it: hold the cord's guard
    /// ([`Self::hold_for_removal`]), then, once the request's transaction
    /// commits or its commit step fails, evict each actor's watches and holds
    /// from the cord's set and only then drop the guard, a revocation a
    /// rollback drops, guard and all; and the mounted kinds' own evictions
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
        effects.push_revocation(move || {
            // evict, then drop: on a multi-threaded runtime a publish waiting for
            // the guard runs the moment it drops, and must find the member gone.
            // No test can see this order inside one sync call; keep it.
            evict_from_cord(&registry, cord_id, &actors);
            drop(guard);
        });
        kinds.queue_members_left(effects, cord_id, actor_ids);
    }

    /// Once the request's transaction commits (or its commit step fails),
    /// withdraw the actor `actor_id`'s holds of each of `cord_ids`' sets on
    /// every connection, and refuse its holds in flight there, keeping its
    /// watches: every cord a `cord_presence_set` leaves it hidden in (module
    /// doc §The roster), one revocation per cord. A failed commit step that
    /// may have landed the set runs them too; each connection that lost a
    /// hold hears `presence_hold_lost` (`withdrawn`), and the set one
    /// `presence_left`. A cord with no hold of the actor tells no one
    /// anything.
    pub fn queue_roster_hidden(
        &self,
        effects: &PostCommitEffects,
        actor_id: Uuid,
        cord_ids: &[Uuid],
    ) {
        for cord_id in cord_ids {
            queue_presence_withdraw(
                effects,
                &self.registry,
                actor_id,
                cord_presence_set_id(*cord_id),
            );
        }
    }

    /// Once the request's transaction commits, tell the actor `actor_id`'s
    /// subscriptions of each of `cord_ids` `cord_presence_changed`
    /// (`{cord_id}`), so its tabs hold the set there: a `cord_presence_set`
    /// that turned it shown (module doc §The roster).
    pub fn queue_roster_shown(
        &self,
        effects: &PostCommitEffects,
        actor_id: Uuid,
        cord_ids: &[Uuid],
    ) {
        for cord_id in cord_ids {
            self.queue_publish_to(
                effects,
                *cord_id,
                Some(vec![actor_id]),
                CORD_PRESENCE_CHANGED_METHOD,
                json!({ "cord_id": cord_id }),
            );
        }
    }

    /// The spine's presence verbs over these sets, decided by
    /// [`CordPresenceAuthorize`], watch and hold taking a cookie session only
    /// (module doc).
    #[must_use]
    pub fn action_specs(&self) -> Vec<ActionSpec> {
        build_presence_spec_set(PresenceSpecSetOptions {
            registry: Arc::clone(&self.registry),
            authorizer: Arc::new(CordPresenceAuthorize),
            admit_credentials: CredentialGate::SESSION_ONLY,
            max_set_ids_per_request: NonZeroUsize::new(CORD_SUBSCRIBE_CORD_IDS_MAX)
                .unwrap_or(NonZeroUsize::MIN),
        })
    }
}

/// The cords' [`PresenceAuthorize`], one read for the batch.
///
/// A watch allows each cord the caller is a live member of; a hold, each
/// such cord where the caller is shown, too. Either is admitted under the
/// cord's scope, under the registry's cap. Any other cord, and any key that
/// isn't a canonical cord id (uppercase, braced, or unhyphenated text names
/// no cord, so a cord has one set), is [`PresenceVerdict::Deny`] (module
/// doc).
#[derive(Debug, Clone, Copy, Default)]
pub struct CordPresenceAuthorize;

impl PresenceAuthorize for CordPresenceAuthorize {
    fn authorize<'a>(
        &'a self,
        input: &'a PresenceAuthorizeInput<'a>,
        db: &'a ActionDb<'a>,
    ) -> BoxFuture<'a, Result<Vec<PresenceVerdict>, JsonrpcError>> {
        Box::pin(async move {
            let cord_ids: Vec<Option<Uuid>> =
                input.set_ids.iter().map(PresenceSetId::to_uuid).collect();
            let named: Vec<Uuid> = cord_ids.iter().flatten().copied().collect();
            let allowed: HashSet<Uuid> = match input.access {
                PresenceAccess::Watch => fuz_db::action_db_dispatch!(db, client => {
                    query_cord_ids_for_member(client, &named, input.actor_id).await
                }),
                PresenceAccess::Hold => fuz_db::action_db_dispatch!(db, client => {
                    query_cord_roster_cord_ids(client, &named, input.actor_id).await
                }),
            }
            .map_err(|e| internal_error_with_source("cord presence authorizer", &e))?
            .into_iter()
            .collect();
            Ok(cord_ids
                .into_iter()
                .map(|cord_id| match cord_id {
                    Some(cord_id) if allowed.contains(&cord_id) => PresenceVerdict::Allow {
                        scope: Some(cord_room_scope(cord_id)),
                        // the registry's cap, CORD_ROSTER_MEMBER_MAX
                        max_present: None,
                    },
                    _ => PresenceVerdict::Deny,
                })
                .collect())
        })
    }
}

/// Evict each of `actor_ids` from the cord `cord_id`'s set: the watches and
/// holds admitted under the cord's scope, and those in flight.
fn evict_from_cord(registry: &PresenceRegistry, cord_id: Uuid, actor_ids: &[Uuid]) {
    for actor_id in actor_ids {
        registry.evict(
            &PresenceEvictTarget::ActorInScope {
                actor_id: *actor_id,
                scope: cord_room_scope(cord_id),
            },
            EvictReason::Removed,
        );
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use fuz_auth::{AuthSpec, RateLimitClass};
    use fuz_realtime::{ConnectionIdentity, SignalToken, connection_channel};

    use super::*;

    #[test]
    fn the_specs_are_the_spines_presence_verbs_with_cords_gates() {
        let specs = CordRooms::detached().action_specs();
        let methods: Vec<&str> = specs.iter().map(|spec| spec.method).collect();
        assert_eq!(
            methods,
            [
                "presence_watch",
                "presence_unwatch",
                "presence_hold",
                "presence_release"
            ]
        );
        let [watch, unwatch, hold, release] = specs.as_slice() else {
            panic!("four specs");
        };
        for spec in [watch, unwatch, hold, release] {
            assert!(spec.ws_only, "{}", spec.method);
            assert!(!spec.side_effects, "{}", spec.method);
        }
        // the verbs that admit take a cookie session and the account budget
        for spec in [watch, hold] {
            assert_eq!(
                spec.auth,
                AuthSpec::authenticated(CredentialGate::SESSION_ONLY)
            );
            assert_eq!(spec.rate_limit, Some(RateLimitClass::Account));
        }
        // the ones that end only this connection's own take anything, free
        for spec in [unwatch, release] {
            assert_eq!(spec.auth, AuthSpec::authenticated(CredentialGate::Any));
            assert_eq!(spec.rate_limit, None);
        }
    }

    #[test]
    fn the_registry_is_capped() {
        let rooms = CordRooms::detached();
        let options = rooms.registry.options();
        assert_eq!(options.max_watches_per_connection, CORD_SUBSCRIPTION_MAX);
        assert_eq!(options.max_holds_per_connection, CORD_SUBSCRIPTION_MAX);
        assert_eq!(options.max_present_per_set.get(), CORD_ROSTER_MEMBER_MAX);
    }

    #[test]
    fn a_cord_has_one_set_key() {
        let cord_id = Uuid::from_u128(0x0123_4567_89ab_4cde_8f01_2345_6789_abcd);
        let set_id = cord_presence_set_id(cord_id);
        assert_eq!(set_id.as_str(), "01234567-89ab-4cde-8f01-23456789abcd");
        assert_eq!(set_id.to_uuid(), Some(cord_id));
        assert_eq!(cord_room_scope(cord_id).as_str(), set_id.as_str());
        // the authorizer reads a cord only from the canonical form
        for other in [
            "01234567-89AB-4CDE-8F01-23456789ABCD",
            "0123456789ab4cde8f0123456789abcd",
            "{01234567-89ab-4cde-8f01-23456789abcd}",
            "urn:uuid:01234567-89ab-4cde-8f01-23456789abcd",
            "a-cord",
        ] {
            let set_id = PresenceSetId::parse(other).expect("a set id");
            assert_eq!(set_id.to_uuid(), None, "{other}");
        }
    }

    /// A fresh connection on `connections` and the channel its frames land
    /// on.
    fn connect(
        connections: &ConnectionRegistry,
    ) -> (fuz_realtime::ConnectionId, fuz_realtime::ConnectionReceiver) {
        let (sender, receiver) = connection_channel(1 << 20);
        let connection =
            connections.add_connection(sender, ConnectionIdentity::default(), SignalToken::new());
        (connection.id, receiver)
    }

    /// A watcher of the cord's set over a fresh connection, admitted under
    /// the cord's scope, and the channel its frames land on.
    fn watch(
        rooms: &CordRooms,
        connections: &ConnectionRegistry,
        actor_id: Uuid,
        cord_id: Uuid,
    ) -> fuz_realtime::ConnectionReceiver {
        let (connection_id, receiver) = connect(connections);
        let pending = rooms
            .registry
            .reserve_watches(connection_id, actor_id, vec![cord_presence_set_id(cord_id)])
            .expect("reserved");
        let admitted = rooms
            .registry
            .admit_watches(
                pending
                    .into_iter()
                    .map(|watch| (watch, Some(cord_room_scope(cord_id))))
                    .collect(),
            )
            .expect("watching");
        assert!(admitted[0].is_some(), "watching");
        receiver
    }

    /// A hold of `actor_id` on a fresh connection in `cord_id`'s set,
    /// admitted under the cord's scope, and the channel its frames land on.
    fn hold(
        rooms: &CordRooms,
        connections: &ConnectionRegistry,
        actor_id: Uuid,
        cord_id: Uuid,
    ) -> fuz_realtime::ConnectionReceiver {
        let (connection_id, receiver) = connect(connections);
        let pending = rooms
            .registry
            .reserve_holds(connection_id, actor_id, vec![cord_presence_set_id(cord_id)])
            .expect("reserved");
        let admitted = rooms
            .registry
            .admit_holds(
                pending
                    .into_iter()
                    .map(|hold| {
                        (
                            hold,
                            fuz_realtime::PresenceHoldAdmit {
                                scope: Some(cord_room_scope(cord_id)),
                                max_present: None,
                            },
                        )
                    })
                    .collect(),
            )
            .expect("held");
        assert!(admitted[0].is_some(), "held");
        receiver
    }

    /// The frames waiting on `receiver`, parsed.
    fn frames(receiver: &mut fuz_realtime::ConnectionReceiver) -> Vec<Value> {
        let mut frames = Vec::new();
        while let Ok(frame) = receiver.try_recv() {
            frames.push(serde_json::from_str(frame.as_str()).expect("a JSON frame"));
        }
        frames
    }

    /// The frames waiting on `receiver`, by method.
    fn methods(receiver: &mut fuz_realtime::ConnectionReceiver) -> Vec<String> {
        frames(receiver)
            .into_iter()
            .map(|frame| frame["method"].as_str().unwrap_or_default().to_owned())
            .collect()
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
        assert_eq!(methods(&mut gone_rx), ["presence_watch_ended"]);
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
        assert_eq!(methods(&mut rx), ["presence_watch_ended"]);
    }

    /// A removal whose commit step fails may have landed: its revocations
    /// run (`PostCommitEffects::run_revocations`), so the member's watch and
    /// hold of the cord's set and their seat on its line all end, the guard
    /// held until the set's eviction has run and dropped after, while a
    /// publish queued beside them never goes out.
    #[tokio::test]
    async fn a_failed_commit_step_evicts_and_drops_the_guard() {
        let connections = Arc::new(ConnectionRegistry::new());
        let rooms = CordRooms::new(Arc::clone(&connections));
        let kinds = CordKinds::new(
            crate::cord_space_queries::CordKindMounts {
                line: true,
                chat: false,
            },
            Arc::clone(&connections),
            fuz_actions::room::IceEnv::default(),
            &rooms,
        );
        let lines = kinds.line.as_ref().expect("lines mounted");
        let (cord_id, space_id) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let (gone, stays) = (Uuid::from_u128(3), Uuid::from_u128(4));
        let mut watch_rx = watch(&rooms, &connections, gone, cord_id);
        let mut hold_rx = hold(&rooms, &connections, gone, cord_id);
        let mut stays_rx = watch(&rooms, &connections, stays, cord_id);
        let (seat_connection, mut seat_rx) = connect(&connections);
        let pending = lines
            .registry
            .reserve_seat(fuz_realtime::RoomSeatRequest {
                connection_id: seat_connection,
                actor_id: gone,
                room_id: crate::cord_lines::cord_line_room_id(space_id),
                rejoin_of: None,
            })
            .expect("reserved");
        lines
            .registry
            .admit_seat(
                pending,
                fuz_realtime::RoomSeatAdmit {
                    scope: Some(cord_room_scope(cord_id)),
                    ..fuz_realtime::RoomSeatAdmit::default()
                },
            )
            .expect("seated");
        // the joins' own frames aren't the eviction's
        methods(&mut seat_rx);
        methods(&mut watch_rx);
        methods(&mut stays_rx);

        let effects = PostCommitEffects::new(Arc::default());
        rooms
            .queue_members_left(&effects, &kinds, cord_id, &[gone])
            .await;
        rooms.queue_publish(&effects, cord_id, "cord_test_event", json!({}));
        assert_eq!(rooms.guards.len(), 1);
        // the cord set's revocation and the line's, never the publish
        assert_eq!(effects.run_revocations(), 2);
        assert!(effects.is_empty());
        assert_eq!(rooms.guards.len(), 0, "the guard dropped");
        assert_eq!(methods(&mut watch_rx), ["presence_watch_ended"]);
        assert_eq!(methods(&mut hold_rx), ["presence_hold_lost"]);
        assert_eq!(methods(&mut seat_rx), ["room_seat_lost"]);
        // the member who stays hears them leave, and nothing published
        assert_eq!(methods(&mut stays_rx), ["presence_left"]);
    }

    /// A presence set whose commit step fails may have landed: its
    /// revocations run, so the holds in the cord it hid end, `withdrawn`,
    /// while the push for the cord it showed, an ordinary effect, never goes
    /// out.
    #[tokio::test]
    async fn a_failed_commit_step_withdraws_the_hidden_holds_and_pushes_nothing() {
        let connections = Arc::new(ConnectionRegistry::new());
        let rooms = CordRooms::new(Arc::clone(&connections));
        let (hidden, shown) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let actor = Uuid::from_u128(3);
        let mut hold_rx = hold(&rooms, &connections, actor, hidden);
        let mut hidden_rx = watch(&rooms, &connections, actor, hidden);
        let mut watch_rx = watch(&rooms, &connections, actor, shown);

        let effects = PostCommitEffects::new(Arc::default());
        rooms.queue_roster_hidden(&effects, actor, &[hidden]);
        rooms.queue_roster_shown(&effects, actor, &[shown]);
        assert_eq!(effects.run_revocations(), 1);
        assert!(effects.is_empty());
        assert!(
            rooms
                .registry
                .snapshot(&cord_presence_set_id(hidden))
                .is_none_or(|set| set.members.is_empty()),
            "the hold is gone"
        );
        let lost = frames(&mut hold_rx);
        assert_eq!(lost.len(), 1, "{lost:?}");
        assert_eq!(lost[0]["method"], "presence_hold_lost");
        assert_eq!(lost[0]["params"]["reason"], "withdrawn");
        // the watch stays, hearing only that the actor left
        assert_eq!(methods(&mut hidden_rx), ["presence_left"]);
        assert!(
            methods(&mut watch_rx).is_empty(),
            "no cord_presence_changed"
        );
    }

    /// A publish racing a removal waits until the removal's revocation has
    /// run on a failed commit step, so the removed member never hears it.
    #[tokio::test]
    async fn the_guard_outlives_the_eviction_on_a_failed_commit_step() {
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
        let (gone, stays) = (Uuid::from_u128(2), Uuid::from_u128(3));
        let mut gone_rx = watch(&rooms, &connections, gone, cord_id);
        let mut stays_rx = watch(&rooms, &connections, stays, cord_id);
        let effects = PostCommitEffects::new(Arc::default());
        rooms
            .queue_members_left(&effects, &kinds, cord_id, &[gone])
            .await;
        let publishing = tokio::spawn({
            let rooms = rooms.clone();
            async move { rooms.publish(cord_id, "cord_test_event", &json!({})).await }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!publishing.is_finished(), "the removal holds the guard");
        assert_eq!(effects.run_revocations(), 1);
        let sent = publishing.await.expect("joined").expect("published");
        assert_eq!(sent, 1);
        assert_eq!(methods(&mut gone_rx), ["presence_watch_ended"]);
        assert_eq!(methods(&mut stays_rx), ["cord_test_event"]);
    }
}
