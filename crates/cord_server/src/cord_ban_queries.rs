//! Queries for the `cord_ban` table: the accounts a cord won't take back.
//!
//! A ban is keyed by account, since an account's actors are one person, and
//! names the actor it was made against for the record. The ban verb writes a
//! row under the cord's lock, after removing the account's actors from the
//! cord ([`crate::cord_member_queries::query_cord_member_ban`]); accept reads
//! it under the same lock ([`query_cord_banned`]), so a ban and an accept of
//! the same cord run one at a time. Unbanning deletes the row and grants
//! nothing: the person comes back only through a link.
//!
//! Every function takes any `GenericClient`; call the writers inside a
//! transaction that holds the cord's lock.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_authz::CordRole;

/// The `cord_ban` table's columns, in projection order. The PG-gated
/// `columns` test checks they name every live column.
pub const CORD_BAN_COLUMNS: [&str; 6] = [
    "cord_id",
    "account_id",
    "actor_id",
    "created_by",
    "banned_as",
    "created_at",
];

const CORD_BAN_TIMESTAMP_COLUMNS: [&str; 1] = ["created_at"];

/// A ban, with the banned account's username and the named actor's name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordBan {
    pub cord_id: Uuid,
    pub account_id: Uuid,
    /// The actor the ban was made against.
    pub actor_id: Uuid,
    /// The manager who banned, purged since or not; `None` names nobody.
    pub created_by: Option<Uuid>,
    /// The banning manager's cord role when they banned; lifting the ban
    /// takes at least it.
    pub banned_as: CordRole,
    /// UTC ISO-8601, second precision.
    pub created_at: String,
    pub username: String,
    /// The named actor's name, or `None` when it's blank.
    pub display_name: Option<String>,
}

/// The ban projection over `b`, then the account's username and the actor's
/// name.
fn ban_cols() -> String {
    format!(
        "{}, a.username, ac.name",
        qualify_columns(
            &CORD_BAN_COLUMNS,
            "b",
            iso8601_timestamp_expr(&CORD_BAN_COLUMNS, &CORD_BAN_TIMESTAMP_COLUMNS, "b"),
        )
    )
}

/// The `FROM` the projection reads: the ban, its account, and its actor if
/// it still exists.
const BAN_FROM: &str = "cord_ban b
     JOIN account a ON a.id = b.account_id
     LEFT JOIN actor ac ON ac.id = b.actor_id";

fn decode_ban(row: &Row) -> Result<CordBan, CellError> {
    let name: Option<String> = row.get(CORD_BAN_COLUMNS.len() + 1);
    let banned_as: String = row.get(col!(CORD_BAN_COLUMNS, "banned_as"));
    let banned_as = CordRole::from_role(&banned_as)
        .ok_or_else(|| CellError::Decode(format!("not a cord role: {banned_as}")))?;
    Ok(CordBan {
        cord_id: row.get(col!(CORD_BAN_COLUMNS, "cord_id")),
        account_id: row.get(col!(CORD_BAN_COLUMNS, "account_id")),
        actor_id: row.get(col!(CORD_BAN_COLUMNS, "actor_id")),
        created_by: row.get(col!(CORD_BAN_COLUMNS, "created_by")),
        banned_as,
        created_at: row.get(col!(CORD_BAN_COLUMNS, "created_at")),
        username: row.get(CORD_BAN_COLUMNS.len()),
        display_name: name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty()),
    })
}

/// Ban the account `account_id` from the cord `cord_id`.
///
/// The ban names the actor `actor_id` and the manager `created_by`, banning
/// as `banned_as`. Returns whether this call wrote the ban; `false` when the
/// account was already banned, which keeps the first ban as it was.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_ban_create<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    account_id: Uuid,
    actor_id: Uuid,
    created_by: Uuid,
    banned_as: CordRole,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            "INSERT INTO cord_ban (cord_id, account_id, actor_id, created_by, banned_as)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (cord_id, account_id) DO NOTHING
             RETURNING cord_id",
            &[
                &cord_id,
                &account_id,
                &actor_id,
                &created_by,
                &banned_as.as_str(),
            ],
        )
        .await?
        .is_some())
}

/// The ban of the account `account_id` from the cord `cord_id`, if any.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_ban_get<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    account_id: Uuid,
) -> Result<Option<CordBan>, CellError> {
    let sql = format!(
        "SELECT {} FROM {BAN_FROM} WHERE b.cord_id = $1 AND b.account_id = $2",
        ban_cols(),
    );
    client
        .query_opt(&sql, &[&cord_id, &account_id])
        .await?
        .as_ref()
        .map(decode_ban)
        .transpose()
}

/// The ban on the cord `cord_id` that the actor `actor_id` names, or that
/// covers the account `actor_id` belongs to, if any: what an unban targets.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_ban_get_by_actor<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<CordBan>, CellError> {
    let sql = format!(
        "SELECT {} FROM {BAN_FROM}
         WHERE b.cord_id = $1
           AND (b.actor_id = $2
                OR b.account_id = (SELECT account_id FROM actor WHERE id = $2))",
        ban_cols(),
    );
    client
        .query_opt(&sql, &[&cord_id, &actor_id])
        .await?
        .as_ref()
        .map(decode_ban)
        .transpose()
}

/// Every ban on the cord `cord_id`, newest first.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_ban_find<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Vec<CordBan>, CellError> {
    let sql = format!(
        "SELECT {} FROM {BAN_FROM} WHERE b.cord_id = $1
         ORDER BY b.created_at DESC, b.account_id",
        ban_cols(),
    );
    let rows = client.query(&sql, &[&cord_id]).await?;
    rows.iter().map(decode_ban).collect()
}

/// Lift the ban on the cord `cord_id` that names the actor `actor_id`, or
/// that covers the account `actor_id` belongs to. Returns whether a ban was
/// deleted.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_ban_delete<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            "DELETE FROM cord_ban
             WHERE cord_id = $1
               AND (actor_id = $2
                    OR account_id = (SELECT account_id FROM actor WHERE id = $2))
             RETURNING cord_id",
            &[&cord_id, &actor_id],
        )
        .await?
        .is_some())
}

/// Whether the account the actor `actor_id` belongs to is banned from the
/// cord `cord_id`.
///
/// Accept reads it under the cord's lock, which every ban write holds, so
/// a ban and an accept of the cord are ordered.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_banned<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            "SELECT 1 FROM cord_ban b
             JOIN actor ac ON ac.account_id = b.account_id
             WHERE b.cord_id = $1 AND ac.id = $2",
            &[&cord_id, &actor_id],
        )
        .await?
        .is_some())
}
