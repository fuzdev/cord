//! A space kind's own tables migrate, and `/ready` expects them, only while
//! the kind is mounted (`migrations` §Kind namespaces).
//!
//! No kind has tables yet, so the suite boots the spine core through
//! `create_app_backend` over `router::cord_backend_spec` with a test-only
//! kind (`cord_testing_kind`, one table referencing the base chain's `cell`)
//! or with none, on a bare database of its own, and reads what the boot
//! migrated and what its `/ready` expects. `/ready`'s check is the spine's
//! drift check over the spec's expected map, run here directly.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use cord_server::migrations::CordKindSchema;
use cord_server::router::cord_backend_spec;
use fuz_actions::server::{BootedAppBackend, SpineBackendOptions, create_app_backend};
use fuz_db::{
    ExpectedSchema, Migration, MigrationNamespace, Pool, check_schema_drift, query_ready_columns,
};
use fuz_testing::{TestDb, TestingDbOptions};

const TESTING_KIND_NAMESPACE: &str = "cord_testing_kind";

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
        ..common::DB
    }
    .open()
    .await
}

/// What a boot over `kinds` left: its pool, and the map its `/ready` expects.
struct Booted {
    pool: Pool,
    expected: ExpectedSchema,
}

/// Boot the spine core on `db` over cord's spec for `kinds`, as
/// `build_router` does.
async fn boot(db: &TestDb, kinds: &[CordKindSchema]) -> Booted {
    let url = db.url().to_owned();
    let env = fuz_http::BaseServerEnv::from_vars(
        &|k| match k {
            "DATABASE_URL" => Some(url.clone()),
            "SECRET_FUZ_COOKIE_KEYS" => Some("k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH)),
            "FUZ_ALLOWED_ORIGINS" => Some("http://localhost".to_owned()),
            "CORD_TRUSTED_PROXIES" => Some(",".to_owned()),
            _ => None,
        },
        cord_server::runtime::ENV_OPTIONS,
    )
    .expect("the env reads");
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

async fn probe_table_exists(pool: &Pool) -> bool {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT to_regclass('public.cord_testing_kind_probe') IS NOT NULL",
            &[],
        )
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

    assert!(probe_table_exists(&booted.pool).await);
    assert_eq!(applied_kind_migrations(&booted.pool).await, 1);
    assert!(booted.expected.contains_key("cord_testing_kind_probe"));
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

    assert!(!probe_table_exists(&booted.pool).await);
    assert_eq!(applied_kind_migrations(&booted.pool).await, 0);
    assert!(!booted.expected.contains_key("cord_testing_kind_probe"));
    assert!(is_ready(&booted).await);
}

#[tokio::test]
async fn unmounting_a_kind_leaves_its_tables_and_stays_ready() {
    let db = bare_db().await;
    let mounted = boot(&db, &[TESTING_KIND]).await;
    assert!(is_ready(&mounted).await);
    drop(mounted);

    let unmounted = boot(&db, &[]).await;
    assert!(probe_table_exists(&unmounted.pool).await);
    assert_eq!(applied_kind_migrations(&unmounted.pool).await, 1);
    assert!(!unmounted.expected.contains_key("cord_testing_kind_probe"));
    assert!(
        is_ready(&unmounted).await,
        "`/ready` ignores the unmounted kind's leftover table"
    );

    // mounting it again finds its chain applied
    let remounted = boot(&db, &[TESTING_KIND]).await;
    assert_eq!(applied_kind_migrations(&remounted.pool).await, 1);
    assert!(is_ready(&remounted).await);
}
