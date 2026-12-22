//! Top-level `axum::Router` composition for `cordd`.
//!
//! Composes the spine's route factories:
//!
//! - `fuz_auth::account_router` → `/api/account/{status,login,logout,password}`
//! - `fuz_auth::bootstrap_routes::bootstrap_router` → `/api/account/bootstrap`
//! - `fuz_auth::signup_routes::signup_router` → `/api/account/signup`
//! - `fuz_actions::create_rpc_router` → `/api/rpc` (GET + POST)
//! - `fuz_actions::register_action_ws` → `/api/ws`, over the same registry;
//!   the protocol actions, the room verbs (a cord's lines,
//!   [`crate::cord_lines`]), and the presence verbs (a cord's pushes and its
//!   roster, [`crate::cord_sets`]) in it work only here, not over `/api/rpc`
//! - `fuz_realtime::audit_stream_router` → `/api/admin/audit/stream`
//! - `fuz_http::ready_router` → `/ready`
//!
//! plus the spine's `/health` and `/` (`fuz_actions::server::probe_router`),
//! and, with chat mounted, cord's own `/api/attachments`
//! ([`crate::cord_chat_attachment_routes`]). The spine core behind them is
//! booted by `fuz_actions::server::create_app_backend`.
//!
//! ## Layers
//!
//! The router is `fuz_http::compose_stack`'s: the `api` route group (the
//! probes, `/ready`, the account REST routes, RPC, the WebSocket, and the
//! audit stream), with chat the `attachments` group (a message's files), and
//! the fallback group for unrouted paths, each behind the stack's fixed
//! order — request tracing around everything, then the body cap, the origin
//! check, and client-IP resolution. The cap is 1 MiB, outside the origin
//! check, so a declared over-cap body answers `413` ahead of a `403`; the
//! `attachments` group alone has none from the stack, since its upload takes
//! larger bodies and its handler caps them itself. Every path is
//! origin-checked, the probes and the fallback included; a request with no
//! `Origin` passes, so probes and non-browser clients are unaffected. The
//! boot-only router (no database) composes through the same stack.
//!
//! Client-IP resolution is in every group: with no trusted proxies it resolves
//! to the TCP peer and ignores `X-Forwarded-For`, while leaving it off would
//! collapse every caller onto one shared bucket in the IP-keyed rate limiters.
//!
//! ## Migrations
//!
//! cord runs the spine's `fuz_auth::AUTH_MIGRATIONS`,
//! `fuz_cell::CELL_MIGRATIONS` (cords are cells), and
//! `fuz_fact::FACT_MIGRATIONS` (chat's attachments are facts), then its own
//! `cord` namespace ([`crate::migrations::CORD_MIGRATIONS`], the tables every
//! kind shares or none owns), via `fuz_db::run_migrations`; then the namespace
//! of each mounted space kind with tables of its own, and only those
//! ([`crate::migrations`] §Kind namespaces). `/ready` expects the same set: the
//! base fixture merged with each mounted kind's fragment
//! ([`cord_backend_spec`]).

use std::sync::Arc;

use axum::Router;
use fuz_actions::room::IceEnv;
use fuz_actions::server::{
    AppBackendSpec, BootedAppBackend, SpineBackendOptions, StartupError, assemble_action_registry,
    boot_only, create_app_backend, fallback_group, probe_router,
};
use fuz_actions::{
    ActionRateLimits, ActionRegistry, FinalActionSpecsFactory, PROTOCOL_ACTION_SPECS,
    create_rpc_router, register_action_ws,
};
use fuz_http::{
    BaseServerEnv, BodyCap, DEFAULT_BODY_LIMIT_BYTES, GatedRouter, RouteGroup, compose_stack,
};

use crate::app::CordApp;
use crate::cord_chat_attachment_routes::{
    CordAttachmentUploadCapacity, CordAttachmentUploadLimiters, CordAttachmentsRouteState,
    cord_chat_attachments_group,
};
use crate::cord_kinds::CordKinds;
use crate::cord_sets::CordSets;
use crate::cord_space_queries::CordKindMounts;
use crate::migrations::CordKindSchema;
use crate::runtime::{CordFactsDir, ExtraActionSpecsFactory, SERVER_NAME};

/// Session cookie name for cord.
///
/// A per-app name instead of the spine default, so an instance sharing a
/// domain with another fuz app keeps its own session.
pub const CORD_SESSION_COOKIE_NAME: &str = "__Host-cord_session";

/// The chain cord always runs, in order: the base every mount set shares.
///
/// The test suites' database runs it; [`cord_migration_namespaces`] appends
/// the mounted kinds' namespaces to it.
#[must_use]
pub const fn cord_base_migration_namespaces() -> [fuz_db::MigrationNamespace; 4] {
    // auth first: the cell and fact tables reference `actor`; cord's tables
    // reference both `actor` and `cell`, and chat's attachments `fact`
    [
        fuz_auth::AUTH_MIGRATIONS,
        fuz_cell::CELL_MIGRATIONS,
        fuz_fact::FACT_MIGRATIONS,
        crate::migrations::CORD_MIGRATIONS,
    ]
}

/// The migration chain cord applies over `kinds`, the mounted kinds' own
/// tables ([`CordKindMounts::schemas`]), in order: the base chain, then each
/// kind's namespace.
///
/// Shared by [`build_router`]'s migration run (through
/// [`cord_backend_spec`]) and the `cordd db-status` subcommand, so they can't
/// drift.
#[must_use]
pub fn cord_migration_namespaces(kinds: &[CordKindSchema]) -> Vec<fuz_db::MigrationNamespace> {
    cord_base_migration_namespaces()
        .into_iter()
        .chain(kinds.iter().map(|kind| kind.namespace))
        .collect()
}

/// The committed column map of the base chain
/// ([`cord_base_migration_namespaces`]), regenerated and drift-guarded by
/// `tests/schema_ready.rs`, which also guards each kind's fragment.
pub const CORD_BASE_EXPECTED_SCHEMA_JSON: &str = include_str!("../expected_schema.json");

/// What cord's server is over `kinds`, the mounted kinds' own tables
/// ([`CordKindMounts::schemas`]).
///
/// Its cookie, its chain ([`cord_migration_namespaces`]), what `/ready`
/// expects (the base fixture merged with each kind's fragment, so exactly the
/// tables of the namespaces that run), and the admin audit stream.
///
/// The spec takes its chain and its fixture as `&'static`; both are fixed
/// for the life of the process, so their one allocation each is leaked.
///
/// # Errors
///
/// [`StartupError::ExpectedSchema`] when an embedded fixture or fragment
/// isn't a column map (a build defect), its cause naming the file.
pub fn cord_backend_spec(kinds: &[CordKindSchema]) -> Result<AppBackendSpec, StartupError> {
    let fragments = std::iter::once((
        "expected_schema.json".to_owned(),
        CORD_BASE_EXPECTED_SCHEMA_JSON,
    ))
    .chain(kinds.iter().map(|kind| {
        (
            format!("expected_schema.{}.json", kind.namespace.name),
            kind.expected_schema_json,
        )
    }))
    .map(|(file, json)| {
        // serde_json re-reads the trailing "at line L column C", so the
        // position survives; the category becomes Data
        serde_json::from_str::<fuz_db::ExpectedSchema>(json).map_err(|error| {
            StartupError::ExpectedSchema(serde::de::Error::custom(format!("{file}: {error}")))
        })
    })
    .collect::<Result<Vec<_>, _>>()?;
    let expected = serde_json::to_string(&fuz_db::merge_expected_schemas(fragments))
        .map_err(StartupError::ExpectedSchema)?;
    Ok(AppBackendSpec {
        session_cookie_name: CORD_SESSION_COOKIE_NAME,
        migration_namespaces: cord_migration_namespaces(kinds).leak(),
        expected_schema_json: Some(expected.leak()),
        audit_sse: Some(fuz_actions::server::AuditSseSpec::DEFAULT),
        browser_gates: fuz_actions::server::BrowserGateSpec::DEFAULT,
    })
}

/// What [`build_router`] builds: the boot-only router, or the full one with
/// the composition root behind it, for the work [`crate::runtime::run_app`]
/// runs beside the server.
#[derive(Debug)]
pub enum BuiltRouter {
    /// No database: the probes alone, served with no backend.
    BootOnly(GatedRouter),
    /// A database: the composed router, carrying its backend's serve
    /// duties (`AppBackend::stack_options`: the auth cleanup, the shutdown
    /// closes, the write drain), and the app it serves over.
    Live {
        router: GatedRouter,
        app: Box<CordApp>,
    },
}

/// Build the top-level router.
///
/// Boots the spine core through `fuz_actions::server::create_app_backend` — the
/// READ COMMITTED check (the membership serialization relies on it, and it runs
/// before anything writes), the migration chain, the keeper resolved into the
/// daemon-token state `testing_cordd` injects, bootstrap availability, the
/// revocation listeners (sockets and admin audit streams), the audit-row
/// fan-out to those streams, and `/ready` — then composes cord over it.
///
/// It mounts the space kinds in `kinds` ([`crate::cord_kinds`]), migrating
/// and expecting their own tables ([`cord_backend_spec`]); the lines' joins
/// answer `ice`'s servers ([`crate::cord_lines`]); and chat's files are kept
/// under `facts_dir`, resolved and made once the database is up.
///
/// Falls back to a boot-only router (`/health` and `/` only) when
/// `DATABASE_URL` is absent, so the binary can be smoke-tested without a live
/// Postgres; it mounts no kinds, so `ice` goes unused there.
///
/// # Errors
///
/// [`StartupError`] when the spine core can't boot (pool, cookie keys,
/// isolation, migrations) or the action registry doesn't compile.
pub async fn build_router(
    env: &BaseServerEnv,
    kinds: CordKindMounts,
    ice: IceEnv,
    facts_dir: &CordFactsDir,
    backend: SpineBackendOptions,
    extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    final_action_specs_factory: Option<FinalActionSpecsFactory>,
) -> Result<BuiltRouter, StartupError> {
    let spec = cord_backend_spec(&kinds.schemas())?;
    if env.database_url.is_none() {
        return Ok(BuiltRouter::BootOnly(boot_only(env, &spec, SERVER_NAME)?));
    }

    let BootedAppBackend { backend, ready } = create_app_backend(env, &spec, backend).await?;
    let facts_dir = facts_dir.resolve().await?;
    // the spec embeds a fixture, so the boot built `/ready`
    let ready = ready.unwrap_or_default();
    if backend
        .bootstrap_available
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        tracing::info!("bootstrap is open: POST /api/account/bootstrap creates the first account");
    }
    let app = CordApp::new(backend, kinds, ice, facts_dir);

    let router = compose_full_router(
        &app,
        ready,
        extra_action_specs_factory,
        final_action_specs_factory,
    )?;
    Ok(BuiltRouter::Live {
        router,
        app: Box::new(app),
    })
}

/// Compose the full router with every subsystem wired.
fn compose_full_router(
    app: &CordApp,
    ready: Router,
    extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    final_action_specs_factory: Option<FinalActionSpecsFactory>,
) -> Result<GatedRouter, StartupError> {
    let backend = &app.backend;
    // One gate for the whole server: every route state that resolves a
    // credential takes a clone of it, and the stack's options read the same
    // allowlist, so the stack's origin check and each handler's in-handler one
    // cannot drift apart.
    let gate = backend.auth_gate();
    let stack_options = backend.stack_options();
    // One set of per-action limiters shared by the RPC and WebSocket
    // transports and the spine's auth spec set, so a caller gets one budget
    // across them, not one per surface.
    let limits = cord_action_rate_limits(backend.rate_limiters);
    let registry =
        build_action_registry(app, extra_action_specs_factory, final_action_specs_factory)?;

    // Account REST, bootstrap, and signup nest under `/api/account`. Signup
    // is invite-gated by default (`app_settings.open_signup = false`) and
    // rate-limited on both axes anyway, so the limiters already stand if an
    // instance admin opens signup.
    let api_account = backend.auth_rest_routes(gate.clone()).into_router();

    // RPC and WebSocket nest under `/api`. No role gate on the socket: it is
    // a member surface, and every server-initiated push picks its own
    // recipients: the spine's role-grant offers by account, a cord's pushes
    // and roster by its presence set's watches, admitted to its members
    // (`crate::cord_sets`), and a line's events by its seats and watches. Add
    // roles here the moment a push goes to every socket instead.
    let dispatch = backend.action_dispatch(gate.clone(), registry, &limits)?;
    let api = Router::new()
        .merge(create_rpc_router(dispatch.clone()))
        .merge(register_action_ws(
            backend.ws_route_state(dispatch, Vec::new()),
        ));

    // The admin audit-log SSE stream, mounted at its absolute path: admins
    // only, over a cookie session only (the spine defaults), since the stream
    // is a browser feed and close-on-revoke keys on the session.
    let audit_stream = backend.audit_stream_router(gate)?;

    // Every route but chat's files sits in the one `api` group, capped at 1
    // MiB and origin-checked; the body-less routes (the probes, `/ready`, the
    // audit stream) are capped too, since the cap inspects only the request
    // body.
    let api_group = RouteGroup::new(
        "api",
        probe_router(SERVER_NAME)
            .merge(ready)
            .nest("/api/account", api_account)
            .nest("/api", api)
            .merge(audit_stream),
        BodyCap::Bytes(DEFAULT_BODY_LIMIT_BYTES),
    );
    // With chat, its files in a group of their own: the upload owns its cap
    // (`crate::cord_chat_attachment_routes`), still origin-checked.
    let attachments_group = app.kinds.chat.is_some().then(|| {
        cord_chat_attachments_group(CordAttachmentsRouteState {
            gate: backend.auth_gate(),
            store: Arc::clone(&app.facts.store),
            limiters: CordAttachmentUploadLimiters::new(backend.rate_limiters),
            capacity: CordAttachmentUploadCapacity::default(),
        })
    });

    Ok(compose_stack(
        std::iter::once(api_group).chain(attachments_group),
        fallback_group(),
        &stack_options,
    ))
}

/// The action limiters, every class at the spine defaults.
///
/// `cord_invite_redeem` is also held to its own, tighter per-IP budget
/// ([`crate::invite::actions::CORD_INVITE_REDEEM_RATE_LIMIT`]) on top of the
/// shared IP class, since redeem answers whether a username is free.
#[must_use]
pub fn cord_action_rate_limits(mode: fuz_auth::RateLimiterMode) -> ActionRateLimits {
    ActionRateLimits::defaults(mode).with_method(
        "cord_invite_redeem",
        crate::invite::actions::CORD_INVITE_REDEEM_RATE_LIMIT,
    )
}

/// The action specs `cordd` mounts.
///
/// The spine's protocol actions, its account, instance-admin, and
/// role-grant-offer actions over cord's role registry and cord's offer gate,
/// then cord's own actions over the mounted `kinds` and the cords' presence
/// sets (`sets`: the spine's presence verbs among them, WebSocket-only,
/// [`crate::cord_sets`]), then each mounted kind's own verbs
/// ([`crate::cord_kinds`]): the room verbs when lines are
/// mounted (WebSocket-only, [`crate::cord_lines`]), the chat verbs when
/// chat is ([`crate::cord_chat_actions`]), and the forum verbs when the forum
/// is ([`crate::cord_forum_actions`]).
///
/// `audit`, `connection_closer` and `login_account_rate_limiter` are the
/// backend's (`AppBackend::audit_emitter`, `AppBackend::connection_closer`,
/// `AppBackend::login_account_rate_limiter`); the rate census
/// (`tests/rate_limit_census.rs`) builds the same set over inert ones, and the
/// pool census (`tests/pool_census.rs`) over a pool of one client.
///
/// # Errors
///
/// [`StartupError::Internal`] when a kind's verbs don't build
/// ([`crate::cord_kinds::CordKindSpecsError`], a build defect).
pub fn cord_server_action_specs(
    audit: Arc<fuz_auth::AuditEmitter>,
    connection_closer: Arc<dyn fuz_auth::ConnectionCloser>,
    login_account_rate_limiter: Option<Arc<fuz_auth::RateLimiter>>,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Vec<fuz_actions::ActionSpec>, StartupError> {
    let mut specs: Vec<fuz_actions::ActionSpec> = PROTOCOL_ACTION_SPECS();
    specs.extend(fuz_actions::auth_adapter::build_auth_spec_set(
        audit,
        connection_closer,
        Arc::new(crate::roles::CORD_OFFER_AUTHORIZE),
        Arc::clone(crate::roles::cord_role_registry()),
        login_account_rate_limiter,
    ));
    specs.extend(crate::cord_actions::cord_action_specs(kinds, sets));
    specs.extend(
        kinds
            .action_specs()
            .map_err(|e| StartupError::Internal(format!("kind verbs: {e}")))?,
    );
    Ok(specs)
}

/// Compile the action registry: the spine's protocol actions, its account,
/// instance-admin, and role-grant-offer actions over cord's role registry (the
/// builtins plus the cord roles, which no spine grant path confers) and
/// cord's offer gate, cord's own actions, then any extra specs from
/// `testing_cordd`, and last any it builds over that assembled list.
/// Production passes neither factory, so `fuz_testing` stays out of the
/// `cordd` graph.
fn build_action_registry(
    app: &CordApp,
    extra_action_specs_factory: Option<ExtraActionSpecsFactory>,
    final_action_specs_factory: Option<FinalActionSpecsFactory>,
) -> Result<Arc<ActionRegistry>, StartupError> {
    let specs = cord_server_action_specs(
        Arc::clone(&app.backend.audit_emitter),
        app.backend.connection_closer(),
        app.backend.login_account_rate_limiter.clone(),
        &app.kinds,
        &app.sets,
    )?;
    assemble_action_registry(
        specs,
        &app.backend,
        || Arc::new(app.clone()),
        extra_action_specs_factory,
        final_action_specs_factory,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use fuz_auth::RateLimiterMode;
    use fuz_http::InputShape;

    const FOREIGN_ORIGIN: &str = "https://elsewhere.example";

    /// Send one request from the test peer and return the status and body.
    async fn send(
        router: GatedRouter,
        method: &str,
        uri: &str,
        origin: Option<&str>,
    ) -> (StatusCode, String) {
        send_with(router, method, uri, origin, None).await
    }

    /// [`send`], optionally declaring a `Content-Length` (with no body behind
    /// it — the cap reads only the header).
    async fn send_with(
        router: GatedRouter,
        method: &str,
        uri: &str,
        origin: Option<&str>,
        content_length: Option<usize>,
    ) -> (StatusCode, String) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        if let Some(length) = content_length {
            builder = builder.header("content-length", length.to_string());
        }
        let req = builder.body(Body::empty()).expect("request builds");
        let res = router.send_for_testing(req, fuz_http::TEST_PEER).await;
        (
            res.status(),
            String::from_utf8(res.into_body().to_vec()).expect("utf8 body"),
        )
    }

    /// A full app over a lazy pool on the unreachable database: nothing here
    /// contacts one, and a handler that queries fails.
    fn lazy_app() -> CordApp {
        lazy_app_over(
            fuz_testing::UNREACHABLE_DATABASE_URL,
            RateLimiterMode::Enforced,
        )
    }

    /// The env a test router runs on; `database_url` `None` is boot-only.
    fn test_env(database_url: Option<&str>) -> BaseServerEnv {
        BaseServerEnv::from_vars(&|k| match k {
            "DATABASE_URL" => database_url.map(str::to_owned),
            "FUZ_ALLOWED_ORIGINS" => Some("http://localhost:*".to_owned()),
            "SECRET_FUZ_COOKIE_KEYS" => {
                Some("a-cookie-signing-key-that-is-long-enough-to-pass".to_owned())
            }
            // no trusted proxies: the test peer is the client
            "FUZ_TRUSTED_PROXIES" => Some(",".to_owned()),
            _ => None,
        })
        .expect("env parses")
    }

    /// The boot-only branch's router, through [`boot_only`] (the env opted
    /// in to `test_env`'s wildcard allowlist).
    fn boot_router() -> GatedRouter {
        let env = BaseServerEnv {
            allow_origin_wildcards: true,
            ..test_env(None)
        };
        boot_only(&env, &cord_spec(), SERVER_NAME).expect("the boot-only router builds")
    }

    /// The spine core built without booting (its pool is lazy), over
    /// `database_url` and `rate_limiters`, allowing `test_env`'s origins.
    fn lazy_app_over(database_url: &str, rate_limiters: RateLimiterMode) -> CordApp {
        lazy_app_mounting(database_url, rate_limiters, CordKindMounts::ALL)
    }

    /// [`lazy_app_over`], mounting `mounts`.
    fn lazy_app_mounting(
        database_url: &str,
        rate_limiters: RateLimiterMode,
        mounts: CordKindMounts,
    ) -> CordApp {
        CordApp::new(
            fuz_testing::test_app_backend(
                &cord_spec(),
                fuz_testing::TestAppBackendOptions {
                    database_url,
                    rate_limiters,
                    ..fuz_testing::TestAppBackendOptions::inert(test_env(None).allowed_origins)
                },
            ),
            mounts,
            IceEnv::default(),
            std::env::temp_dir().join("cord_server_router_facts"),
        )
    }

    fn full_router() -> GatedRouter {
        full_router_over(&lazy_app())
    }

    fn full_router_over(app: &CordApp) -> GatedRouter {
        let ready = fuz_http::ready_router(fuz_http::ReadyRouteState {
            pool: app.backend.pool.clone(),
            expected: Arc::new(expected_ready_schema()),
        });
        compose_full_router(app, ready, None, None).expect("router composes")
    }

    fn expected_ready_schema() -> fuz_db::ExpectedSchema {
        fuz_actions::server::parse_expected_schema(
            cord_spec()
                .expected_schema_json
                .expect("the spec embeds a fixture"),
        )
        .expect("committed fixture parses")
    }

    /// The spec `cordd` boots, over every kind's own tables.
    fn cord_spec() -> AppBackendSpec {
        cord_backend_spec(&CordKindMounts::ALL.schemas()).expect("the spec builds")
    }

    /// Which namespaces refuse a boot over an edited entry, and which only warn.
    #[test]
    fn the_chains_modes() {
        let modes: Vec<_> = cord_migration_namespaces(&CordKindMounts::ALL.schemas())
            .iter()
            .map(|ns| (ns.name, ns.editable))
            .collect();
        assert_eq!(
            modes,
            [
                ("fuz_auth", false),
                ("fuz_cell", true),
                ("fuz_facts", false),
                ("cord", true),
                ("cord_chat", true),
                ("cord_forum", true),
            ]
        );
    }

    const TESTING_KIND_NAMESPACE: fuz_db::MigrationNamespace = fuz_db::MigrationNamespace::new(
        "cord_testing_kind",
        &[fuz_db::Migration {
            name: "cord_testing_kind_probe",
            sql: "CREATE TABLE cord_testing_kind_probe (id UUID PRIMARY KEY)",
        }],
    );

    /// A kind's own tables, for the spec over a kind that has them; its
    /// fragment also names a base table's column, so the merge's union is
    /// under test (only the spec is built here, so the namespace needn't add
    /// it).
    const TESTING_KIND: CordKindSchema = CordKindSchema {
        namespace: TESTING_KIND_NAMESPACE,
        expected_schema_json: r#"{"cord_testing_kind_probe": ["id"], "cell": ["note"]}"#,
    };

    /// A mount set runs the base chain, then chat's namespace when chat is
    /// mounted, then the forum's when it is, and expects the base fixture
    /// merged with each mounted kind's fragment.
    #[test]
    fn the_chain_follows_the_kind_mounts() {
        let base = fuz_actions::server::parse_expected_schema(CORD_BASE_EXPECTED_SCHEMA_JSON)
            .expect("the base fixture parses");
        for line in [true, false] {
            for chat in [true, false] {
                for forum in [true, false] {
                    let mounts = CordKindMounts { line, chat, forum };
                    let spec = cord_backend_spec(&mounts.schemas()).expect("the spec builds");
                    let names: Vec<&str> =
                        spec.migration_namespaces.iter().map(|ns| ns.name).collect();
                    let expected = fuz_actions::server::parse_expected_schema(
                        spec.expected_schema_json.expect("a fixture"),
                    )
                    .expect("parses");
                    let mut expected_names = vec!["fuz_auth", "fuz_cell", "fuz_facts", "cord"];
                    let mut expected_len = base.len();
                    if chat {
                        expected_names.push("cord_chat");
                        for table in [
                            "cord_chat_message",
                            "cord_chat_space",
                            "cord_chat_revision",
                            "cord_chat_mention",
                            "cord_chat_reaction",
                            "cord_chat_attachment",
                        ] {
                            assert!(expected.contains_key(table), "{table}");
                        }
                        expected_len += 6;
                    } else {
                        assert!(!expected.contains_key("cord_chat_space"));
                    }
                    if forum {
                        expected_names.push("cord_forum");
                        for table in [
                            "cord_forum_space",
                            "cord_forum_thread",
                            "cord_forum_post",
                            "cord_forum_thread_read",
                            "cord_forum_post_read",
                            "cord_forum_revision",
                            "cord_forum_mention",
                        ] {
                            assert!(expected.contains_key(table), "{table}");
                        }
                        expected_len += 7;
                    } else {
                        assert!(!expected.contains_key("cord_forum_space"));
                    }
                    assert_eq!(names, expected_names);
                    assert_eq!(expected.len(), expected_len);
                    if !chat && !forum {
                        assert_eq!(spec.migration_namespaces, cord_base_migration_namespaces());
                        assert_eq!(expected, base);
                    }
                }
            }
        }
    }

    /// A kind's namespace runs after the base chain, and `/ready` expects the
    /// base fixture merged with its fragment.
    #[test]
    fn a_kind_with_tables_appends_its_namespace_and_its_fragment() {
        let spec = cord_backend_spec(&[TESTING_KIND]).expect("the spec builds");
        let names: Vec<&str> = spec.migration_namespaces.iter().map(|ns| ns.name).collect();
        assert_eq!(
            names,
            [
                "fuz_auth",
                "fuz_cell",
                "fuz_facts",
                "cord",
                "cord_testing_kind"
            ]
        );
        let expected = fuz_actions::server::parse_expected_schema(
            spec.expected_schema_json.expect("a fixture"),
        )
        .expect("parses");
        let base = fuz_actions::server::parse_expected_schema(CORD_BASE_EXPECTED_SCHEMA_JSON)
            .expect("the base fixture parses");
        assert_eq!(expected["cord_testing_kind_probe"], ["id"]);
        let mut cell = base["cell"].clone();
        cell.push("note".to_owned());
        cell.sort_unstable();
        assert_eq!(expected["cell"], cell);
        assert_eq!(expected.len(), base.len() + 1);
    }

    /// A malformed fragment refuses the spec, as a malformed fixture does.
    #[test]
    fn a_malformed_fragment_refuses_the_spec() {
        let malformed = CordKindSchema {
            expected_schema_json: "[]",
            ..TESTING_KIND
        };
        let error = cord_backend_spec(&[malformed]).expect_err("refused");
        assert!(matches!(error, StartupError::ExpectedSchema(_)), "{error}");
        let cause = std::error::Error::source(&error)
            .expect("the parse error is the cause")
            .to_string();
        assert!(
            cause.starts_with("expected_schema.cord_testing_kind.json: "),
            "{cause}"
        );
        assert_eq!(error.exit_code(), 1);
    }

    /// Each kind's namespace is its own, under `cord_`: a duplicate would
    /// boot silently, running its chain once, and one named `cord` would
    /// boot to a misleading `binary-older-than-db` against the base's rows.
    #[test]
    fn each_kind_namespace_is_its_own_under_cord() {
        let names: Vec<&str> = CordKindMounts::ALL
            .schemas()
            .iter()
            .map(|kind| kind.namespace.name)
            .collect();
        let mut unique = names.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), names.len(), "a namespace twice: {names:?}");
        for name in names {
            // `cord_` rules out the base namespace, `cord`, too
            assert!(name.starts_with("cord_"), "{name}");
        }
    }

    /// The boot-only branch refuses a wildcard allowlist without the opt-in,
    /// as the full boot does, before any database exists — and boots with it.
    #[tokio::test]
    async fn boot_only_refuses_a_wildcard_origin_without_the_opt_in() {
        let options = || {
            SpineBackendOptions::production(
                Arc::new(fuz_auth::Argon2idHasher::new()),
                fuz_auth::AuthCleanupSchedule::Off,
            )
        };
        // `test_env`'s allowlist is `http://localhost:*`, with no opt-in
        let message = match build_router(
            &test_env(None),
            CordKindMounts::ALL,
            IceEnv::default(),
            &CordFactsDir::UnderHome,
            options(),
            None,
            None,
        )
        .await
        {
            Err(StartupError::Config(message)) => message,
            Err(other) => other.to_string(),
            Ok(_) => String::new(),
        };
        assert!(
            message.starts_with("FUZ_ALLOWED_ORIGINS holds a wildcard entry"),
            "{message:?}"
        );
        let opted_in = BaseServerEnv {
            allow_origin_wildcards: true,
            ..test_env(None)
        };
        let built = build_router(
            &opted_in,
            CordKindMounts::ALL,
            IceEnv::default(),
            &CordFactsDir::UnderHome,
            options(),
            None,
            None,
        )
        .await;
        assert!(matches!(built, Ok(BuiltRouter::BootOnly(_))));
    }

    #[tokio::test]
    async fn boot_only_router_serves_health() {
        let (status, body) = send(boot_router(), "GET", "/health", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, r#"{"status":"ok"}"#);
    }

    #[tokio::test]
    async fn boot_only_router_mounts_no_api_or_ready() {
        for uri in ["/api/rpc", "/api/account/status", "/ready"] {
            let (status, _) = send(boot_router(), "GET", uri, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{uri} must not be mounted");
        }
    }

    #[tokio::test]
    async fn full_router_serves_health_and_falls_back_to_not_found() {
        let (status, body) = send(full_router(), "GET", "/health", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, r#"{"status":"ok"}"#);
        let (status, _) = send(full_router(), "GET", "/api/nope", None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn full_router_rejects_disallowed_origins() {
        // the origin gate runs before any handler, so no DB is needed
        for (method, uri) in [
            ("POST", "/api/rpc"),
            ("GET", "/api/rpc"),
            ("POST", "/api/account/login"),
            ("POST", "/api/account/bootstrap"),
            ("POST", "/api/account/signup"),
            ("GET", "/api/ws"),
            ("GET", "/api/admin/audit/stream"),
            ("POST", "/api/attachments"),
            ("GET", "/api/attachments/a/b/c/0"),
        ] {
            let (status, _) = send(full_router(), method, uri, Some(FOREIGN_ORIGIN)).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}");
        }
    }

    /// Both routers, full and boot-only, labelled for the assertion messages.
    fn both_routers() -> [(&'static str, GatedRouter); 2] {
        [("full", full_router()), ("boot-only", boot_router())]
    }

    #[tokio::test]
    async fn a_foreign_origin_is_refused_on_the_probes_and_unrouted_paths() {
        for (label, router) in both_routers() {
            for uri in ["/health", "/", "/nope", "/api/nope"] {
                let (status, body) = send(router.clone(), "GET", uri, Some(FOREIGN_ORIGIN)).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{label} {uri}: {body}");
                assert_eq!(body, r#"{"error":"forbidden_origin"}"#, "{label} {uri}");
            }
        }
    }

    #[tokio::test]
    async fn an_absent_or_allowed_origin_passes_the_check() {
        for (label, router) in both_routers() {
            for origin in [None, Some("http://localhost:5173")] {
                let (status, _) = send(router.clone(), "GET", "/health", origin).await;
                assert_eq!(status, StatusCode::OK, "{label} {origin:?}");
                let (status, _) = send(router.clone(), "GET", "/nope", origin).await;
                assert_eq!(status, StatusCode::NOT_FOUND, "{label} {origin:?}");
            }
        }
    }

    #[tokio::test]
    async fn a_declared_over_cap_body_is_413_ahead_of_the_origin_check() {
        let over_cap = Some(DEFAULT_BODY_LIMIT_BYTES + 1);
        for (label, router) in both_routers() {
            for uri in ["/health", "/nope", "/api/nope"] {
                let (status, body) =
                    send_with(router.clone(), "POST", uri, Some(FOREIGN_ORIGIN), over_cap).await;
                assert_eq!(
                    status,
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "{label} {uri}: {body}"
                );
            }
        }
        // and on the API itself
        for uri in ["/api/rpc", "/api/account/login"] {
            let (status, body) =
                send_with(full_router(), "POST", uri, Some(FOREIGN_ORIGIN), over_cap).await;
            assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{uri}: {body}");
        }
    }

    /// Chat's files mount with chat: anonymously, the upload and the read
    /// ask for a credential (none resolves without a database), and the
    /// upload refuses a body a browser sends cross-origin without a
    /// preflight at the group, ahead of everything; without chat, neither
    /// route is there.
    #[tokio::test]
    async fn the_attachment_routes_mount_with_chat() {
        let attachment = |method: &str, uri: &str, content_type: Option<&str>| {
            let mut builder = Request::builder()
                .method(method)
                .uri(uri)
                .header("origin", "http://localhost:5173");
            if let Some(content_type) = content_type {
                builder = builder.header("content-type", content_type);
            }
            builder.body(Body::empty()).expect("request builds")
        };
        let upload = "/api/attachments?cord_id=11111111-1111-4111-8111-111111111111\
                      &space_id=11111111-1111-4111-8111-111111111111&name=a&content_type=a/b";
        let read = "/api/attachments/a/b/c/0";
        let with = full_router();
        for (req, status) in [
            (
                attachment("POST", upload, Some("application/octet-stream")),
                StatusCode::UNAUTHORIZED,
            ),
            (attachment("GET", read, None), StatusCode::UNAUTHORIZED),
            (
                attachment("POST", upload, Some("text/plain")),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
            (
                attachment("POST", upload, None),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
        ] {
            let res = with
                .clone()
                .send_for_testing(req, fuz_http::TEST_PEER)
                .await;
            assert_eq!(res.status(), status);
        }
        let without = full_router_over(&lazy_app_mounting(
            fuz_testing::UNREACHABLE_DATABASE_URL,
            RateLimiterMode::Enforced,
            CordKindMounts {
                chat: false,
                ..CordKindMounts::ALL
            },
        ));
        for req in [
            attachment("POST", upload, Some("application/octet-stream")),
            attachment("GET", read, None),
        ] {
            let res = without
                .clone()
                .send_for_testing(req, fuz_http::TEST_PEER)
                .await;
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test]
    async fn audit_stream_requires_authentication() {
        // no credential resolves without a DB round trip, so the gate refuses
        // before any query
        for origin in [None, Some("http://localhost:5173")] {
            let (status, body) =
                send(full_router(), "GET", "/api/admin/audit/stream", origin).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "origin {origin:?}");
            assert!(body.contains("authentication_required"), "{body}");
        }
    }

    #[test]
    fn redeem_gets_its_own_limiter_only_when_enforced() {
        let enforced = cord_action_rate_limits(RateLimiterMode::Enforced);
        assert!(enforced.method("cord_invite_redeem").is_some());
        // no other method carries a budget of its own
        assert!(enforced.method("cord_invite_preview").is_none());
        // `testing_cordd`'s mode, so the cross suite redeems unthrottled
        let disabled = cord_action_rate_limits(RateLimiterMode::DisabledForTesting);
        assert!(disabled.method("cord_invite_redeem").is_none());
        // the declaration names a mounted, IP-classed method, in every mode
        let registry = build_action_registry(&lazy_app(), None, None).expect("registry compiles");
        enforced
            .check_methods(&registry)
            .expect("enforced budget is valid");
        disabled
            .check_methods(&registry)
            .expect("disabled budget is valid");
    }

    /// POST one JSON-RPC request from `peer` and return the HTTP status and
    /// the response body.
    async fn post_rpc(
        router: GatedRouter,
        peer: &str,
        body: &serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .expect("request builds");
        let peer = peer.parse().expect("peer parses");
        let res = router.send_for_testing(req, peer).await;
        (
            res.status(),
            serde_json::from_slice(res.body()).expect("a JSON-RPC response"),
        )
    }

    /// Redeem through the whole router and the spine's dispatcher, which
    /// needs a live connection (it opens redeem's transaction before the
    /// handler runs) but no schema: an empty token is refused at params
    /// validation, after the limiters charge and before any query. So the
    /// test's database is a bare one of its own.
    #[tokio::test]
    async fn redeem_refuses_past_its_budget_per_ip() {
        use crate::invite::actions::CORD_INVITE_REDEEM_RATE_LIMIT_MAX_ATTEMPTS;

        let db = fuz_testing::TestingDbOptions {
            suite: "cord_server_router",
            migrations: &[],
            setup_sql: None,
            engine: fuz_testing::TestEngine::Any,
        }
        .open()
        .await;
        let app = lazy_app_over(db.url(), RateLimiterMode::Enforced);
        let router = full_router_over(&app);
        let redeem = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "cord_invite_redeem",
            "params": { "token": "", "username": "newcomer" },
        });
        for attempt in 0..CORD_INVITE_REDEEM_RATE_LIMIT_MAX_ATTEMPTS {
            let (status, body) = post_rpc(router.clone(), "203.0.113.7:50000", &redeem).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "attempt {attempt}: {body}");
            assert_eq!(body["error"]["code"], -32602, "{body}");
            assert!(body["error"].get("data").is_none(), "no reason: {body}");
        }
        let (status, body) = post_rpc(router.clone(), "203.0.113.7:50000", &redeem).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
        assert_eq!(body["error"]["code"], -32006, "{body}");
        assert!(
            body["error"]["data"]["retry_after"].as_u64().is_some(),
            "{body}"
        );
        // another IP keeps its own budget
        let (status, body) = post_rpc(router, "198.51.100.9:50000", &redeem).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }

    #[test]
    fn expected_schema_parses_and_covers_the_migration_chain() {
        let schema = expected_ready_schema();
        // the tracker must be expected, so a never-migrated DB fails readiness
        for table in [
            "schema_version",
            "account",
            "actor",
            "auth_session",
            "cell",
            "cell_grant",
            "fact",
            "fact_holder",
            "cord_invite",
        ] {
            assert!(
                schema.contains_key(table),
                "expected_schema.json lacks {table}"
            );
        }
    }

    #[test]
    fn action_registry_compiles_with_the_spine_surface() {
        let app = lazy_app();
        let registry = build_action_registry(&app, None, None).expect("registry compiles");
        for method in ["heartbeat", "account_verify", "admin_account_list"] {
            assert!(registry.get(method).is_some(), "missing action {method}");
        }
        // every cord spec, however the list grows
        for spec in crate::cord_actions::cord_action_specs(&app.kinds, &app.sets) {
            assert!(
                registry.get(spec.method).is_some(),
                "missing action {}",
                spec.method
            );
        }
    }

    #[test]
    fn extra_action_specs_factory_folds_into_the_registry() {
        let factory: ExtraActionSpecsFactory = Box::new(|_app, runtime| {
            assert_eq!(runtime.session_cookie_name, CORD_SESSION_COOKIE_NAME);
            Ok(vec![fuz_actions::public_no_db_spec(
                "_testing_seam_probe",
                InputShape::Object,
                |_params, _ctx| Box::pin(async { Ok(serde_json::json!({})) }),
            )])
        });
        let app = lazy_app();
        let registry = build_action_registry(&app, Some(factory), None).expect("registry compiles");
        assert!(registry.get("_testing_seam_probe").is_some());
        // the spine surface is still there alongside the extra spec
        assert!(registry.get("account_verify").is_some());

        let without = build_action_registry(&app, None, None).expect("registry compiles");
        assert!(without.get("_testing_seam_probe").is_none());
    }

    /// The final factory sees the assembled list, the extra specs included,
    /// and what it returns mounts after them.
    #[test]
    fn final_action_specs_factory_sees_the_assembled_specs() {
        let extra: ExtraActionSpecsFactory = Box::new(|_app, _runtime| {
            Ok(vec![fuz_actions::public_no_db_spec(
                "_testing_seam_probe",
                InputShape::Object,
                |_params, _ctx| Box::pin(async { Ok(serde_json::json!({})) }),
            )])
        });
        let seen = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
        let seen_by_factory = Arc::clone(&seen);
        let last: FinalActionSpecsFactory = Box::new(move |mounted| {
            *seen_by_factory.lock().expect("lock") = mounted.iter().map(|s| s.method).collect();
            vec![fuz_actions::public_no_db_spec(
                "_testing_final_probe",
                InputShape::Object,
                |_params, _ctx| Box::pin(async { Ok(serde_json::json!({})) }),
            )]
        });
        let registry =
            build_action_registry(&lazy_app(), Some(extra), Some(last)).expect("registry compiles");
        assert!(registry.get("_testing_final_probe").is_some());

        let seen = seen.lock().expect("lock");
        for method in [
            "heartbeat",
            "account_verify",
            "cord_create",
            "_testing_seam_probe",
        ] {
            assert!(seen.contains(&method), "the factory didn't see {method}");
        }
        assert!(!seen.contains(&"_testing_final_probe"));
    }

    /// The probes are the spine's, named for `cordd`.
    #[tokio::test]
    async fn the_root_names_the_server() {
        for (label, router) in both_routers() {
            let (status, body) = send(router, "GET", "/", None).await;
            assert_eq!(status, StatusCode::OK, "{label}");
            assert_eq!(body, "cordd (rust) — see /health\n", "{label}");
        }
    }
}
