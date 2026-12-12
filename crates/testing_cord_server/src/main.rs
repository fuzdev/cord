//! `testing_cordd`: the test-mode cord server, **never shipped**.
//!
//! It runs the production composition root through
//! [`cord_server::runtime::run_app`], swapping in
//! [`fuz_testing::TestingArgon2idHasher`] (fast, weak argon2 parameters) and
//! folding in the `_testing_reset` action through the
//! `extra_action_specs_factory` seam, so the production `cordd` graph never
//! links `fuz_testing`. Three guardrails keep it out of production:
//!
//! 1. The `testing_` binary-name prefix marks it unshippable, and is what
//!    exempts it, by name, from the release audit below.
//! 2. `cargo xtask check-release` asserts no production binary reaches
//!    `fuz_testing` or `fuz_audit` through a runtime dependency; this is a
//!    separate crate, so `cord_server` takes `fuz_testing` only as a
//!    dev-dependency for its database suites, an edge that never reaches
//!    `cordd`.
//! 3. `TestingArgon2idHasher::new` logs `WARN: test-mode argon2 hasher active`,
//!    and the disabled rate limiters print their own banner.
//!
//! Its fact store, chat's files, is kept under the daemon-token directory
//! (`{dir}/facts`), the run's own.
//!
//! It binds `127.0.0.1:4161` by default (`cordd` is `4061`) so both can run
//! side by side; the cross-backend harness overrides with `HOST` and `PORT`.
//! Its command line is `cordd`'s: no arguments (or `start`) serves,
//! `db-status` reports, `--help` prints usage, and anything else exits `2`.
//! It requires `CORD_DAEMON_TOKEN_DIR`: the daemon token written under it is
//! the keeper credential `_testing_reset` authenticates with.
//!
//! It mounts every space kind unless `CORD_TESTING_KINDS` names the ones to
//! mount (`kinds_from_env`): a comma-separated list of kind names (`chat`,
//! `line,chat`), or `none` for no kinds, so a suite can run a build that leaves
//! a kind out the way a consumer's binary would. Only this binary reads it;
//! `cordd` names its kinds in code.
//!
//! Its `_testing_reset` also drops every line's seats and watches and every
//! cord's presence set, its watches and holds, telling no one, so none
//! outlives its test. It mounts none of the spine's room or presence
//! backdoors (`_testing_room_evict`, `_testing_room_gate`, and the
//! `_testing_presence_*` ones): the spine's rooms and presence suites, the
//! ones that drive them, run over the spine's test authorizers and their
//! gates, where `testing_cordd` mounts cord's own; cord's suites publish,
//! evict, and withdraw through cord's own verbs.
//!
//! Beside the spine's `_testing_reset` it registers `_testing_drain_effects`,
//! the barrier that awaits in-flight fire-and-forget audit writes (a
//! signup's, or a failure audit from an RPC verb), `_testing_db_invariants`,
//! the read the cross-process setup checks the auth schema's invariants
//! through after each test, `_testing_shorten_credential_expiry`, which pulls
//! an account's session and token expiries close so a test can watch its open socket and audit stream
//! close when they lapse, the conformance backdoors the spine's cross suites drive
//! (`_testing_credential_read` and `_testing_origin_check`, the credential and
//! origin readers over their shared tables, and `_testing_flood_notifications`,
//! the outbound-overflow burst), and cord's own test seams
//! ([`cord_testing_actions`]), all under the same daemon-token gate. Last,
//! through the `final_action_specs_factory` seam, it mounts
//! `_testing_action_manifest`
//! ([`fuz_testing::create_testing_action_manifest_action_spec`]) over the
//! assembled spec list, so the manifest reports every method `cordd` mounts
//! but the protocol actions, plus the test-only ones. The drain is a real
//! barrier because every spine audit emitter tracks its in-flight writes.

mod cord_testing_actions;

use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;

use cord_server::cord_chat_attachment_sweep::CordChatAttachmentSweepSchedule;
use cord_server::cord_space_queries::{CordKindMounts, CordSpaceKind};
use cord_server::invite::sweep::CordInviteSweepSchedule;
use cord_server::migrations::CORD_CHAT_COLUMN_PROJECTIONS;
use cord_server::router::cord_migration_namespaces;
use cord_server::runtime::{
    CordFactsDir, ExtraActionSpecsFactory, RunAppOptions, run_app, startup_hint,
};
use fuz_actions::FinalActionSpecsFactory;
use fuz_actions::server::{ServerInvocation, SpineRunOptions, StartCommand, server_invocation};
use fuz_testing::{
    ResetStateFn, require_daemon_token_from_env, testing_backend_options, testing_reset_specs,
    truncate_reset_state,
};

/// The env var naming the directory the daemon token is written under
/// (`{dir}/run/daemon_token`).
const DAEMON_TOKEN_DIR_ENV: &str = "CORD_DAEMON_TOKEN_DIR";

/// Default loopback bind, distinct from `cordd`'s `127.0.0.1:4061`.
const TESTING_DEFAULT_ADDR: SocketAddr =
    SocketAddr::new(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), 4161);

/// cord's own tables — its invite links, their redemptions, its bans, the
/// read markers, the spaces' lists, and the roster settings —
/// which `_testing_reset`'s `reset_state` hook empties with the cell tables
/// (cords live there), the fact tables (chat's files, whose bytes on disk
/// stay, content-addressed), and the mounted kinds' own (`kind_tables`).
/// The auth tables are then wiped and a fresh keeper seeded, all in one
/// transaction, so no cord or link outlives the accounts that were in it.
///
/// The links come before their redemptions, the order the invite sweep's
/// passes read them in: `testing_cordd` runs no sweep, but a reset then
/// can't deadlock against one.
const CORD_TABLES: &[&str] = &[
    "cord_ban",
    "cord_invite",
    "cord_invite_redemption",
    "cord_read_marker",
    "cord_space_member",
    "cord_presence",
    "cord_presence_cord",
];

/// The mounted kinds' own tables, emptied with the rest: each kind's
/// column-projection registry, which `tests/columns.rs` holds to every live
/// table of its namespace, so a kind's new table is truncated once it's
/// registered.
fn kind_tables(kinds: CordKindMounts) -> Vec<&'static str> {
    let mut tables = Vec::new();
    if kinds.chat {
        let chat = CORD_CHAT_COLUMN_PROJECTIONS;
        tables.extend(chat.projections.iter().map(|(table, _)| *table));
        tables.extend(chat.exempt.iter().copied());
    }
    tables
}

/// The env var naming the space kinds to mount; unset mounts every kind.
const KINDS_ENV: &str = "CORD_TESTING_KINDS";

/// What `CORD_TESTING_KINDS` names in place of a list: no kinds at all.
const KINDS_NONE: &str = "none";

/// A `CORD_TESTING_KINDS` value that names no set of kinds.
#[derive(Debug)]
struct KindsEnvError(String);

impl std::fmt::Display for KindsEnvError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{KINDS_ENV}: {}", self.0)
    }
}

impl std::error::Error for KindsEnvError {}

/// The space kinds to mount, from `CORD_TESTING_KINDS`: every kind when it's
/// unset, else exactly the kinds it lists, comma-separated, or none for
/// `none`. A blank value, a name that's no kind, or a kind named twice is
/// refused, so a typo never mounts a set nobody asked for.
fn kinds_from_env(value: Option<&str>) -> Result<CordKindMounts, KindsEnvError> {
    let Some(value) = value else {
        return Ok(CordKindMounts::ALL);
    };
    let mut mounts = CordKindMounts {
        line: false,
        chat: false,
    };
    if value == KINDS_NONE {
        return Ok(mounts);
    }
    if value.trim().is_empty() {
        return Err(KindsEnvError(format!(
            "blank; name the kinds to mount, comma-separated, or `{KINDS_NONE}`"
        )));
    }
    for name in value.split(',') {
        let kind: CordSpaceKind = serde_json::from_value(serde_json::Value::from(name))
            .map_err(|_| KindsEnvError(format!("`{name}` is not a space kind")))?;
        let mounted = match kind {
            CordSpaceKind::Line => &mut mounts.line,
            CordSpaceKind::Chat => &mut mounts.chat,
        };
        if *mounted {
            return Err(KindsEnvError(format!("`{name}` is named twice")));
        }
        *mounted = true;
    }
    Ok(mounts)
}

#[tokio::main]
async fn main() -> ExitCode {
    let invocation = match server_invocation("testing_cordd", StartCommand::Implicit) {
        Ok(invocation) => invocation,
        Err(exit) => return exit,
    };

    let _log_guard = fuz_sys::logging::init_non_blocking_stdout(
        "info,cord_server=info,testing_cord_server=info",
    );

    // read before `db-status`, so it reports the chain `run_app` migrates
    let value = match std::env::var(KINDS_ENV) {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => {
            let e = KindsEnvError("not unicode".to_owned());
            return fuz_sys::cli::report_failure(&e, None, 2);
        }
    };
    let kinds = match kinds_from_env(value.as_deref()) {
        Ok(kinds) => kinds,
        Err(e) => return fuz_sys::cli::report_failure(&e, None, 2),
    };

    if invocation == ServerInvocation::DbStatus {
        return fuz_db::status::run_db_status_cli(&cord_migration_namespaces(&kinds.schemas()))
            .await;
    }

    // Always-visible sentinel, whatever the log filter.
    eprintln!("testing_cordd starting (test-mode argon2 active)");

    // Mint the daemon token, the keeper channel `_testing_reset` rides.
    // `fuz_testing` is its sole producer; it's static for the process
    // lifetime (the harness reads it once at spawn).
    let daemon_token_state = match require_daemon_token_from_env(DAEMON_TOKEN_DIR_ENV).await {
        Ok(state) => state,
        Err(e) => return fuz_sys::cli::report_failure(&e, e.hint(), e.exit_code()),
    };

    // the fact store's files go under the daemon-token directory, the run's
    // own, never the developer's home; read as the token's read it, which
    // refused it above if it were unset or blank
    let facts_dir = CordFactsDir::At(
        fuz_sys::expand_tilde(&std::env::var(DAEMON_TOKEN_DIR_ENV).unwrap_or_default())
            .join("facts"),
    );

    let extra_action_specs_factory: ExtraActionSpecsFactory = Box::new(move |app, runtime| {
        // the reset drops every line's seats and watches and every cord's
        // presence set too, telling no one, so none outlives its test
        let mut tables = [
            fuz_cell::CELL_DROP_TABLES,
            fuz_fact::FACT_DROP_TABLES,
            CORD_TABLES,
        ]
        .concat();
        tables.extend(kind_tables(kinds));
        let truncate = truncate_reset_state(&tables);
        let lines = app
            .kinds
            .line
            .as_ref()
            .map(|lines| Arc::clone(&lines.registry));
        let cord_sets = Arc::clone(&app.rooms.registry);
        let reset_state: ResetStateFn = Arc::new(move |db| {
            if let Some(lines) = &lines {
                lines.clear();
            }
            cord_sets.clear();
            truncate(db)
        });
        let mut specs = testing_reset_specs(&runtime, Some(reset_state))?;
        specs.extend([
            fuz_testing::create_testing_shorten_credential_expiry_action_spec(),
            fuz_testing::create_testing_credential_read_action_spec(
                Arc::clone(&runtime.keyring),
                runtime.session_cookie_name,
            ),
            fuz_testing::create_testing_origin_check_action_spec(),
            fuz_testing::create_testing_flood_notifications_action_spec(),
        ]);
        specs.push(cord_testing_actions::create_testing_cord_invite_expire_action_spec());
        Ok(specs)
    });

    // `_testing_action_manifest`, built over the assembled list so it reports
    // every method mounted above it, plus its own entry; the cross suite holds
    // it to the frontend's specs
    let final_action_specs_factory: FinalActionSpecsFactory = Box::new(|mounted| {
        vec![fuz_testing::create_testing_action_manifest_action_spec(
            mounted,
        )]
    });

    match run_app(RunAppOptions {
        spine: SpineRunOptions {
            backend: testing_backend_options(
                daemon_token_state,
                fuz_auth::AuthCleanupSchedule::Every {
                    interval: fuz_auth::DEFAULT_AUTH_CLEANUP_INTERVAL,
                    audit_retention: fuz_auth::DEFAULT_AUDIT_RETENTION,
                },
            ),
            default_addr: TESTING_DEFAULT_ADDR,
            drain_timeout: fuz_http::DEFAULT_DRAIN_TIMEOUT,
        },
        extra_action_specs_factory: Some(extra_action_specs_factory),
        final_action_specs_factory: Some(final_action_specs_factory),
        // no pass writes beside the suites; the database suites drive the
        // passes directly
        invite_sweep: CordInviteSweepSchedule::Off,
        attachment_sweep: CordChatAttachmentSweepSchedule::Off,
        kinds,
        facts_dir,
    })
    .await
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => fuz_sys::cli::report_failure(&e, startup_hint(&e), e.exit_code()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_from_env_names_the_mounts() {
        assert_eq!(kinds_from_env(None).unwrap(), CordKindMounts::ALL);
        let none = CordKindMounts {
            line: false,
            chat: false,
        };
        assert_eq!(kinds_from_env(Some("none")).unwrap(), none);
        assert_eq!(
            kinds_from_env(Some("chat")).unwrap(),
            CordKindMounts {
                line: false,
                chat: true
            }
        );
        assert_eq!(
            kinds_from_env(Some("chat,line")).unwrap(),
            CordKindMounts::ALL
        );
        for refused in ["", " ", "lines", "chat,", "Chat", "line,line", "none,chat"] {
            assert!(kinds_from_env(Some(refused)).is_err(), "{refused:?}");
        }
    }
}
