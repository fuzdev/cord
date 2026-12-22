//! The committed description of `cordd`'s whole PostgreSQL schema.
//!
//! Bootstraps the chain `cordd` runs with every space kind mounted on a
//! PostgreSQL database of its own and holds it to `schema_description.txt`, a
//! line per object as PostgreSQL renders it, through the spine's
//! `fuz_testing::assert_schema_description`. It catches what the column names
//! of `expected_schema*.json` can't: a changed type, default, constraint, or
//! index, and a schema body edited in place. It runs only on PostgreSQL 18,
//! the version CI runs: pglet can't run the statement behind it.
//!
//! ```bash
//! # regenerate after an intentional schema change, then read the diff:
//! UPDATE_SCHEMA_DESCRIPTION=1 FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres \
//!     cargo test -p cord_server --test suite schema_description:: -- --ignored
//! ```

use std::path::Path;

use crate::common::postgres_full_chain_db;
use fuz_testing::assert_schema_description;

#[tokio::test]
#[ignore = "postgres-only: describes the schema from PostgreSQL's catalogs"]
async fn the_schema_is_the_committed_description() {
    let db = postgres_full_chain_db().await;
    assert_schema_description(
        &db,
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("schema_description.txt"),
    )
    .await;
}
