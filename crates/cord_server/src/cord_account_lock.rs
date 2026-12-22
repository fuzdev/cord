//! The `account` row locks a write takes against a purge.
//!
//! A purge deletes the account under a lock these wait on, and a write that
//! names an account takes one first, so the account it names still exists when
//! the write commits, or the write sees it gone.

use fuz_db::deadpool_postgres::GenericClient;
use fuz_db::tokio_postgres::Error;
use uuid::Uuid;

/// Lock `account_ids`' rows `FOR KEY SHARE`, answering the accounts that still
/// exist. The rows are locked in id order, so two writes naming the same
/// accounts can't deadlock on them.
///
/// # Errors
///
/// The driver's error when the statement fails.
pub async fn query_accounts_lock<C: GenericClient + ?Sized>(
    client: &C,
    account_ids: &[Uuid],
) -> Result<Vec<Uuid>, Error> {
    if account_ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = client
        .query(
            "SELECT id FROM account WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
            &[&account_ids],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// Lock `account_id`'s row `FOR KEY SHARE`, answering whether the account still
/// exists.
///
/// # Errors
///
/// The driver's error when the statement fails.
pub async fn query_account_lock<C: GenericClient + ?Sized>(
    client: &C,
    account_id: Uuid,
) -> Result<bool, Error> {
    let row = client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?;
    Ok(row.is_some())
}
