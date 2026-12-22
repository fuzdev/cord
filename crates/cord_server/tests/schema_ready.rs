//! Schema-readiness fixtures and drift checks for `cord_server`.
//!
//! Generates and guards what the `/ready` probe embeds
//! (`router::cord_backend_spec` merges them): the committed
//! `expected_schema.json`, the column map of the base chain every mount set
//! runs (`cord_base_migration_namespaces()`), and per space kind with tables
//! of its own, `expected_schema.<namespace>.json`, the columns its namespace
//! adds to that base. Each is bootstrapped on a fresh database, then the
//! spine's shared `fuz_testing::assert_expected_schema_fixture` and
//! `assert_expected_schema_fragment` either rewrite the file
//! (`UPDATE_SCHEMA_READY=1`) or assert the committed copy still matches a
//! fresh bootstrap.
//!
//! It runs in plain `cargo test` over databases of its own
//! (`crate::common::DB`: pglet by default, PostgreSQL under
//! `FUZ_TEST_POSTGRES_URL`); the column map is the same on either engine.
//!
//! ```bash
//! cargo test -p cord_server --test suite schema_ready::
//! # regenerate after an intentional schema change:
//! UPDATE_SCHEMA_READY=1 cargo test -p cord_server --test suite schema_ready::
//! ```

use std::path::PathBuf;

use crate::common::DB;
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::router::cord_migration_namespaces;
use fuz_testing::{
    TestingDbOptions, assert_expected_schema_fixture, assert_expected_schema_fragment,
};

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(name)
}

#[tokio::test]
async fn committed_expected_schema_matches_fresh_bootstrap() {
    // the base chain every mount set runs, on a freshly reset schema
    let pool = DB.open().await;
    assert_expected_schema_fixture(&pool, &fixture_path("expected_schema.json")).await;
}

#[tokio::test]
async fn each_kind_fragment_matches_what_its_namespace_adds() {
    let base = DB.open().await;
    for kind in CordKindMounts::ALL.schemas() {
        let namespaces = cord_migration_namespaces(&[kind]);
        let with_kind = TestingDbOptions {
            migrations: &namespaces,
            ..DB
        }
        .open()
        .await;
        let path = fixture_path(&format!("expected_schema.{}.json", kind.namespace.name));
        assert_expected_schema_fragment(&base, &with_kind, &path).await;
        // the spec embeds the same file the guard checks; a regenerating run
        // skips it, as its embed is the old file until the next build
        if std::env::var(fuz_testing::UPDATE_SCHEMA_READY).as_deref() == Ok("1") {
            continue;
        }
        let committed = std::fs::read_to_string(&path).expect("read the fragment");
        assert_eq!(
            serde_json::from_str::<fuz_db::ExpectedSchema>(kind.expected_schema_json)
                .expect("the embedded fragment parses"),
            serde_json::from_str::<fuz_db::ExpectedSchema>(&committed)
                .expect("the committed fragment parses"),
            "{} embeds a fragment other than {}",
            kind.namespace.name,
            path.display()
        );
    }
}

/// The `cord` chain fences rollbacks: a binary that declares fewer `cord`
/// migrations than the database has applied refuses to migrate, so it never
/// serves (the runner's `binary-older-than-db`), shown here past the newest
/// migration. Every migration fences so; `cord_space_member_schema` leans on
/// it, since a binary older than per-space visibility would show a
/// restricted space to everyone in its cord, and `cord_hold_schema` too,
/// since one older than approval would publish every post at once.
#[tokio::test]
async fn a_binary_older_than_the_cord_chain_refuses_to_boot() {
    let db = DB.open().await;
    let migrations = cord_server::migrations::CORD_MIGRATIONS.migrations;
    let (newest, older) = migrations.split_last().expect("the chain has migrations");
    assert_eq!(newest.name, "cord_hold_schema");
    let older =
        fuz_db::MigrationNamespace::new(cord_server::migrations::CORD_MIGRATIONS_NAMESPACE, older);
    let refused = fuz_db::run_migrations(db.pool(), &[older]).await;
    match refused {
        Err(fuz_db::DbError::Migration(fuz_db::MigrationError::Diverged {
            namespace,
            divergence: fuz_db::Divergence::BinaryOlder { unknown, .. },
        })) => {
            assert_eq!(namespace, "cord");
            assert_eq!(unknown, [newest.name]);
        }
        other => panic!("expected binary-older-than-db, got {other:?}"),
    }
}
