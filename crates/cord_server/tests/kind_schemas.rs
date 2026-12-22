//! A space kind's own tables migrate, and `/ready` expects them, only while
//! the kind is mounted (`migrations` §Kind namespaces).
//!
//! The suite boots the spine core through `create_app_backend` over
//! `router::cord_backend_spec` with a test-only kind (`cord_testing_kind`,
//! one table referencing the base chain's `cell`) or with none, on a bare
//! database of its own, and reads what the boot migrated and what its
//! `/ready` expects. `/ready`'s check is the spine's drift check over the
//! spec's expected map, run here directly.
//!
//! Chat and the forum, the kinds with tables, are checked through
//! `build_router` itself: mounted, their tables migrate and `GET /ready`
//! answers `503` once one of their columns is gone; unmounted, they don't
//! migrate and `/ready` stays `200`.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::migrations::CordKindSchema;
use cord_server::router::{BuiltRouter, build_router, cord_backend_spec};
use fuz_actions::server::{BootedAppBackend, SpineBackendOptions, create_app_backend};
use fuz_db::{
    ExpectedSchema, Migration, MigrationNamespace, Pool, check_schema_drift, query_ready_columns,
};
use fuz_testing::{TestDb, TestDir, TestingDbOptions};

const TESTING_KIND_NAMESPACE: &str = "cord_testing_kind";

/// The table `TESTING_KIND` migrates.
const PROBE_TABLE: &str = "cord_testing_kind_probe";

const TESTING_KIND: CordKindSchema = CordKindSchema {
    namespace: MigrationNamespace::new(
        TESTING_KIND_NAMESPACE,
        &[Migration {
            name: "cord_testing_kind_probe",
            sql: "CREATE TABLE IF NOT EXISTS cord_testing_kind_probe (
                id UUID PRIMARY KEY,
                space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
                body TEXT NOT NULL
            )",
        }],
    ),
    expected_schema_json: r#"{"cord_testing_kind_probe": ["body", "id", "space_id"]}"#,
};

/// A database with nothing migrated: the boot under test runs the chain.
async fn bare_db() -> TestDb {
    TestingDbOptions {
        migrations: &[],
        ..crate::common::DB
    }
    .open()
    .await
}

/// What a boot over `kinds` left: its pool, and the map its `/ready` expects.
struct Booted {
    pool: Pool,
    expected: ExpectedSchema,
}

/// The env a boot on `db` reads.
fn env_for(db: &TestDb) -> fuz_http::BaseServerEnv {
    let url = db.url().to_owned();
    fuz_http::BaseServerEnv::from_vars(&|k| match k {
        "DATABASE_URL" => Some(url.clone()),
        "SECRET_FUZ_COOKIE_KEYS" => Some("k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH)),
        "FUZ_ALLOWED_ORIGINS" => Some("http://localhost".to_owned()),
        "FUZ_TRUSTED_PROXIES" => Some(",".to_owned()),
        _ => None,
    })
    .expect("the env reads")
}

/// Boot the spine core on `db` over cord's spec for `kinds`, as
/// `build_router` does.
async fn boot(db: &TestDb, kinds: &[CordKindSchema]) -> Booted {
    let env = env_for(db);
    let spec = cord_backend_spec(kinds).expect("the spec builds");
    let BootedAppBackend { backend, ready } = create_app_backend(
        &env,
        &spec,
        SpineBackendOptions::production(
            Arc::new(fuz_auth::Argon2idHasher::new()),
            fuz_auth::AuthCleanupSchedule::Off,
        ),
    )
    .await
    .expect("the boot succeeds");
    assert!(
        ready.is_some(),
        "the spec embeds a fixture, so `/ready` is built"
    );
    let expected = fuz_actions::server::parse_expected_schema(
        spec.expected_schema_json
            .expect("the spec embeds a fixture"),
    )
    .expect("the merged map parses");
    Booted {
        pool: backend.pool,
        expected,
    }
}

/// Whether `/ready` over `booted` would answer 200: the live database has
/// every table and column it expects.
async fn is_ready(booted: &Booted) -> bool {
    let client = booted.pool.get().await.expect("pool.get");
    let live = query_ready_columns(&client, "public")
        .await
        .expect("read the live columns");
    check_schema_drift(&live, &booted.expected).ok
}

async fn table_exists(pool: &Pool, table: &str) -> bool {
    pool.get()
        .await
        .expect("pool.get")
        .query_one("SELECT to_regclass('public.' || $1) IS NOT NULL", &[&table])
        .await
        .expect("query the table")
        .get(0)
}

async fn applied_kind_migrations(pool: &Pool) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM schema_version WHERE namespace = $1",
            &[&TESTING_KIND_NAMESPACE],
        )
        .await
        .expect("read the tracker")
        .get(0)
}

#[tokio::test]
async fn a_mounted_kind_migrates_and_is_expected() {
    let db = bare_db().await;
    let booted = boot(&db, &[TESTING_KIND]).await;

    assert!(table_exists(&booted.pool, PROBE_TABLE).await);
    assert_eq!(applied_kind_migrations(&booted.pool).await, 1);
    assert!(booted.expected.contains_key(PROBE_TABLE));
    assert!(is_ready(&booted).await);

    // `/ready` expects the kind's columns: one gone fails it
    booted
        .pool
        .get()
        .await
        .expect("pool.get")
        .batch_execute("ALTER TABLE cord_testing_kind_probe DROP COLUMN body")
        .await
        .expect("drop a column");
    assert!(
        !is_ready(&booted).await,
        "a missing kind column fails readiness"
    );
}

#[tokio::test]
async fn an_unmounted_kind_neither_migrates_nor_is_expected() {
    let db = bare_db().await;
    let booted = boot(&db, &[]).await;

    assert!(!table_exists(&booted.pool, PROBE_TABLE).await);
    assert_eq!(applied_kind_migrations(&booted.pool).await, 0);
    assert!(!booted.expected.contains_key(PROBE_TABLE));
    assert!(is_ready(&booted).await);
}

#[tokio::test]
async fn unmounting_a_kind_leaves_its_tables_and_stays_ready() {
    let db = bare_db().await;
    let mounted = boot(&db, &[TESTING_KIND]).await;
    assert!(is_ready(&mounted).await);
    drop(mounted);

    let unmounted = boot(&db, &[]).await;
    assert!(table_exists(&unmounted.pool, PROBE_TABLE).await);
    assert_eq!(applied_kind_migrations(&unmounted.pool).await, 1);
    assert!(!unmounted.expected.contains_key(PROBE_TABLE));
    assert!(
        is_ready(&unmounted).await,
        "`/ready` ignores the unmounted kind's leftover table"
    );

    // mounting it again finds its chain applied
    let remounted = boot(&db, &[TESTING_KIND]).await;
    assert_eq!(applied_kind_migrations(&remounted.pool).await, 1);
    assert!(is_ready(&remounted).await);
}

/// `build_router` on `db` with the kinds in `mounts`, its facts under
/// `facts_dir`, and its pool.
async fn build(
    db: &TestDb,
    facts_dir: &TestDir,
    mounts: CordKindMounts,
) -> (fuz_http::GatedRouter, Pool) {
    let built = build_router(
        &env_for(db),
        mounts,
        fuz_actions::room::IceEnv::default(),
        &cord_server::runtime::CordFactsDir::At(facts_dir.path().to_path_buf()),
        SpineBackendOptions::production(
            Arc::new(fuz_testing::TestingArgon2idHasher::new()),
            fuz_auth::AuthCleanupSchedule::Off,
        ),
        None,
        None,
    )
    .await
    .expect("the router builds");
    let BuiltRouter::Live { router, app } = built else {
        panic!("a database URL builds the live router");
    };
    (router, app.backend.pool.clone())
}

/// `GET /ready`'s status.
async fn ready_status(router: &fuz_http::GatedRouter) -> StatusCode {
    let req = Request::builder()
        .uri("/ready")
        .body(Body::empty())
        .expect("request builds");
    router
        .clone()
        .send_for_testing(req, fuz_http::TEST_PEER)
        .await
        .status()
}

#[tokio::test]
async fn build_router_with_chat_migrates_and_expects_its_tables() {
    let facts_dir = TestDir::new("cord_kind_schemas_facts");
    let db = bare_db().await;
    let (router, pool) = build(&db, &facts_dir, CordKindMounts::ALL).await;
    assert!(table_exists(&pool, "cord_chat_message").await);
    assert!(table_exists(&pool, "cord_chat_space").await);
    assert!(table_exists(&pool, "cord_forum_space").await);
    assert_eq!(ready_status(&router).await, StatusCode::OK);

    pool.get()
        .await
        .expect("pool.get")
        // the indexes keyed on it or a later column first: pglet rebuilds no
        // index on a column drop
        .batch_execute(
            "DROP INDEX cord_chat_message_deleted_by_idx;
             DROP INDEX cord_chat_message_space_author_nonce_unique;
             ALTER TABLE cord_chat_message DROP COLUMN deleted_by",
        )
        .await
        .expect("drop a column");
    // the answer above serves for this long
    tokio::time::sleep(fuz_http::READY_ANSWER_TTL).await;
    assert_eq!(
        ready_status(&router).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "a missing chat column fails readiness"
    );
}

#[tokio::test]
async fn build_router_with_the_forum_expects_its_counter() {
    let facts_dir = TestDir::new("cord_kind_schemas_facts");
    let db = bare_db().await;
    let (router, pool) = build(&db, &facts_dir, CordKindMounts::ALL).await;
    assert!(table_exists(&pool, "cord_forum_space").await);
    assert_eq!(ready_status(&router).await, StatusCode::OK);

    pool.get()
        .await
        .expect("pool.get")
        .batch_execute(
            "ALTER TABLE cord_forum_space DROP CONSTRAINT cord_forum_space_last_seq_nonnegative;
             ALTER TABLE cord_forum_space DROP COLUMN last_seq",
        )
        .await
        .expect("drop a column");
    // the answer above serves for this long
    tokio::time::sleep(fuz_http::READY_ANSWER_TTL).await;
    assert_eq!(
        ready_status(&router).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "a missing forum column fails readiness"
    );
}

/// How many of `namespace`'s migrations the tracker records.
async fn applied(pool: &Pool, namespace: &str) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM schema_version WHERE namespace = $1",
            &[&namespace],
        )
        .await
        .expect("read the tracker")
        .get(0)
}

#[tokio::test]
async fn build_router_without_chat_leaves_its_tables_out() {
    let facts_dir = TestDir::new("cord_kind_schemas_facts");
    let db = bare_db().await;
    let (router, pool) = build(
        &db,
        &facts_dir,
        CordKindMounts {
            chat: false,
            ..CordKindMounts::ALL
        },
    )
    .await;
    assert!(!table_exists(&pool, "cord_chat_message").await);
    assert!(!table_exists(&pool, "cord_chat_space").await);
    assert!(table_exists(&pool, "cord_forum_space").await);
    assert_eq!(applied(&pool, "cord_chat").await, 0);
    assert_eq!(ready_status(&router).await, StatusCode::OK);
}

#[tokio::test]
async fn build_router_without_the_forum_leaves_its_tables_out() {
    let facts_dir = TestDir::new("cord_kind_schemas_facts");
    let db = bare_db().await;
    let (router, pool) = build(
        &db,
        &facts_dir,
        CordKindMounts {
            forum: false,
            ..CordKindMounts::ALL
        },
    )
    .await;
    assert!(!table_exists(&pool, "cord_forum_space").await);
    assert!(table_exists(&pool, "cord_chat_space").await);
    assert_eq!(applied(&pool, "cord_forum").await, 0);
    assert_eq!(ready_status(&router).await, StatusCode::OK);
}
