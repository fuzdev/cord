//! [`CordApp`], the composition root for the `cordd` process.
//!
//! `CordApp` is the wiring root over the spine's `AppBackend`, not a handler
//! context: handlers receive narrow `*RouteState` slices via `axum::State`
//! (the spine's [`fuz_auth::AccountRouteState`],
//! [`fuz_actions::ActionDispatch`], [`fuz_actions::WsRouteState`], and
//! friends), built once from `CordApp` in [`crate::router`].

use std::sync::Arc;

use fuz_actions::room::IceEnv;
use fuz_actions::server::AppBackend;

use crate::cord_kinds::CordKinds;
use crate::cord_rooms::CordRooms;
use crate::cord_space_queries::CordKindMounts;

/// Long-lived state composed once at startup.
///
/// Every field is `Arc`-wrapped (or an `Arc`-backed handle), so `Clone` is
/// cheap.
#[derive(Clone, Debug)]
pub struct CordApp {
    /// The spine core: pool, keyring, hasher, audit emitter, login limiters,
    /// the daemon-token credential (always `None` in production: only the
    /// `testing_cordd` binary mints one and injects it), the WebSocket
    /// registry, and the admin audit-log SSE registry behind
    /// `GET /api/admin/audit/stream`. Its [`AppBackend::connection_closer`]
    /// closes both.
    pub backend: AppBackend,
    /// Every cord's push room and its guard ([`crate::cord_rooms`]), over
    /// the backend's WebSocket registry, whatever kinds are mounted: what
    /// the subscription verbs watch, chat publishes to, and the member verbs
    /// evict from.
    pub rooms: CordRooms,
    /// The mounted space kinds' state ([`crate::cord_kinds`]): the lines'
    /// rooms over the backend's WebSocket registry, when lines are mounted,
    /// which the room verbs run on and the member and space verbs evict
    /// from; and chat, publishing to [`Self::rooms`].
    pub kinds: CordKinds,
}

impl CordApp {
    /// Compose cord's state over a spine core, mounting the kinds in
    /// `mounts`, the lines' joins answering `ice`'s servers.
    #[must_use]
    pub fn new(backend: AppBackend, mounts: CordKindMounts, ice: IceEnv) -> Self {
        let rooms = CordRooms::new(Arc::clone(&backend.realtime));
        let kinds = CordKinds::new(mounts, Arc::clone(&backend.realtime), ice, &rooms);
        Self {
            backend,
            rooms,
            kinds,
        }
    }
}
