//! A cord's presence set: what the server pushes to a cord's members, and
//! who's online there, whatever kinds are mounted.
//!
//! The pushes are a chat message written, edited, or deleted, a reaction, a
//! change to a forum's thread or post, and a change to the cord's spaces.
//!
//! [`CordSets`] sits on [`crate::app::CordApp`] beside the kinds
//! ([`crate::cord_kinds`]): one [`PresenceRegistry`] over the backend's
//! WebSocket registry, a set per cord. A cord's set key is its id in the
//! wire's lowercase hyphenated form ([`cord_presence_set_id`]), and each watch
//! and hold in it is admitted under the cord as its scope
//! ([`cord_scope`]), the scope a line's seats and watches take too, so an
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
//! ([`fuz_auth::CredentialGate::SESSION_ONLY`], the spine's default): a
//! watch hears every chat message and forum post written in the cord, and a
//! hold shows the member to the cord in their own name, which a leaked API
//! token mustn't reach, though a token can open `/api/ws`. Each charges the
//! per-account budget once per call however many cords it names, for its one
//! read. Unwatch and release take any credential and no budget: they act only
//! on what the connection's own watch or hold granted. A call names at most
//! the spine's [`fuz_actions::presence::PRESENCE_SET_IDS_MAX`] cords, repeats
//! included (a plain `invalid_params` past it), and a connection holds at most
//! [`CORD_SUBSCRIPTION_MAX`] watches and as many holds. A batch the
//! connection's watches or holds can't all take is refused whole
//! (`presence_watch_limit`, `presence_hold_limit`), a cord it already watches
//! or holds counting nothing.
//!
//! **Exact audience after a removal.** Every verb that takes someone out of a
//! cord (remove, leave, ban) fences the cord's set through the spine's
//! [`queue_presence_evict`], last in its transaction, after every database
//! lock it takes, and every push to the cord goes out behind that fence
//! ([`queue_presence_publish`]), so a write that commits after a removal never
//! reaches the removed member. The spine's `presence_registry` module doc,
//! "The publish fence", holds the rule and its lock-order argument; the lock
//! two of cord's removals share before fencing is the cord's row, which each
//! takes right after the cord's scope lock, held shared
//! ([`crate::cord_member_queries::query_cord_lock`]), so a second removal of
//! the same cord queues on that row, not on the fence. Evicting for a removal
//! whose commit step failed but didn't land ends the member's subscription as
//! a removal would: the client drops the cord from the rail and doesn't
//! resubscribe, and the cord comes back on reload or on the home page, the
//! membership read afresh. That is rare and recoverable, where missing one
//! that landed would leak the cord's messages.
//!
//! **Restricted spaces.** One presence set per cord stays the audience for
//! every space, and a push about a restricted space narrows it: a chat or
//! forum write in one reads its viewers in its own transaction, under the
//! space's counter lock ([`crate::cord_space_write`]), and its publish
//! reaches only the watches admitted as those actors
//! ([`CordPushAudience`], over the registry's `publish_to_actors`). A change
//! to who sees the space takes that counter `FOR UPDATE` before it writes
//! (`crate::cord_kinds::CordKinds::lock_space_audience`), so a message
//! committed after the change reads the audience after it: someone the change
//! closed the space to hears nothing written there after it, while their
//! subscription to the cord, and everything else it carries, stays. A message
//! committed before the change may publish after it, to the audience it read,
//! which saw it legitimately. The filter is by actor, and a connection is one
//! account's: another actor of the same account on that socket hears what the
//! filter lets through, so visibility is per person in effect, as bans treat
//! an account's actors. A space's visibility change never ends a cord
//! subscription (`access_ended` ends a line's seat or watch, never a cord's
//! watch): the client reads any end of a cord's watch as removal from the
//! cord. A nameless `cord_spaces_changed` (`{cord_id}`) goes to the whole set
//! after any change to the cord's spaces or to who sees them, a flip of an
//! approval switch, or any role that changed, so a client refetches its
//! spaces and unread counts.
//!
//! **What the fence covers.** It orders cord's own removal verbs against
//! cord's publishes, and nothing else (the spine's doc). An account
//! soft-delete or purge (the spine's) closes the account's sockets after its
//! commit, unfenced, so a message that commits between the two can still
//! reach them. That is residual, as it is for a line's seats and watches. A
//! change to who sees a space needs no fence: its exactness is the counter's
//! (§Restricted spaces).
//!
//! **The roster.** A cord's set also says who's online there: a member who
//! chose to be seen in the cord (`crate::cord_presence_queries`: a per-cord
//! override, else a global flag, hidden by default) holds the set from each tab
//! (`presence_hold`), and is present while any tab holds it, so every watch of
//! the set hears `presence_joined` on the member's first hold and
//! `presence_left` on the end of their last, and nothing in between: the cord
//! learns who's online, never how many tabs anyone has, nor whether they're
//! away, nor which space they're in, which could name a restricted line to the
//! whole cord. A hold admits a live member of a live cord shown there
//! ([`query_cord_roster_cord_ids`], inside the reserve window); anything else
//! is absent from the answer (the IDOR mask), as is a cord whose set has
//! [`CORD_ROSTER_MEMBER_MAX`] people present already, or one an eviction
//! reached in flight. A cord the connection already holds as that actor is
//! answered held with no new hold and no read (the registry's `holds`), so a
//! repeated hold tells the set nothing. It charges the per-account budget once
//! per call, for its read, and takes no per-connection room limiter: a new hold
//! is at most one event, once per cord the caller is shown in until its hold
//! ends. `presence_release` ends this connection's own holds.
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
//! own subscriptions of the cord, so its tabs hold it. Two sets of one actor
//! whose effects run out of order (a hide's withdrawal landing after a later
//! show's hold) leave the actor hidden until its tabs hold again: they fail
//! closed.
//!
//! **What else ends a hold.** Removal, leave, and ban reach the holds too:
//! they're admitted under the cord's scope, which those evictions target. An
//! account's soft delete or purge closes its sockets, and the holds with
//! them. An actor soft-deleted alone would keep its holds, as its watches,
//! until its sockets close; no verb does that today.

use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::sync::Arc;

use futures::future::BoxFuture;
use fuz_actions::presence::{
    PRESENCE_SET_IDS_MAX, PresenceAccess, PresenceAuthorize, PresenceAuthorizeInput,
    PresenceEviction, PresenceSpecSetOptions, PresenceVerdict, build_presence_spec_set,
    queue_presence_evict, queue_presence_publish, queue_presence_withdraw,
};
use fuz_actions::{ActionSpec, PostCommitEffects};
use fuz_db::ActionDb;
use fuz_http::{JsonrpcError, internal_error_with_source};
use fuz_realtime::{
    ConnectionRegistry, EvictReason, PresenceEvictTarget, PresenceRegistry,
    PresenceRegistryOptions, PresenceSetId, RealtimeScope,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_kinds::CordKinds;
use crate::cord_member_queries::query_cord_ids_for_member;
use crate::cord_presence_queries::query_cord_roster_cord_ids;

/// The most cords one connection watches at once, and the most it holds:
/// its cap of watches, and of holds, in the cords' presence sets. The TS
/// twin is `CORD_SUBSCRIPTION_MAX` in `cord_action_specs.ts`.
pub const CORD_SUBSCRIPTION_MAX: usize = 256;

// a tab's whole rail fits one presence call
const _: () = assert!(PRESENCE_SET_IDS_MAX >= CORD_SUBSCRIPTION_MAX);

/// The most people present in one cord's set at once.
///
/// Actors, not tabs, since a member's tabs are one presence. A hold that
/// would add one more holds nothing in that cord; a further tab of someone
/// present is never refused by it. The TS twin is `CORD_ROSTER_MEMBER_MAX`.
pub const CORD_ROSTER_MEMBER_MAX: NonZeroUsize = NonZeroUsize::new(512).unwrap();

/// The notification telling an actor's tabs to hold a cord's set.
///
/// A `cord_presence_set` that turns its actor shown in a cord pushes it,
/// `{cord_id}`, to that actor's subscriptions of the cord. The TS twin is
/// `cord_presence_changed_action_spec`.
pub const CORD_PRESENCE_CHANGED_METHOD: &str = "cord_presence_changed";

/// The scope a cord's watches and holds, and a line's seats and watches,
/// are admitted under: the cord's id, which the membership evictions target.
#[must_use]
pub fn cord_scope(cord_id: Uuid) -> RealtimeScope {
    RealtimeScope::new(cord_id.to_string())
}

/// The presence set of the cord `cord_id`: the cord's id as the wire writes
/// it.
#[must_use]
pub fn cord_presence_set_id(cord_id: Uuid) -> PresenceSetId {
    PresenceSetId::from_uuid(cord_id)
}

/// Who a push to a cord's set may reach.
///
/// A write answers it only beside what it wrote, so a call that wrote nothing
/// (a repeated nonce, a change that changes nothing) has none to publish to.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use = "a write's audience is whom its push goes to"]
pub enum CordPushAudience {
    /// Everyone subscribed to the cord.
    Everyone,
    /// Only these actors' subscriptions; with none, no one.
    Actors(Vec<Uuid>),
}

impl CordPushAudience {
    /// Whether the actor `actor_id` is in it, as far as a push goes: everyone
    /// takes in any actor.
    #[must_use]
    pub fn reaches(&self, actor_id: Uuid) -> bool {
        match self {
            Self::Everyone => true,
            Self::Actors(actor_ids) => actor_ids.contains(&actor_id),
        }
    }
}

/// The cords' presence sets (module doc).
///
/// Its one field is an `Arc`, so `Clone` is cheap.
#[derive(Clone, Debug)]
pub struct CordSets {
    /// Every cord's presence set; its watches and holds capped at
    /// [`CORD_SUBSCRIPTION_MAX`] per connection and its people present at
    /// [`CORD_ROSTER_MEMBER_MAX`] per cord.
    pub registry: Arc<PresenceRegistry>,
}

impl CordSets {
    /// The cords' sets over `connections`, the registry `/api/ws` serves.
    #[must_use]
    pub fn new(connections: Arc<ConnectionRegistry>) -> Self {
        Self {
            registry: Arc::new(PresenceRegistry::new(
                connections,
                PresenceRegistryOptions {
                    max_present_per_set: CORD_ROSTER_MEMBER_MAX,
                    max_watches_per_connection: CORD_SUBSCRIPTION_MAX,
                    max_holds_per_connection: CORD_SUBSCRIPTION_MAX,
                },
            )),
        }
    }

    /// The cords' sets over a registry no socket serves: for tests that need
    /// only the specs or the registry.
    #[must_use]
    pub fn detached() -> Self {
        Self::new(Arc::new(ConnectionRegistry::new()))
    }

    /// Once the request's transaction commits, publish `method` with
    /// `params` to the cord `cord_id`'s set, behind its publish fence
    /// ([`queue_presence_publish`]), to `audience`: narrowed to some actors,
    /// only the watches admitted as one of them hear it, so a push about a
    /// restricted space reaches its viewers alone (module doc §Restricted
    /// spaces). A rollback publishes nothing; a failed publish is logged.
    pub(crate) fn queue_publish(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        audience: CordPushAudience,
        method: &'static str,
        params: Value,
    ) {
        queue_presence_publish(
            effects,
            &self.registry,
            cord_presence_set_id(cord_id),
            match audience {
                CordPushAudience::Everyone => None,
                CordPushAudience::Actors(actor_ids) => Some(actor_ids),
            },
            method,
            params,
        );
    }

    /// Tell everything that holds a member of the cord `cord_id` in memory
    /// that `actor_ids` left it: fence the cord's set, then, once the
    /// request's transaction commits or its commit step fails, evict each
    /// actor's watches and holds admitted under the cord's scope and only
    /// then drop the fence ([`queue_presence_evict`]), a revocation a
    /// rollback drops, fence and all; and the mounted kinds' own evictions
    /// (`CordKinds::queue_members_left_unfenced`: a line's seats and watches).
    ///
    /// Call it last in the transaction, after every database lock the verb
    /// takes, the cord's row among them (module doc). With no actors it
    /// fences nothing.
    ///
    /// # Errors
    ///
    /// The spine's `internal_error` when this request already fences the
    /// cord's set: one removal per cord per request.
    pub(crate) async fn queue_members_left(
        &self,
        effects: &PostCommitEffects,
        kinds: &CordKinds,
        cord_id: Uuid,
        actor_ids: &[Uuid],
    ) -> Result<(), JsonrpcError> {
        if actor_ids.is_empty() {
            return Ok(());
        }
        queue_presence_evict(
            effects,
            &self.registry,
            PresenceEviction {
                fence: vec![cord_presence_set_id(cord_id)],
                targets: actor_ids
                    .iter()
                    .map(|actor_id| PresenceEvictTarget::ActorInScope {
                        actor_id: *actor_id,
                        scope: cord_scope(cord_id),
                    })
                    .collect(),
                reason: EvictReason::Removed,
            },
        )
        .await?;
        kinds.queue_members_left_unfenced(effects, cord_id, actor_ids);
        Ok(())
    }

    /// Once the request's transaction commits (or its commit step fails),
    /// withdraw the actor `actor_id`'s holds of each of `cord_ids`' sets on
    /// every connection, and refuse its holds in flight there, keeping its
    /// watches: every cord a `cord_presence_set` leaves it hidden in (module
    /// doc §The roster), one revocation over them all
    /// ([`queue_presence_withdraw`]). A failed commit step that may have
    /// landed the set runs it too; each connection that lost a hold hears
    /// `presence_hold_lost` (`withdrawn`), and the set one `presence_left`. A
    /// cord with no hold of the actor tells no one anything.
    pub fn queue_roster_hidden(
        &self,
        effects: &PostCommitEffects,
        actor_id: Uuid,
        cord_ids: &[Uuid],
    ) {
        queue_presence_withdraw(
            effects,
            &self.registry,
            actor_id,
            cord_ids.iter().copied().map(cord_presence_set_id),
        );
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
            self.queue_publish(
                effects,
                *cord_id,
                CordPushAudience::Actors(vec![actor_id]),
                CORD_PRESENCE_CHANGED_METHOD,
                json!({ "cord_id": cord_id }),
            );
        }
    }

    /// The spine's presence verbs over these sets, decided by
    /// [`CordPresenceAuthorize`], watch and hold taking a cookie session only
    /// (the spine's default; module doc).
    #[must_use]
    pub fn action_specs(&self) -> Vec<ActionSpec> {
        build_presence_spec_set(PresenceSpecSetOptions::new(
            Arc::clone(&self.registry),
            Arc::new(CordPresenceAuthorize),
        ))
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
                        scope: Some(cord_scope(cord_id)),
                        // the registry's cap, CORD_ROSTER_MEMBER_MAX
                        max_present: None,
                    },
                    _ => PresenceVerdict::Deny,
                })
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use fuz_auth::{AuthSpec, CredentialGate, RateLimitClass};
    use fuz_realtime::{ConnectionIdentity, SignalToken, connection_channel};

    use super::*;

    #[test]
    fn the_specs_are_the_spines_presence_verbs_with_cords_gates() {
        let specs = CordSets::detached().action_specs();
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
        let sets = CordSets::detached();
        let options = sets.registry.options();
        assert_eq!(options.max_watches_per_connection, CORD_SUBSCRIPTION_MAX);
        assert_eq!(options.max_holds_per_connection, CORD_SUBSCRIPTION_MAX);
        assert_eq!(options.max_present_per_set, CORD_ROSTER_MEMBER_MAX);
    }

    #[test]
    fn a_cord_has_one_set_key() {
        let cord_id = Uuid::from_u128(0x0123_4567_89ab_4cde_8f01_2345_6789_abcd);
        let set_id = cord_presence_set_id(cord_id);
        assert_eq!(set_id.as_str(), "01234567-89ab-4cde-8f01-23456789abcd");
        assert_eq!(set_id.to_uuid(), Some(cord_id));
        assert_eq!(cord_scope(cord_id).as_str(), set_id.as_str());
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
        sets: &CordSets,
        connections: &ConnectionRegistry,
        actor_id: Uuid,
        cord_id: Uuid,
    ) -> fuz_realtime::ConnectionReceiver {
        let (connection_id, receiver) = connect(connections);
        let pending = sets
            .registry
            .reserve_watches(connection_id, actor_id, vec![cord_presence_set_id(cord_id)])
            .expect("reserved");
        let admitted = sets
            .registry
            .admit_watches(
                pending
                    .into_iter()
                    .map(|watch| (watch, Some(cord_scope(cord_id))))
                    .collect(),
            )
            .expect("watching");
        assert!(admitted[0].is_some(), "watching");
        receiver
    }

    /// A hold of `actor_id` on a fresh connection in `cord_id`'s set,
    /// admitted under the cord's scope, and the channel its frames land on.
    fn hold(
        sets: &CordSets,
        connections: &ConnectionRegistry,
        actor_id: Uuid,
        cord_id: Uuid,
    ) -> fuz_realtime::ConnectionReceiver {
        let (connection_id, receiver) = connect(connections);
        let pending = sets
            .registry
            .reserve_holds(connection_id, actor_id, vec![cord_presence_set_id(cord_id)])
            .expect("reserved");
        let admitted = sets
            .registry
            .admit_holds(
                pending
                    .into_iter()
                    .map(|hold| {
                        (
                            hold,
                            fuz_realtime::PresenceHoldAdmit {
                                scope: Some(cord_scope(cord_id)),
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

    /// The test cords' kinds, a line mounted or not.
    fn kinds(sets: &CordSets, connections: &Arc<ConnectionRegistry>, line: bool) -> CordKinds {
        CordKinds::new(
            crate::cord_space_queries::CordKindMounts {
                line,
                chat: false,
                forum: false,
            },
            Arc::clone(connections),
            fuz_actions::room::IceEnv::default(),
            sets,
        )
    }

    /// A publish to `cord_id`'s set, as a chat write's post-commit effect
    /// sends it.
    async fn publish(sets: &CordSets, cord_id: Uuid) -> usize {
        sets.registry
            .publish(
                &cord_presence_set_id(cord_id),
                "cord_test_event",
                &json!({}),
            )
            .await
            .expect("published")
    }

    /// A rolled-back removal drops its fence unevicted, so a publish goes
    /// out to the member; a committed one evicts.
    #[tokio::test]
    async fn a_rolled_back_removal_drops_its_fence_unevicted() {
        let connections = Arc::new(ConnectionRegistry::new());
        let sets = CordSets::new(Arc::clone(&connections));
        let kinds = kinds(&sets, &connections, false);
        let cord_id = Uuid::from_u128(1);
        let actor = Uuid::from_u128(2);
        let mut rx = watch(&sets, &connections, actor, cord_id);
        let effects = PostCommitEffects::new(Arc::default());
        sets.queue_members_left(&effects, &kinds, cord_id, &[actor])
            .await
            .expect("fenced");
        effects.clear();
        tokio::time::timeout(Duration::from_secs(5), publish(&sets, cord_id))
            .await
            .expect("the fence dropped with the rollback");
        assert_eq!(methods(&mut rx), ["cord_test_event"]);

        // committed, the eviction runs and the fence goes
        sets.queue_members_left(&effects, &kinds, cord_id, &[actor])
            .await
            .expect("fenced");
        effects.drain_all().await;
        assert_eq!(methods(&mut rx), ["presence_watch_ended"]);
        assert_eq!(publish(&sets, cord_id).await, 0);
    }

    /// A removal whose commit step fails may have landed: its revocations
    /// run (`PostCommitEffects::run_revocations`), so the member's watch and
    /// hold of the cord's set and their seat on its line all end, while a publish
    /// queued beside them never goes out.
    #[tokio::test]
    async fn a_failed_commit_step_evicts() {
        let connections = Arc::new(ConnectionRegistry::new());
        let sets = CordSets::new(Arc::clone(&connections));
        let kinds = kinds(&sets, &connections, true);
        let lines = kinds.line.as_ref().expect("lines mounted");
        let (cord_id, space_id) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let (gone, stays) = (Uuid::from_u128(3), Uuid::from_u128(4));
        let mut watch_rx = watch(&sets, &connections, gone, cord_id);
        let mut hold_rx = hold(&sets, &connections, gone, cord_id);
        let mut stays_rx = watch(&sets, &connections, stays, cord_id);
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
                    scope: Some(cord_scope(cord_id)),
                    ..fuz_realtime::RoomSeatAdmit::default()
                },
            )
            .expect("seated");
        // the joins' own frames aren't the eviction's
        methods(&mut seat_rx);
        methods(&mut watch_rx);
        methods(&mut stays_rx);

        let effects = PostCommitEffects::new(Arc::default());
        sets.queue_members_left(&effects, &kinds, cord_id, &[gone])
            .await
            .expect("fenced");
        sets.queue_publish(
            &effects,
            cord_id,
            CordPushAudience::Everyone,
            "cord_test_event",
            json!({}),
        );
        // the cord set's revocation and the line's, never the publish
        assert_eq!(effects.run_revocations(), 2);
        assert!(effects.is_empty());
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
        let sets = CordSets::new(Arc::clone(&connections));
        let (hidden, shown) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let actor = Uuid::from_u128(3);
        let mut hold_rx = hold(&sets, &connections, actor, hidden);
        let mut hidden_rx = watch(&sets, &connections, actor, hidden);
        let mut watch_rx = watch(&sets, &connections, actor, shown);

        let effects = PostCommitEffects::new(Arc::default());
        sets.queue_roster_hidden(&effects, actor, &[hidden]);
        sets.queue_roster_shown(&effects, actor, &[shown]);
        assert_eq!(effects.run_revocations(), 1);
        assert!(effects.is_empty());
        assert!(
            sets.registry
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

    /// Cord's removal fences the cord's set: a publish racing it waits
    /// until its revocation has run, here on a failed commit step, so the
    /// removed member never hears it, and another cord's publish waits on
    /// nothing.
    #[tokio::test]
    async fn a_removal_fences_the_cords_set_until_its_eviction() {
        let connections = Arc::new(ConnectionRegistry::new());
        let sets = CordSets::new(Arc::clone(&connections));
        let kinds = kinds(&sets, &connections, false);
        let (cord_id, other_cord) = (Uuid::from_u128(1), Uuid::from_u128(5));
        let (gone, stays) = (Uuid::from_u128(2), Uuid::from_u128(3));
        let mut gone_rx = watch(&sets, &connections, gone, cord_id);
        let mut stays_rx = watch(&sets, &connections, stays, cord_id);
        let effects = PostCommitEffects::new(Arc::default());
        sets.queue_members_left(&effects, &kinds, cord_id, &[gone])
            .await
            .expect("fenced");
        tokio::time::timeout(Duration::from_secs(5), publish(&sets, other_cord))
            .await
            .expect("another cord's publish is not fenced");
        // a publish waits on nothing but the fence, so one poll tells
        let mut publishing = std::pin::pin!(publish(&sets, cord_id));
        assert!(
            futures::poll!(publishing.as_mut()).is_pending(),
            "the removal holds the fence"
        );
        assert_eq!(effects.run_revocations(), 1);
        let published = tokio::time::timeout(Duration::from_secs(5), publishing)
            .await
            .expect("the revocation lets the fence go");
        assert_eq!(published, 1);
        assert_eq!(methods(&mut gone_rx), ["presence_watch_ended"]);
        assert_eq!(methods(&mut stays_rx), ["cord_test_event"]);
    }
}
