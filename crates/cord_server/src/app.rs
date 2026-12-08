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

use crate::cord_lines::CordLines;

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
    /// The lines' rooms ([`crate::cord_lines`]), over the backend's WebSocket
    /// registry: the room verbs run on them, their joins answering the ICE
    /// servers, and the member and space verbs evict from them.
    pub lines: CordLines,
}

impl CordApp {
    /// Compose cord's state over a spine core, the lines' joins answering
    /// `ice`'s servers.
    #[must_use]
    pub fn new(backend: AppBackend, ice: IceEnv) -> Self {
        let lines = CordLines::new(Arc::clone(&backend.realtime), ice);
        Self { backend, lines }
    }
}
