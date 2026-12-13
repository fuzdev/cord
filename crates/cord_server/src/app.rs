//! [`CordApp`], the composition root for the `cordd` process.
//!
//! `CordApp` is the wiring root over the spine's `AppBackend`, not a handler
//! context: handlers receive narrow `*RouteState` slices via `axum::State`
//! (the spine's [`fuz_auth::AccountRouteState`],
//! [`fuz_actions::ActionDispatch`], [`fuz_actions::WsRouteState`], and
//! friends), built once from `CordApp` in [`crate::router`].

use std::path::PathBuf;
use std::sync::Arc;

use fuz_actions::room::IceEnv;
use fuz_actions::server::AppBackend;
use fuz_fact::{FactStore, PgFactStore};

use crate::cord_kinds::CordKinds;
use crate::cord_sets::CordSets;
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
    /// Every cord's presence set and its guard ([`crate::cord_sets`]), over
    /// the backend's WebSocket registry, whatever kinds are mounted: what
    /// the presence verbs watch and hold, chat and the forum publish to, and
    /// the member verbs evict from.
    pub sets: CordSets,
    /// The mounted space kinds' state ([`crate::cord_kinds`]): the lines'
    /// rooms over the backend's WebSocket registry, when lines are mounted,
    /// which the room verbs run on and the member and space verbs evict
    /// from; and chat and the forum, publishing to [`Self::sets`].
    pub kinds: CordKinds,
    /// The fact store chat's files live in
    /// ([`crate::cord_chat_attachment_queries`]).
    pub facts: CordFacts,
}

/// The fact store a message's files live in, over the backend's pool, its
/// disk root `dir` holding every file past the store's embedded threshold.
#[derive(Clone)]
pub struct CordFacts {
    pub store: Arc<dyn FactStore>,
    /// The disk root, which the orphan-temp sweeper watches
    /// (`fuz_fact::spawn_orphan_temp_sweeper`).
    pub dir: PathBuf,
}

impl CordFacts {
    /// The store over `backend`'s pool, on disk under `dir`.
    #[must_use]
    pub fn new(backend: &AppBackend, dir: PathBuf) -> Self {
        Self {
            store: Arc::new(PgFactStore::new(backend.pool.clone()).with_disk_root(dir.clone())),
            dir,
        }
    }
}

impl std::fmt::Debug for CordFacts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CordFacts")
            .field("dir", &self.dir)
            .finish_non_exhaustive()
    }
}

impl CordApp {
    /// Compose cord's state over a spine core, mounting the kinds in
    /// `mounts`, the lines' joins answering `ice`'s servers, and chat's files
    /// stored under `facts_dir`.
    #[must_use]
    pub fn new(
        backend: AppBackend,
        mounts: CordKindMounts,
        ice: IceEnv,
        facts_dir: PathBuf,
    ) -> Self {
        let sets = CordSets::new(Arc::clone(&backend.realtime));
        let kinds = CordKinds::new(mounts, Arc::clone(&backend.realtime), ice, &sets);
        let facts = CordFacts::new(&backend, facts_dir);
        Self {
            backend,
            sets,
            kinds,
            facts,
        }
    }
}
