//! Registry guard for the per-table projection constants over the chain
//! `cord_server` bootstraps: every live table is either a `*_COLUMNS` const
//! naming exactly its live columns or a reasoned exemption.
//!
//! Composes the spine chains' exported registries (the `fuz_db` tracker,
//! `fuz_auth`, `fuz_cell`, and `fuz_fact`) with cord's own
//! (`cord_server::migrations::CORD_COLUMN_PROJECTIONS`, and each kind's, as
//! `CORD_CHAT_COLUMN_PROJECTIONS` and `CORD_FORUM_COLUMN_PROJECTIONS`), so a
//! new cord table fails here until it's registered there. The assertion over them is the spine's shared
//! `fuz_testing::assert_column_projections`.
//!
//! It runs over a database of its own, over the full chain `cordd` runs,
//! every kind mounted (`crate::common::full_chain_db`), so a kind's table is guarded
//! too.

use crate::common::full_chain_db;
use cord_server::migrations::{
    CORD_CHAT_COLUMN_PROJECTIONS, CORD_COLUMN_PROJECTIONS, CORD_FORUM_COLUMN_PROJECTIONS,
};
use fuz_auth::AUTH_COLUMN_PROJECTIONS;
use fuz_cell::CELL_COLUMN_PROJECTIONS;
use fuz_db::DB_COLUMN_PROJECTIONS;
use fuz_fact::FACT_COLUMN_PROJECTIONS;
use fuz_testing::assert_column_projections;

#[tokio::test]
async fn columns_match_live_schema() {
    let pool = full_chain_db().await;
    assert_column_projections(
        &pool,
        &[
            DB_COLUMN_PROJECTIONS,
            AUTH_COLUMN_PROJECTIONS,
            CELL_COLUMN_PROJECTIONS,
            FACT_COLUMN_PROJECTIONS,
            CORD_COLUMN_PROJECTIONS,
            CORD_CHAT_COLUMN_PROJECTIONS,
            CORD_FORUM_COLUMN_PROJECTIONS,
        ],
    )
    .await;
}
