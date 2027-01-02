//! `cordd` refuses a database whose `default_transaction_isolation` isn't
//! `read committed` — the membership serialization's precondition — and
//! refuses it **before migrating**, so a misconfigured database is never
//! written to.
//!
//! The setting is database-level (`ALTER DATABASE … SET`), which only
//! PostgreSQL has, so the test runs on PostgreSQL alone, over a database of
//! its own. The check itself is the spine's (`fuz_actions::server`), tested
//! there.

use cord_server::cord_space_queries::CordKindMounts;
use cord_server::runtime::CordStartupError;
use fuz_actions::server::StartupError;
use fuz_auth::RateLimiterMode;
use fuz_testing::{TestDir, execute_sql, query_scalar};

use crate::common::boot_cord;

#[tokio::test]
#[ignore = "postgres-only: a database-level `ALTER DATABASE … SET`"]
async fn the_boot_refuses_anything_but_read_committed_before_migrating() {
    let facts_dir = TestDir::new("cord_transaction_isolation_facts");
    // bare: the boot under test runs the chain, so nothing is migrated first
    let db = crate::common::DB.postgres_only().bare().open().await;
    let name: String = query_scalar(&db, "SELECT current_database()", &[]).await;
    execute_sql(
        &db,
        &format!("ALTER DATABASE {name} SET default_transaction_isolation = 'repeatable read'"),
        &[],
    )
    .await;

    let refused = boot_cord(
        &db,
        CordKindMounts::ALL,
        &facts_dir,
        RateLimiterMode::Enforced,
    )
    .await;

    let migrated: bool = query_scalar(
        &db,
        "SELECT to_regclass('public.schema_version') IS NOT NULL",
        &[],
    )
    .await;

    let err = refused.expect_err("repeatable read is refused");
    assert!(
        matches!(&err, CordStartupError::Spine(StartupError::TransactionIsolation { found }) if found == "repeatable read"),
        "{err}"
    );
    assert_eq!(err.exit_code(), 2);
    assert!(!migrated, "the refusal comes before any migration");
}
