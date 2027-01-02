//! The server lifecycle, owned by [`run_app`].
//!
//! Over the spine's server toolkit (`fuz_actions::server`): [`run_app`] reads
//! the env, installs the signal handler, builds the router (the READ
//! COMMITTED check, then migrations), binds the listener, starts the upkeep
//! tasks ([`extra_upkeep`]) beside the spine's auth cleanup, and drains on
//! shutdown, so the binary's `main` is tracing init, swap-point selection, and
//! one call.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use fuz_actions::FinalActionSpecsFactory;
use fuz_actions::room::IceEnv;
use fuz_actions::server::{
    ServeOptions, SpineRunOptions, StartupError, UpkeepTask, serve_until_shutdown,
};
use fuz_auth::AuditEmitter;
use fuz_db::Pool;
use fuz_http::{BaseServerEnv, EnvLookup, ServerEnvError};

use crate::cord_chat_attachment_sweep::{
    CordChatAttachmentSweepSchedule, spawn_cord_chat_attachment_sweep,
};
use crate::cord_space_queries::CordKindMounts;
use crate::invite::sweep::{CordInviteSweepSchedule, spawn_cord_invite_sweep};
use crate::router::{BuiltRouter, build_router};

/// cord's instantiation of the spine's extra-action-specs factory, over
/// [`crate::app::CordApp`].
///
/// Production passes `None`; the `testing_cordd` binary passes `Some(_)` to
/// fold in the `_testing_*` action specs without `fuz_testing` entering the
/// production `cordd` dep graph.
pub type ExtraActionSpecsFactory = fuz_actions::ExtraActionSpecsFactory<crate::app::CordApp>;

/// The name cord's sentinels (`cordd listening on …`) and `GET /` carry.
pub const SERVER_NAME: &str = "cordd";

/// Default loopback bind for `cordd` (`127.0.0.1:4061`). A reverse proxy
/// terminates TLS and forwards to this address; the server serves no static
/// files.
pub const DEFAULT_ADDR: SocketAddr =
    SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 4061);

/// Read cord's env through `get`: the spine's base vars and the ICE servers
/// the lines' joins answer.
///
/// The base vars are [`BaseServerEnv::from_vars`]'s, the trusted proxies
/// among them under `FUZ_TRUSTED_PROXIES` (required, `,` to trust none); the
/// ICE servers are [`IceEnv::from_vars`]'s.
///
/// The ICE vars are read in every mode, boot-only included, though only a
/// database mounts the lines: as with `FUZ_ALLOWED_ORIGINS`, a malformed
/// value refuses the boot wherever it's set, so a smoke test without a
/// database catches it before a deploy does.
///
/// # Errors
///
/// [`ServerEnvError`] naming the first var refused.
pub fn read_env(
    get: &impl Fn(&str) -> Option<String>,
) -> Result<(BaseServerEnv, IceEnv), ServerEnvError> {
    Ok((BaseServerEnv::from_vars(get)?, IceEnv::from_vars(get)?))
}

/// Why `cordd` couldn't start, or its shutdown gave up.
#[derive(Debug, thiserror::Error)]
pub enum CordStartupError {
    /// The spine's own failure: the env, the database, the bind, the serve.
    #[error(transparent)]
    Spine(#[from] StartupError),

    /// The home directory [`CordFactsDir::UnderHome`] is under can't be found.
    #[error("invalid configuration: the facts directory")]
    FactsHome(#[source] fuz_sys::HomeDirError),

    /// The facts directory can't be made or written.
    #[error("invalid configuration: the facts directory {}", dir.display())]
    FactsDir {
        dir: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

impl CordStartupError {
    /// The process exit code: `2` for a facts directory, which the operator
    /// fixes at its path, and otherwise the spine's.
    #[must_use]
    pub const fn exit_code(&self) -> u8 {
        match self {
            Self::Spine(error) => error.exit_code(),
            Self::FactsHome(_) | Self::FactsDir { .. } => 2,
        }
    }

    /// The hint printed under the failure: for the spine's configuration
    /// error, where cord's env vars are listed, and for its others its own.
    /// A facts directory has none, since no env var moves it.
    #[must_use]
    pub fn hint(&self) -> Option<&'static str> {
        match self {
            Self::Spine(StartupError::Config(_)) => {
                Some("see .env.development.example for the server's env vars")
            }
            Self::Spine(error) => error.hint(),
            Self::FactsHome(_) | Self::FactsDir { .. } => None,
        }
    }
}

/// Where a server keeps the fact store's files, chat's attachments
/// ([`crate::app::CordFacts`]).
///
/// Resolved only with a database, so a boot-only server needs none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CordFactsDir {
    /// `~/.cord/facts`, under the home directory of the user the server runs
    /// as: `cordd`'s, beside the bootstrap token in the one directory its
    /// unit may write.
    UnderHome,
    /// A directory of the binary's choosing: `testing_cordd`'s, under its
    /// daemon-token directory.
    At(PathBuf),
}

/// [`CordFactsDir::UnderHome`]'s path, under the home directory.
pub const CORD_FACTS_HOME_SUBDIR: &str = ".cord/facts";

impl CordFactsDir {
    /// The directory, made with its parents (owner-only, `0700`, where it's
    /// made) when it doesn't exist, and checked that it can be written
    /// ([`fuz_fact::create_facts_dir`]).
    ///
    /// # Errors
    ///
    /// [`CordStartupError::FactsHome`] when the home directory can't be found,
    /// and [`CordStartupError::FactsDir`] when the directory can't be made or
    /// written.
    pub async fn resolve(&self) -> Result<PathBuf, CordStartupError> {
        let dir = match self {
            Self::UnderHome => fuz_sys::home_dir()
                .map_err(CordStartupError::FactsHome)?
                .join(CORD_FACTS_HOME_SUBDIR),
            Self::At(dir) => dir.clone(),
        };
        match fuz_fact::create_facts_dir(&dir, 0o700).await {
            Ok(()) => Ok(dir),
            Err(source) => Err(CordStartupError::FactsDir { dir, source }),
        }
    }
}

/// Options for [`run_app`].
#[expect(
    missing_debug_implementations,
    reason = "the spine run options and the boxed action-spec factories have no `Debug`"
)]
pub struct RunAppOptions {
    /// The spine's swap points. Production: [`fuz_auth::Argon2idHasher`],
    /// [`DEFAULT_ADDR`], [`fuz_http::DEFAULT_DRAIN_TIMEOUT`], every limiter
    /// enforced (redeem's own budget too, built through the same mode), no
    /// daemon token. Only `testing_cordd` fills the seams.
    pub spine: SpineRunOptions,
    /// Extra action specs folded into the registry after cord's own, the
    /// `testing_cordd` seam for the `_testing_*` actions. Production passes
    /// `None`.
    pub extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    /// Action specs built from the assembled list and mounted last, the
    /// `testing_cordd` seam for `_testing_action_manifest`. Production passes
    /// `None`.
    pub final_action_specs_factory: Option<FinalActionSpecsFactory>,
    /// The invite sweep's schedule. Production runs it every
    /// [`crate::invite::sweep::CORD_INVITE_SWEEP_INTERVAL`]; `testing_cordd`
    /// turns it off.
    pub invite_sweep: CordInviteSweepSchedule,
    /// The attachment sweep's schedule. Production runs it every
    /// [`crate::cord_chat_attachment_sweep::CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL`];
    /// `testing_cordd` turns it off.
    pub attachment_sweep: CordChatAttachmentSweepSchedule,
    /// The space kinds mounted ([`crate::cord_kinds`]). `cordd` mounts every
    /// kind ([`CordKindMounts::ALL`]), and `testing_cordd` those its
    /// `CORD_TESTING_KINDS` names, every one when it's unset; a binary that
    /// leaves one out mounts none of its verbs, nor migrates its tables, and
    /// its spaces read as none.
    pub kinds: CordKindMounts,
    /// Where the fact store keeps its files. `cordd` names
    /// [`CordFactsDir::UnderHome`]; `testing_cordd` a directory of its run's.
    pub facts_dir: CordFactsDir,
}

/// The upkeep cord adds beside the spine's own.
///
/// [`run_app`] runs it from the bind until shutdown: the fact store's
/// orphan-temp sweeper over `facts_dir` (`fuz_fact::spawn_orphan_temp_sweeper`,
/// which reaps the temp files an upload killed mid-stream leaves), always;
/// the invite sweep ([`crate::invite::sweep`]) on its `invite_sweep`
/// schedule, over the given pool and audit emitter; and the attachment sweep
/// ([`crate::cord_chat_attachment_sweep`]) on its `attachment_sweep`
/// schedule, over the pool and `facts_dir`, whatever kinds are mounted. Each
/// scheduled sweep runs a pass now and then one every interval, unless its
/// schedule is `Off`.
///
/// The spine's auth cleanup is not here: it rides on the backend's serve
/// duties, scheduled by the backend options' `auth_cleanup`.
#[must_use]
pub fn extra_upkeep(
    pool: Pool,
    audit: Arc<AuditEmitter>,
    invite_sweep: CordInviteSweepSchedule,
    attachment_sweep: CordChatAttachmentSweepSchedule,
    facts_dir: PathBuf,
) -> Vec<UpkeepTask> {
    let temp_dir = facts_dir.clone();
    let mut upkeep: Vec<UpkeepTask> = vec![Box::new(move |shutdown| {
        fuz_fact::spawn_orphan_temp_sweeper(temp_dir, shutdown)
    })];
    if let CordChatAttachmentSweepSchedule::Every { interval } = attachment_sweep {
        let pool = pool.clone();
        upkeep.push(Box::new(move |shutdown| {
            spawn_cord_chat_attachment_sweep(pool, facts_dir, interval, shutdown)
        }));
    }
    if let CordInviteSweepSchedule::Every { interval } = invite_sweep {
        upkeep.push(Box::new(move |shutdown| {
            spawn_cord_invite_sweep(pool, audit, interval, shutdown)
        }));
    }
    upkeep
}

/// Run the server to completion.
///
/// Reads the env ([`read_env`]), installs the SIGINT/SIGTERM handler, builds the router via
/// [`build_router`] (which refuses a database not at READ COMMITTED before
/// migrating), and serves until the signal
/// ([`fuz_actions::server::serve_until_shutdown`]): every live WebSocket is
/// closed with 1001 and every audit stream ended, then in-flight requests
/// drain, the upkeep is joined, and the audit writes in flight drain, all
/// within one drain timeout. With a database, the facts directory is
/// resolved and made ([`CordFactsDir::resolve`]), and the upkeep
/// ([`extra_upkeep`], and the auth cleanup) runs beside the server, from the
/// bind until shutdown begins.
///
/// # Errors
///
/// [`CordStartupError`] for env or config failures (a malformed ICE var
/// included, boot-only too), database connectivity or
/// migration failures, a `default_transaction_isolation` other than
/// `read committed`, a facts directory that can't be made or written, and bind or serve
/// failures.
pub async fn run_app(options: RunAppOptions) -> Result<(), CordStartupError> {
    let RunAppOptions {
        spine:
            SpineRunOptions {
                backend,
                default_addr,
                drain_timeout,
            },
        extra_action_specs_factory,
        final_action_specs_factory,
        invite_sweep,
        attachment_sweep,
        kinds,
        facts_dir,
    } = options;

    let (env, ice) = EnvLookup::read_process(|get| read_env(&get)).map_err(StartupError::from)?;
    let addr = env.bind_addr(default_addr).map_err(StartupError::from)?;
    let shutdown = fuz_http::shutdown_token();

    let built = build_router(
        &env,
        kinds,
        ice,
        &facts_dir,
        backend,
        extra_action_specs_factory,
        final_action_specs_factory,
    )
    .await?;
    let (router, extra_upkeep) = match built {
        BuiltRouter::BootOnly(router) => (router, Vec::new()),
        // over the backend's pool and audit emitter, so what the sweep audits
        // reaches the admin audit streams
        BuiltRouter::Live { router, app } => (
            router,
            extra_upkeep(
                app.backend.pool.clone(),
                Arc::clone(&app.backend.audit_emitter),
                invite_sweep,
                attachment_sweep,
                app.facts.dir.clone(),
            ),
        ),
    };

    serve_until_shutdown(
        router,
        ServeOptions {
            server_name: SERVER_NAME,
            addr,
            drain_timeout,
            shutdown,
            extra_upkeep,
        },
    )
    .await
    .map_err(CordStartupError::from)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |k| map.get(k).cloned()
    }

    fn read(pairs: &[(&str, &str)]) -> Result<BaseServerEnv, ServerEnvError> {
        BaseServerEnv::from_vars(&vars(pairs))
    }

    fn read_all(pairs: &[(&str, &str)]) -> Result<(BaseServerEnv, IceEnv), ServerEnvError> {
        read_env(&vars(pairs))
    }

    const ORIGINS: (&str, &str) = ("FUZ_ALLOWED_ORIGINS", "http://localhost");
    const PROXIES: (&str, &str) = ("FUZ_TRUSTED_PROXIES", "127.0.0.1");

    /// A blank `PORT` is refused rather than defaulted: a deploy template that
    /// rendered it empty is a bug.
    #[test]
    fn a_blank_port_is_refused() {
        let error = StartupError::from(read(&[ORIGINS, ("PORT", " ")]).expect_err("blank"));
        assert_eq!(error.exit_code(), 2);
        assert!(error.to_string().contains("PORT: "), "{error}");
    }

    /// A config failure is exit `2`, with cord's env-example hint.
    #[test]
    fn a_config_error_exits_two_with_the_env_hint() {
        let error = StartupError::from(read(&[]).expect_err("no allowlist"));
        let error = CordStartupError::from(error);
        assert_eq!(error.exit_code(), 2);
        assert!(
            error
                .hint()
                .is_some_and(|h| h.contains(".env.development.example")),
            "{error}"
        );
        let bind = || StartupError::Bind {
            addr: DEFAULT_ADDR,
            source: std::io::Error::other("in use"),
        };
        let error = CordStartupError::from(bind());
        assert_eq!(error.exit_code(), 1);
        assert_eq!(error.hint(), bind().hint());
        assert!(error.hint().is_some());
    }

    /// A home that can't be found is exit `2`, with no hint, as a facts
    /// directory that can't be used is.
    #[test]
    fn a_missing_home_prints_no_hint() {
        let error = CordStartupError::FactsHome(fuz_sys::HomeDirError::Empty);
        assert_eq!(error.exit_code(), 2);
        assert_eq!(error.hint(), None);
        assert_eq!(
            fuz_sys::cli::format_error_chain(&error),
            "invalid configuration: the facts directory: the home directory (HOME) is empty"
        );
    }

    /// What is at the facts directory's path decides the boot: a directory or
    /// a link to one is used as it is when it can be written, a missing one is
    /// made, and anything else is a config failure, exit `2`, naming the path
    /// and with no hint, since no env var moves it.
    #[tokio::test]
    async fn a_facts_directory_that_cannot_be_used_is_a_config_failure() {
        use std::os::unix::fs::PermissionsExt as _;

        let scratch = fuz_testing::TestDir::new("cord_facts_dir");
        let at = |name: &str| scratch.path().join(name);
        std::fs::create_dir(at("directory")).expect("mkdir");
        std::fs::write(at("file"), "").expect("write");
        std::os::unix::fs::symlink(at("directory"), at("link")).expect("symlink");
        std::os::unix::fs::symlink(at("absent"), at("dangling")).expect("symlink");
        std::fs::create_dir(at("read-only")).expect("mkdir");
        std::fs::set_permissions(at("read-only"), std::fs::Permissions::from_mode(0o555))
            .expect("chmod");

        for name in ["directory", "link", "missing/facts"] {
            let dir = CordFactsDir::At(at(name)).resolve().await.expect(name);
            assert_eq!(dir, at(name));
            assert!(dir.is_dir(), "{name}");
        }
        for name in ["file", "file/facts", "dangling", "read-only"] {
            let error = CordFactsDir::At(at(name))
                .resolve()
                .await
                .expect_err("no directory the store can use");
            assert_eq!(error.exit_code(), 2, "{name}: {error}");
            assert_eq!(error.hint(), None, "{name}: {error}");
            let message = fuz_sys::cli::format_error_chain(&error);
            let expected = format!(
                "invalid configuration: the facts directory {}: ",
                at(name).display()
            );
            assert!(message.starts_with(&expected), "{message}");
        }
        assert!(!at("absent").exists(), "a dangling link isn't followed");
    }

    #[test]
    fn the_bind_defaults_to_loopback_4061() {
        assert_eq!(
            read(&[ORIGINS, PROXIES])
                .expect("reads")
                .bind_addr(DEFAULT_ADDR)
                .expect("binds"),
            DEFAULT_ADDR
        );
    }

    /// The ICE vars are optional: unset lists no servers.
    #[test]
    fn unset_ice_vars_list_no_servers() {
        let (_, ice) = read_all(&[ORIGINS, PROXIES]).expect("reads");
        assert!(ice.stun_urls.is_empty());
        assert!(ice.turn.is_none());
    }

    /// The ICE vars are read beside the base ones, a STUN URL and a relay
    /// with its secret.
    #[test]
    fn ice_vars_are_read_with_the_rest() {
        let (_, ice) = read_all(&[
            ORIGINS,
            PROXIES,
            (
                "FUZ_ICE_URLS",
                "stun:cord.example:3478,turn:cord.example:3478?transport=udp",
            ),
            (
                "SECRET_FUZ_TURN_SECRET",
                "a-relay-secret-that-is-long-enough-to-pass",
            ),
        ])
        .expect("reads");
        assert_eq!(ice.stun_urls, ["stun:cord.example:3478"]);
        let turn = ice.turn.expect("a relay");
        assert_eq!(turn.urls, ["turn:cord.example:3478?transport=udp"]);
    }

    /// A malformed ICE var refuses the boot as a config error, exit `2`,
    /// even with no database (boot-only).
    #[test]
    fn a_malformed_ice_var_refuses_the_boot() {
        let error = StartupError::from(
            read_all(&[ORIGINS, PROXIES, ("FUZ_ICE_URLS", "http://cord.example")])
                .expect_err("not an ICE scheme"),
        );
        assert_eq!(error.exit_code(), 2);
        assert!(error.to_string().contains("FUZ_ICE_URLS: "), "{error}");
        let error = StartupError::from(
            read_all(&[ORIGINS, PROXIES, ("FUZ_ICE_URLS", "turn:cord.example:3478")])
                .expect_err("a relay without its secret"),
        );
        assert_eq!(error.exit_code(), 2);
        assert!(
            error
                .to_string()
                .contains("SECRET_FUZ_TURN_SECRET: required"),
            "{error}"
        );
    }
}
