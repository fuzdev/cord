//! [`CordApp`], the composition root for the `cordd` process.
//!
//! `CordApp` is the wiring root over the spine's `AppBackend`, not a handler
//! context: handlers receive narrow `*RouteState` slices via `axum::State`
//! (the spine's [`fuz_auth::AccountRouteState`],
//! [`fuz_actions::ActionDispatch`], [`fuz_actions::WsRouteState`], and
//! friends), built once from `CordApp` in [`crate::router`].

use fuz_actions::server::AppBackend;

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
}

impl CordApp {
    /// Compose cord's state over a spine core.
    #[must_use]
    pub const fn new(backend: AppBackend) -> Self {
        Self { backend }
    }
}
