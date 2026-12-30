//! Queries for the `cord_invite` table: a cord's invite links.
//!
//! A link is a random token; the table keeps only its blake3 hex digest
//! (`token_hash`), made with the spine's session-token helpers
//! ([`generate_cord_invite_token`], [`hash_cord_invite_token`]). The raw
//! token is returned once, when the link is created.
//!
//! A link's status ([`CordInviteStatus`]) is derived, not stored: revoked
//! once `revoked_at` is set, expired once `expires_at` has passed, exhausted
//! once `use_count` reaches `max_uses`, and active otherwise. Reads compute
//! the expiry against the database clock, so every check agrees on "now".
//!
//! Accepting a link ([`query_cord_invite_accept`]) takes the cord's scope
//! lock shared and locks the cord's row (as the member changes in
//! [`crate::cord_member_queries`] do, which has why the scope lock comes
//! first), then its minter's account, then the link's, so concurrent
//! accepts can't push `use_count` past `max_uses` and can't race a
//! membership change. The cord and link locks are `FOR NO KEY UPDATE`:
//! enough to serialize the writers (a revoke's UPDATE waits on the link's
//! lock), and no stronger. The table's own CHECK refuses an overshoot too.
//! Redeeming a newcomer link ([`crate::invite::redemption_queries`]) takes
//! the link's lock as well.
//!
//! Both lock the link's minter's account row before the link's, the link
//! read unlocked to find the minter and re-checked under its lock, and so do
//! a revoke ([`query_cord_invite_revoke`], `FOR SHARE`) and the sweep's
//! passes (`FOR SHARE` with `SKIP LOCKED`). A purge of the minter takes that
//! row `FOR UPDATE` and then deletes rows an accept, redeem, or revoke goes
//! on to: the minter's unclaimed invites (one may be a redemption's), and
//! the minter's actor and grants. It never writes the link, whose
//! `created_by` has no foreign key and goes on naming the minter. The member
//! verbs that end a minter's links hold the minter's account when they lock
//! them, so a link lock taken first would close a cycle with those. The two
//! lock the account in different modes. Redeem takes `FOR SHARE`, the lock the
//! spine's invite create takes on its issuer, and no cord lock. Accept takes
//! `FOR KEY SHARE` ([`query_cord_invite_lock_with_minter_account`]), the
//! weakest lock that conflicts with the purge's `FOR UPDATE`, so a login, a
//! revoke, or a member verb of another cord doesn't wait behind an accept.
//! Accept takes the cord's lock before the minter's: a purge holds every
//! instance admin's account row from its first statement, so a member verb
//! on the cord can wait on the purge while holding the cord, and an accept holding
//! its minter's row while waiting on the cord would close the cycle. That
//! the cord's row is safe to hold while waiting on an account rests on a
//! purge never writing it: a cord cell names no actor
//! ([`crate::cord_queries`]).
//!
//! A purge of a caller who isn't the link's minter meets their accept only at
//! their actor, which the accept's grant names in `actor_id`, a foreign key (a
//! signup invite's `claimed_by` and the redemption's `accepted_by` are records
//! with none). An accept that gets there first commits, and the purge takes
//! the grant; one that finds the actor being deleted waits the purge out and
//! then fails on it.
//!
//! A link is live only while its minter can still mint it
//! ([`query_cord_invite_minter_can_mint`]): the minter still manages the cord
//! (a live owner or steward grant on it), and for a newcomer link still holds a
//! global `admin`. A link whose minter can't is ended, and reads and refuses
//! as revoked. Cord's own member verbs end it eagerly, stamping `revoked_at`
//! and releasing its reservations in the change's transaction
//! ([`query_cord_invite_revoke_by_minter`]); accept, redeem, and preview read
//! the rule at use, for the changes Cord doesn't make (an account delete or
//! purge, a lost global `admin`); and the sweep stamps what those leave
//! ([`crate::invite::sweep`]).
//!
//! A newcomer link spends its use at redemption, not at accept: the
//! newcomer's accept finds their redemption and joins without spending
//! another. Revoking a newcomer link releases its waiting reservations, and
//! the expiry sweep ([`crate::invite::sweep`]) releases them once the
//! link has been expired for longer than the accept grace.
//!
//! Every function takes any `GenericClient`, so it composes on a pooled
//! client or inside the action's transaction.

use deadpool_postgres::GenericClient;
use fuz_auth::{generate_session_token, hash_session_token, query_scope_lock_shared};
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use serde::Serialize;
use uuid::Uuid;

use crate::cord_authz::CordRole;
use crate::cord_ban_queries::query_cord_banned;
use crate::cord_member_queries::{
    live_role_grant_sql, query_cord_lock, query_cord_member_role, query_cord_role_grant_create,
};
use crate::cord_queries::CordRow;
use crate::invite::redemption_queries::{
    query_actor_holds_global_admin, query_actor_holds_global_admin_unlocked,
    query_cord_invite_redemption_complete, query_cord_invite_redemption_pending_for_actor,
    query_cord_invite_redemption_release,
};
use crate::roles::{CORD_OWNER, CORD_SCOPE_KIND, CORD_STEWARD};

/// The `cord_invite` table's columns, in projection order. The PG-gated
/// `columns` test checks they name every live column.
pub const CORD_INVITE_COLUMNS: [&str; 11] = [
    "id",
    "cord_id",
    "token_hash",
    "role",
    "admits_newcomers",
    "created_by",
    "created_at",
    "expires_at",
    "max_uses",
    "use_count",
    "revoked_at",
];

/// [`CORD_INVITE_COLUMNS`] without `token_hash`: what every read projects,
/// so a digest never leaves the table. A unit test pins it to
/// `omit_columns(&CORD_INVITE_COLUMNS, &["token_hash"])`.
pub const CORD_INVITE_READ_COLUMNS: [&str; 10] = [
    "id",
    "cord_id",
    "role",
    "admits_newcomers",
    "created_by",
    "created_at",
    "expires_at",
    "max_uses",
    "use_count",
    "revoked_at",
];

const CORD_INVITE_TIMESTAMP_COLUMNS: [&str; 3] = ["created_at", "expires_at", "revoked_at"];

/// The longest token a lookup hashes, in UTF-16 code units, as the
/// frontend's `CordInviteToken` schema counts it.
///
/// Anything longer is no token Cord minted; generated tokens are 43 ASCII
/// characters. The frontend's `CordInviteToken` schema twins it.
pub const CORD_INVITE_TOKEN_LENGTH_MAX: usize = 128;

/// The shortest expiry a link may be given, in seconds.
pub const CORD_INVITE_EXPIRES_IN_SECONDS_MIN: u32 = 60;
/// The longest expiry a link may be given, in seconds (365 days).
pub const CORD_INVITE_EXPIRES_IN_SECONDS_MAX: u32 = 365 * 24 * 60 * 60;
/// The longest expiry a link that admits newcomers may be given, in seconds
/// (30 days): such a link reserves usernames on the instance, so it stays
/// short-lived.
pub const CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX: u32 = 30 * 24 * 60 * 60;
/// How long after a newcomer link expires a newcomer who redeemed it before
/// then may still accept it, in seconds (one hour): enough to finish the
/// signup the redemption led to, and no longer.
pub const CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS: u32 = 60 * 60;
/// The most uses a link may be given.
pub const CORD_INVITE_MAX_USES_MAX: u32 = 1000;

/// A fresh link token and its digest, the `token_hash` to store. `Debug`
/// redacts the token; the digest stays visible.
#[derive(Clone)]
pub struct CordInviteToken {
    /// Shown once, to whoever created the link; never stored.
    pub token: String,
    pub token_hash: String,
}

impl std::fmt::Debug for CordInviteToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CordInviteToken")
            .field("token", &"<redacted>")
            .field("token_hash", &self.token_hash)
            .finish()
    }
}

/// Mint a link token: 32 random bytes from the OS, base64url-encoded (the
/// spine's session-token generator), with its blake3 hex digest.
#[must_use]
pub fn generate_cord_invite_token() -> CordInviteToken {
    let token = generate_session_token();
    let token_hash = hash_cord_invite_token(&token);
    CordInviteToken { token, token_hash }
}

/// The blake3 hex digest of a link token, as stored in `token_hash`.
#[must_use]
pub fn hash_cord_invite_token(token: &str) -> String {
    hash_session_token(token).into_inner()
}

/// Whether `token` is within the TS `CordInviteToken` schema's bounds.
///
/// That is, not empty and at most [`CORD_INVITE_TOKEN_LENGTH_MAX`] UTF-16
/// code units, counted as the schema counts them, so the two refuse exactly
/// the same strings.
///
/// The verbs refuse a token out of bounds at params validation, with the
/// generic `invalid params` the declared spec answers; a token in bounds
/// that Cord never minted gets `cord_invite_not_found`.
#[must_use]
pub fn is_cord_invite_token_in_bounds(token: &str) -> bool {
    !token.is_empty() && token.encode_utf16().count() <= CORD_INVITE_TOKEN_LENGTH_MAX
}

/// A link's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CordInviteStatus {
    /// Usable.
    Active,
    /// Revoked by the cord's owner or a steward.
    Revoked,
    /// Past its expiry.
    Expired,
    /// Used as many times as it allows.
    Exhausted,
}

/// A link's status from its fields. Revocation wins over expiry, and expiry
/// over exhaustion, so a link reports the most deliberate reason it isn't
/// active.
#[must_use]
pub(crate) fn cord_invite_status(
    revoked: bool,
    expired: bool,
    max_uses: Option<i32>,
    use_count: i32,
) -> CordInviteStatus {
    if revoked {
        CordInviteStatus::Revoked
    } else if expired {
        CordInviteStatus::Expired
    } else if max_uses.is_some_and(|max| use_count >= max) {
        CordInviteStatus::Exhausted
    } else {
        CordInviteStatus::Active
    }
}

/// A `cord_invite` row, without its `token_hash`, as of a read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteRow {
    pub id: Uuid,
    pub cord_id: Uuid,
    /// The role the link confers (`cord_member`).
    pub role: String,
    /// Whether the link may bring someone with no account onto the instance.
    pub admits_newcomers: bool,
    pub created_by: Option<Uuid>,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    pub expires_at: Option<String>,
    pub max_uses: Option<i32>,
    pub use_count: i32,
    pub revoked_at: Option<String>,
    /// Whether `expires_at` had passed when the row was read.
    pub expired: bool,
}

impl CordInviteRow {
    /// The link's status as of the read.
    #[must_use]
    pub fn status(&self) -> CordInviteStatus {
        cord_invite_status(
            self.revoked_at.is_some(),
            self.expired,
            self.max_uses,
            self.use_count,
        )
    }
}

/// A link with its redemption counts: what the managing verbs return.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteWithCounts {
    pub invite: CordInviteRow,
    /// How many times the link was redeemed for a newcomer.
    pub redemption_count: i64,
    /// How many of those redemptions the newcomer has since accepted.
    pub redemption_accepted_count: i64,
}

/// The read projection qualified by `alias`, timestamps ISO-formatted, then
/// the computed `expired` flag.
fn invite_cols(alias: &str) -> String {
    let columns = qualify_columns(
        &CORD_INVITE_READ_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_INVITE_READ_COLUMNS,
            &CORD_INVITE_TIMESTAMP_COLUMNS,
            alias,
        ),
    );
    format!("{columns}, ({alias}.expires_at IS NOT NULL AND {alias}.expires_at <= NOW())")
}

/// [`invite_cols`], then the redemption counts: two correlated subqueries,
/// so only the reads that return the counts project them.
fn invite_with_counts_cols(alias: &str) -> String {
    format!(
        "{},
         (SELECT COUNT(*) FROM cord_invite_redemption r WHERE r.cord_invite_id = {alias}.id),
         (SELECT COUNT(*) FROM cord_invite_redemption r
          WHERE r.cord_invite_id = {alias}.id AND r.accepted_at IS NOT NULL)",
        invite_cols(alias),
    )
}

/// Decode the [`invite_cols`] projection positionally.
fn decode_invite(row: &Row) -> CordInviteRow {
    CordInviteRow {
        id: row.get(col!(CORD_INVITE_READ_COLUMNS, "id")),
        cord_id: row.get(col!(CORD_INVITE_READ_COLUMNS, "cord_id")),
        role: row.get(col!(CORD_INVITE_READ_COLUMNS, "role")),
        admits_newcomers: row.get(col!(CORD_INVITE_READ_COLUMNS, "admits_newcomers")),
        created_by: row.get(col!(CORD_INVITE_READ_COLUMNS, "created_by")),
        created_at: row.get(col!(CORD_INVITE_READ_COLUMNS, "created_at")),
        expires_at: row.get(col!(CORD_INVITE_READ_COLUMNS, "expires_at")),
        max_uses: row.get(col!(CORD_INVITE_READ_COLUMNS, "max_uses")),
        use_count: row.get(col!(CORD_INVITE_READ_COLUMNS, "use_count")),
        revoked_at: row.get(col!(CORD_INVITE_READ_COLUMNS, "revoked_at")),
        expired: row.get(CORD_INVITE_READ_COLUMNS.len()),
    }
}

/// Decode the [`invite_with_counts_cols`] projection positionally.
fn decode_invite_with_counts(row: &Row) -> CordInviteWithCounts {
    CordInviteWithCounts {
        invite: decode_invite(row),
        redemption_count: row.get(CORD_INVITE_READ_COLUMNS.len() + 1),
        redemption_accepted_count: row.get(CORD_INVITE_READ_COLUMNS.len() + 2),
    }
}

/// Create a link on the cord `cord_id` conferring `cord_member`.
///
/// `expires_in_seconds` counts from the database's now; `None` never
/// expires. `max_uses` of `None` is unlimited. The caller validates both
/// against the bounds above, and checks that only an instance admin sets
/// `admits_newcomers`, with both bounds.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure, including a `token_hash`
/// collision (the unique constraint).
pub async fn query_cord_invite_create<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    token_hash: &str,
    created_by: Uuid,
    expires_in_seconds: Option<u32>,
    max_uses: Option<u32>,
    admits_newcomers: bool,
) -> Result<CordInviteWithCounts, CellError> {
    let sql = format!(
        "INSERT INTO cord_invite
             (cord_id, token_hash, created_by, expires_at, max_uses, admits_newcomers)
         VALUES ($1, $2, $3, NOW() + $4::bigint * INTERVAL '1 second', $5, $6)
         RETURNING {}",
        invite_with_counts_cols("cord_invite"),
    );
    let expires_in_seconds: Option<i64> = expires_in_seconds.map(i64::from);
    let max_uses: Option<i32> = max_uses.map(i32::try_from).transpose().map_err(|_| {
        CellError::Decode("max_uses is out of range for an integer column".to_owned())
    })?;
    let row = client
        .query_one(
            &sql,
            &[
                &cord_id,
                &token_hash,
                &created_by,
                &expires_in_seconds,
                &max_uses,
                &admits_newcomers,
            ],
        )
        .await?;
    Ok(decode_invite_with_counts(&row))
}

/// Every link on the cord `cord_id`, newest first, with its redemption
/// counts.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_find<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Vec<CordInviteWithCounts>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_invite i WHERE i.cord_id = $1 ORDER BY i.created_at DESC, i.id DESC",
        invite_with_counts_cols("i"),
    );
    let rows = client.query(&sql, &[&cord_id]).await?;
    Ok(rows.iter().map(decode_invite_with_counts).collect())
}

/// The link whose token hashes to `token_hash`, or `None`. Without the
/// redemption counts: the preview needs none.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_by_token_hash<C: GenericClient + ?Sized>(
    client: &C,
    token_hash: &str,
) -> Result<Option<CordInviteRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_invite i WHERE i.token_hash = $1",
        invite_cols("i"),
    );
    let row = client.query_opt(&sql, &[&token_hash]).await?;
    Ok(row.as_ref().map(decode_invite))
}

/// A revoke's result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteRevoked {
    /// The link, as of the revoke.
    pub invite: CordInviteWithCounts,
    /// Whether this call revoked it; `false` when it already was.
    pub revoked: bool,
    /// The spine username invites this call deleted: the reservations of the
    /// link's redemptions that were still waiting on their signup.
    pub released_signup_invite_ids: Vec<Uuid>,
}

/// Revoke the link `invite_id` on the cord `cord_id`.
///
/// Idempotent: revoking a revoked link keeps its first `revoked_at` and
/// changes nothing else. The revoke that revokes also releases the link's
/// waiting reservations
/// ([`query_cord_invite_redemption_release`]), so the stock signup no
/// longer admits their usernames. An expired link can be revoked too, which
/// releases its reservations without waiting for the expiry sweep. Returns
/// `None` when the cord has no such link.
///
/// Share-locks the link's minter's account before the link, as redeem and
/// the sweep do: a soft-delete or purge of the minter holds that account
/// while it voids the minter's unclaimed spine invites, and the release here
/// deletes some of the same ones, each in an order of its own, so without
/// the account the two could deadlock. The minter is read unlocked; no writer
/// changes a link's minter to another. A purged minter has no account to
/// lock, and nothing left to race.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_revoke<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    invite_id: Uuid,
) -> Result<Option<CordInviteRevoked>, CellError> {
    if let Some(row) = client
        .query_opt(
            "SELECT created_by FROM cord_invite WHERE id = $1 AND cord_id = $2",
            &[&invite_id, &cord_id],
        )
        .await?
        && let Some(minter) = row.get::<_, Option<Uuid>>(0)
    {
        client
            .query(
                "SELECT a.id FROM account a JOIN actor ac ON ac.account_id = a.id
                 WHERE ac.id = $1
                 FOR SHARE OF a",
                &[&minter],
            )
            .await?;
    }
    let sql = format!(
        "UPDATE cord_invite SET revoked_at = NOW()
         WHERE id = $1 AND cord_id = $2 AND revoked_at IS NULL
         RETURNING {}",
        invite_with_counts_cols("cord_invite"),
    );
    if let Some(row) = client.query_opt(&sql, &[&invite_id, &cord_id]).await? {
        let released_signup_invite_ids =
            query_cord_invite_redemption_release(client, invite_id).await?;
        return Ok(Some(CordInviteRevoked {
            invite: decode_invite_with_counts(&row),
            revoked: true,
            released_signup_invite_ids,
        }));
    }
    let sql = format!(
        "SELECT {} FROM cord_invite i WHERE i.id = $1 AND i.cord_id = $2",
        invite_with_counts_cols("i"),
    );
    Ok(client
        .query_opt(&sql, &[&invite_id, &cord_id])
        .await?
        .map(|row| CordInviteRevoked {
            invite: decode_invite_with_counts(&row),
            revoked: false,
            released_signup_invite_ids: Vec::new(),
        }))
}

/// The audit `reason` of a link a member verb ended because its minter was
/// removed from the cord.
pub const CORD_INVITE_END_REASON_MINTER_REMOVED: &str = "minter_removed";
/// The audit `reason` of a link ended because its minter was set to a role
/// that can't manage the cord.
pub const CORD_INVITE_END_REASON_MINTER_DEMOTED: &str = "minter_demoted";
/// The audit `reason` of a link ended because its minter was banned from
/// the cord.
pub const CORD_INVITE_END_REASON_MINTER_BANNED: &str = "minter_banned";
/// The audit `reason` of a link ended because its minter left the cord.
pub const CORD_INVITE_END_REASON_MINTER_LEFT: &str = "minter_left";
/// The audit `reason` of a link the sweep ended because its minter can no
/// longer mint it, through a change outside Cord's verbs (an account delete
/// or purge, a lost global `admin`).
pub const CORD_INVITE_END_REASON_MINTER_LOST_AUTHORITY: &str = "minter_lost_authority";

/// End every live link the actor `minter` minted on the cord `cord_id`.
///
/// Stamps `revoked_at` and releases each one's waiting reservations, as a
/// revoke does ([`query_cord_invite_revoke`]). Returns each link it ended,
/// in id order. A link already revoked is left as it is, and so is one
/// expired more than [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`] ago, as
/// the sweep's end pass leaves it: accept refuses it anyway, and the expiry
/// pass releases what it reserved, so it isn't stamped and audited again.
///
/// The member verbs call it once a change leaves `minter` unable to mint on
/// the cord (removed, left, or set to a plain member), after revoking their
/// grants, so under the cord's lock and the minter's account lock that
/// revoke takes. Those come before the links' locks, the order accept (cord,
/// then the minter's account, then the link) and redeem (the minter's
/// account, then the link) take them, so neither waits on a link this holds
/// while holding what this waits on. The links are locked in id order.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_revoke_by_minter<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    minter: Uuid,
) -> Result<Vec<CordInviteRevoked>, CellError> {
    let live: Vec<Uuid> = client
        .query(
            "SELECT id FROM cord_invite
             WHERE cord_id = $1 AND created_by = $2 AND revoked_at IS NULL
               AND (expires_at IS NULL
                    OR expires_at + $3::bigint * INTERVAL '1 second' > NOW())
             ORDER BY id
             FOR NO KEY UPDATE",
            &[
                &cord_id,
                &minter,
                &i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS),
            ],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    let mut ended = Vec::with_capacity(live.len());
    for invite_id in live {
        if let Some(revoked) = query_cord_invite_revoke(client, cord_id, invite_id).await?
            && revoked.revoked
        {
            ended.push(revoked);
        }
    }
    Ok(ended)
}

/// How [`query_cord_invite_minter_can_mint`] reads a newcomer link's
/// minter's global `admin` grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinterAdminRead {
    /// A share lock on the admitting grant ([`query_actor_holds_global_admin`]),
    /// so a revoke of it is ordered against the caller's transaction: what a
    /// redeem's new reservation rests on.
    Locked,
    /// A plain read ([`query_actor_holds_global_admin_unlocked`]).
    Unlocked,
}

/// Whether the link's minter can still mint it.
///
/// That is: the link names a minter, who holds a live owner or steward grant
/// on the link's cord, and, for a link that admits newcomers, a live global
/// `admin`. "Live" is `live_role_grant_sql`'s: a deleted account or a
/// tombstoned actor holds nothing, and neither does a purged one, whose grants
/// went with it.
///
/// A link whose minter can't is ended: accept and redeem refuse it as
/// revoked, and preview shows it revoked. The cord role read
/// is unlocked: Cord's member verbs end the link eagerly under the cord's
/// lock, which accept holds, and the minter's account lock, which redeem
/// holds. A spine-side change committing just after the read is ordered after
/// the verb, as if the verb had finished first.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_invite_minter_can_mint<C: GenericClient + ?Sized>(
    client: &C,
    invite: &CordInviteRow,
    admin_read: MinterAdminRead,
) -> Result<bool, CellError> {
    let Some(minter) = invite.created_by else {
        return Ok(false);
    };
    if !query_cord_member_role(client, invite.cord_id, minter)
        .await?
        .is_some_and(CordRole::can_manage)
    {
        return Ok(false);
    }
    if !invite.admits_newcomers {
        return Ok(true);
    }
    match admin_read {
        MinterAdminRead::Locked => query_actor_holds_global_admin(client, minter).await,
        MinterAdminRead::Unlocked => query_actor_holds_global_admin_unlocked(client, minter).await,
    }
}

/// The most links one end pass selects, oldest first; the rest wait for the
/// next pass.
pub(crate) const CORD_INVITE_END_PASS_LIMIT: u32 = 500;

/// The cord roles that manage a cord, and so may mint its links
/// ([`CordRole::can_manage`]).
const CORD_MANAGER_ROLES: [&str; 2] = [CORD_OWNER, CORD_STEWARD];

/// The links the sweep's end pass ends, oldest first, at most 500 a pass
/// (`CORD_INVITE_END_PASS_LIMIT`).
///
/// Those whose minter can no longer mint them, by
/// [`query_cord_invite_minter_can_mint`]'s rule in one statement: not yet
/// revoked, and not expired more than `grace_seconds` ago (past that, accept
/// refuses them anyway and the expiry pass releases what they reserved).
///
/// Unlocked: the sweep locks each link on its own and re-checks it.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_minter_lost_authority<C: GenericClient + ?Sized>(
    client: &C,
    grace_seconds: u32,
) -> Result<Vec<Uuid>, CellError> {
    let manager = live_role_grant_sql(
        "1",
        "rg.actor_id = ci.created_by AND rg.scope_kind = $2
           AND rg.scope_id = ci.cord_id AND rg.role = ANY($3::text[])",
    );
    let admin = live_role_grant_sql(
        "1",
        "rg.actor_id = ci.created_by AND rg.role = $4 AND rg.scope_id IS NULL",
    );
    let sql = format!(
        "SELECT ci.id FROM cord_invite ci
         WHERE ci.revoked_at IS NULL
           AND (ci.expires_at IS NULL
                OR ci.expires_at + $1::bigint * INTERVAL '1 second' > NOW())
           AND (ci.created_by IS NULL
                OR NOT EXISTS ({manager})
                OR (ci.admits_newcomers AND NOT EXISTS ({admin})))
         ORDER BY ci.created_at, ci.id
         LIMIT {CORD_INVITE_END_PASS_LIMIT}"
    );
    Ok(client
        .query(
            &sql,
            &[
                &i64::from(grace_seconds),
                &CORD_SCOPE_KIND,
                &CORD_MANAGER_ROLES.as_slice(),
                &fuz_auth::ROLE_ADMIN,
            ],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect())
}

/// Lock the unrevoked link `invite_id` for the sweep and read it.
///
/// Its minter's account first, both with `SKIP LOCKED`; `None` when either is
/// busy, the link is gone or revoked, or its minter changed between the
/// reads.
///
/// The order accept and redeem take (the minter's account, then the link).
/// The account lock is `FOR SHARE`, redeem's, so it skips every writer that
/// holds the account row: a purge (`FOR UPDATE`), and a soft-delete or a
/// member verb's grant revoke (`FOR NO KEY UPDATE`). Interleaving with those
/// instead would let them meet over the minter's unclaimed invites, which a
/// purge or a soft-delete voids while this releases them. A purged minter has
/// no account to lock, and their link is locked alone.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_try_lock_unrevoked<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
) -> Result<Option<CordInviteRow>, CellError> {
    let Some(minter) = try_lock_minter_account(client, invite_id).await? else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT {} FROM cord_invite i
         WHERE i.id = $1 AND i.revoked_at IS NULL
         FOR NO KEY UPDATE OF i SKIP LOCKED",
        invite_cols("i"),
    );
    Ok(client
        .query_opt(&sql, &[&invite_id])
        .await?
        .as_ref()
        .map(decode_invite)
        .filter(|invite| invite.created_by == minter))
}

/// Share-lock the account of the link `invite_id`'s minter with
/// `SKIP LOCKED`, the sweep's first lock on a link: `Some(minter)` once it
/// holds it, `None` when the link is gone or another transaction holds the
/// account in a mode `FOR SHARE` conflicts with.
///
/// A purged minter has no account to be busy, so their link answers
/// `Some(minter)` with no lock, as one with no minter answers `Some(None)`.
/// The two are told apart from a busy account by the first read, unlocked: a
/// purge that commits between it and the lock reads as busy, and the next
/// pass has the link.
///
/// The minter is read unlocked; the caller locks the link next and checks
/// its `created_by` is still `minter`.
async fn try_lock_minter_account<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
) -> Result<Option<Option<Uuid>>, CellError> {
    let Some(row) = client
        .query_opt(
            "SELECT i.created_by, ac.id FROM cord_invite i
             LEFT JOIN actor ac ON ac.id = i.created_by
             WHERE i.id = $1",
            &[&invite_id],
        )
        .await?
    else {
        return Ok(None);
    };
    let minter: Option<Uuid> = row.get(0);
    let present: Option<Uuid> = row.get(1);
    if let Some(present) = present
        && client
            .query_opt(
                "SELECT a.id FROM account a JOIN actor ac ON ac.account_id = a.id
                 WHERE ac.id = $1
                 FOR SHARE OF a SKIP LOCKED",
                &[&present],
            )
            .await?
            .is_none()
    {
        return Ok(None);
    }
    Ok(Some(minter))
}

/// Lock the unrevoked link `invite_id` for the sweep's hold pass and read it.
///
/// As [`query_cord_invite_try_lock_unrevoked`] does, unless it has expired:
/// an expired link's reservations are the expiry pass's, which refunds
/// nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_try_lock_holding<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
) -> Result<Option<CordInviteRow>, CellError> {
    let Some(minter) = try_lock_minter_account(client, invite_id).await? else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT {} FROM cord_invite i
         WHERE i.id = $1 AND i.revoked_at IS NULL
           AND (i.expires_at IS NULL OR i.expires_at > NOW())
         FOR NO KEY UPDATE OF i SKIP LOCKED",
        invite_cols("i"),
    );
    Ok(client
        .query_opt(&sql, &[&invite_id])
        .await?
        .as_ref()
        .map(decode_invite)
        .filter(|invite| invite.created_by == minter))
}

/// Whether the link `invite_id` expired more than `grace_seconds` ago, by
/// the database clock. A link with no expiry never has.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_invite_expired_beyond<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
    grace_seconds: u32,
) -> Result<bool, CellError> {
    Ok(client
        .query_one(
            "SELECT expires_at IS NOT NULL
                AND expires_at + $2::bigint * INTERVAL '1 second' <= NOW()
             FROM cord_invite WHERE id = $1",
            &[&invite_id, &i64::from(grace_seconds)],
        )
        .await?
        .get(0))
}

/// Lock the link `invite_id` if it expired more than `grace_seconds` ago,
/// returning its cord's id.
///
/// `None` when it hasn't (by the database clock), when there's no such
/// link, or when another transaction holds its lock or its minter's account.
///
/// The minter's account first, share-locked, then the link lock accept and
/// redeem take (`FOR NO KEY UPDATE`), both with `SKIP LOCKED`, so the expiry
/// pass orders against them and against a soft-delete or purge of the minter
/// as revoke does, and passes over a busy link instead of waiting on it.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_try_lock_expired_beyond<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
    grace_seconds: u32,
) -> Result<Option<Uuid>, CellError> {
    let Some(minter) = try_lock_minter_account(client, invite_id).await? else {
        return Ok(None);
    };
    Ok(client
        .query_opt(
            "SELECT cord_id FROM cord_invite
             WHERE id = $1
               AND expires_at IS NOT NULL
               AND expires_at + $2::bigint * INTERVAL '1 second' <= NOW()
               AND created_by IS NOT DISTINCT FROM $3
             FOR NO KEY UPDATE SKIP LOCKED",
            &[&invite_id, &i64::from(grace_seconds), &minter],
        )
        .await?
        .map(|row| row.get(0)))
}

/// Lock the link whose token hashes to `token_hash` (`FOR NO KEY UPDATE`,
/// until the transaction ends) and read it, without its redemption counts,
/// or `None`.
///
/// The link lock both accept and redeem take, each after a lock on the link's
/// minter's account (the module doc has why).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_lock_by_token_hash<C: GenericClient + ?Sized>(
    client: &C,
    token_hash: &str,
) -> Result<Option<CordInviteRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_invite i WHERE i.token_hash = $1 FOR NO KEY UPDATE OF i",
        invite_cols("i"),
    );
    let row = client.query_opt(&sql, &[&token_hash]).await?;
    Ok(row.as_ref().map(decode_invite))
}

/// Key-share-lock the account row of the link's minter, then lock the link:
/// accept's locks after the cord's.
///
/// `minter` is the link's `created_by` as read before the lock; the link is
/// the one whose token hashes to `token_hash`, locked as
/// [`query_cord_invite_lock_by_token_hash`] does.
///
/// `FOR KEY SHARE` conflicts only with a delete of the row (or an update of
/// a key column, which no writer of an account makes). A purge of the minter
/// takes the row `FOR UPDATE` before it deletes anything an accept reaches
/// (the unclaimed invites, one of which a fallback accept locks, and the
/// minter's grants, which accept's minter check reads), so it either commits
/// first or waits for the accept. It doesn't conflict with the member verbs'
/// or a login's `FOR NO KEY UPDATE`, nor with redeem's `FOR SHARE`.
///
/// A minter with no account row is purged: nothing is locked, `created_by`
/// still names them, and accept's minter check refuses the link
/// ([`query_cord_invite_minter_can_mint`]). `created_by` is compared, under
/// the link's lock, with `minter`; no writer changes a link's minter to
/// another, so one that did refuses as a broken invariant rather than write
/// a `granted_by` whose account isn't locked. Null passes, for a database
/// whose column still has the foreign key that a purge sets null.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure, [`CellError::Decode`] when the
/// link's minter changed under the lock.
pub async fn query_cord_invite_lock_with_minter_account<C: GenericClient + ?Sized>(
    client: &C,
    token_hash: &str,
    minter: Option<Uuid>,
) -> Result<Option<CordInviteRow>, CellError> {
    if let Some(minter) = minter {
        // no row for a purged minter, whose link is refused below the lock
        client
            .query_opt(
                "SELECT ac.id FROM account a JOIN actor ac ON ac.account_id = a.id
                 WHERE ac.id = $1
                 FOR KEY SHARE OF a",
                &[&minter],
            )
            .await?;
    }
    let Some(invite) = query_cord_invite_lock_by_token_hash(client, token_hash).await? else {
        return Ok(None);
    };
    if let Some(created_by) = invite.created_by
        && minter != Some(created_by)
    {
        return Err(CellError::Decode(format!(
            "the minter of cord invite {} changed under its lock",
            invite.id
        )));
    }
    Ok(Some(invite))
}

/// Spend one of the link `invite_id`'s uses. The table's CHECK refuses a
/// use past `max_uses`; callers hold the link's lock and check first.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_invite_spend_use<C: GenericClient + ?Sized>(
    client: &C,
    invite_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "UPDATE cord_invite SET use_count = use_count + 1 WHERE id = $1",
            &[&invite_id],
        )
        .await?;
    Ok(())
}

/// Why accepting or redeeming a link failed.
///
/// Accept refuses with the first four and `Banned` only; the newcomer and
/// username reasons are redeem's. A link whose minter can no longer mint it
/// is `Revoked` to both.
#[derive(Debug, thiserror::Error)]
pub enum CordInviteError {
    /// No link has that token, or its cord is gone.
    #[error("no such invite link")]
    NotFound,
    /// The link was revoked, or ended because its minter can no longer mint
    /// it.
    #[error("the invite link was revoked")]
    Revoked,
    /// The link has expired.
    #[error("the invite link has expired")]
    Expired,
    /// The link has been used as many times as it allows.
    #[error("the invite link has no uses left")]
    Exhausted,
    /// The link is for people who already have an account.
    #[error("the invite link doesn't admit newcomers")]
    NotForNewcomers,
    /// The caller's account is banned from the link's cord.
    #[error("the caller is banned from the cord")]
    Banned,
    /// An account has the username, or an unclaimed invite reserves it.
    #[error("the username is taken or reserved")]
    UsernameUnavailable,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

/// A successful accept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteAccepted {
    pub cord: CordRow,
    pub invite_id: Uuid,
    /// The caller's role in the cord now.
    pub role: CordRole,
    /// The grant created, or `None` when the caller was already a member (so
    /// nothing changed and no use was spent).
    pub role_grant_id: Option<Uuid>,
    /// The newcomer redemption this accept completed, whose use was spent
    /// when it was redeemed, or `None` for an ordinary accept.
    pub redemption_id: Option<Uuid>,
    /// The redemption's spine invite when this accept claimed it for the
    /// caller's account, because their signup claimed none; `None` otherwise.
    pub claimed_signup_invite_id: Option<Uuid>,
}

/// Accept the link whose token hashes to `token_hash`, as the actor
/// `actor_id`.
///
/// Takes the cord's scope lock shared and locks the cord's row, then
/// key-shares the minter's account row and locks the link's
/// ([`query_cord_invite_lock_with_minter_account`]), then the caller's
/// pending redemption of the link, if they have one
/// ([`query_cord_invite_redemption_pending_for_actor`]): an unaccepted
/// redemption whose signup invite the caller's account claimed, or, when
/// their signup claimed none (open signup, or an older invite matching their
/// email won), one whose signup invite is still unclaimed and names the
/// caller's username. Completing the latter claims that invite for the
/// caller's account ([`query_cord_invite_redemption_complete`]). Once that
/// unclaimed invite is gone (a delete or purge of the minter voids it), the
/// fallback finds nothing: the reservation's use stays spent, and the caller
/// accepts as anyone else, spending another.
///
/// - A caller whose account is banned from the cord
///   ([`crate::cord_ban_queries`]) is refused first, under the cord's lock.
/// - A caller already in the cord gets their current role back and spends
///   no use, whatever the link's state (completing their pending
///   redemption, if any).
/// - Anyone else is refused as revoked when the link's minter can no longer
///   mint it ([`query_cord_invite_minter_can_mint`], read under the cord's
///   lock and after the link's), a pending redemption included: a link ends
///   with its minter's authority, and its reservations with it.
/// - A caller with a pending redemption joins unless the link was revoked
///   or expired more than [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`]
///   ago: the use was spent at redemption, so an exhausted link still
///   admits them.
/// - Anyone else needs an active link, and spends a use.
///
/// A join grants the link's role on the cord, in the caller's transaction,
/// with the link's minter as its `granted_by`.
///
/// # Errors
///
/// [`CordInviteError`] naming why the link can't be used (`NotFound`,
/// `Revoked`, `Expired`, or `Exhausted`), `Banned`, or a driver failure.
pub async fn query_cord_invite_accept<C: GenericClient + ?Sized>(
    client: &C,
    token_hash: &str,
    actor_id: Uuid,
) -> Result<CordInviteAccepted, CordInviteError> {
    // the cord's scope lock first, holding no row, then the cord's lock, then
    // the minter's, then the link's (the module doc has why); a link's cord
    // never changes, so it is read unlocked, and the grant below re-takes the
    // scope lock, free
    let Some(unlocked) = query_cord_invite_by_token_hash(client, token_hash).await? else {
        return Err(CordInviteError::NotFound);
    };
    query_scope_lock_shared(client, unlocked.cord_id)
        .await
        .map_err(CellError::Db)?;
    let Some(cord) = query_cord_lock(client, unlocked.cord_id).await? else {
        return Err(CordInviteError::NotFound);
    };
    // under the cord's lock, which a ban takes too, and ahead of everything
    // else: a banned account rejoins through no link, a pending redemption
    // included, and isn't told it's a member
    if query_cord_banned(client, cord.id, actor_id).await? {
        return Err(CordInviteError::Banned);
    }
    let Some(invite) =
        query_cord_invite_lock_with_minter_account(client, token_hash, unlocked.created_by).await?
    else {
        return Err(CordInviteError::NotFound);
    };
    let pending = if invite.admits_newcomers {
        query_cord_invite_redemption_pending_for_actor(client, invite.id, actor_id).await?
    } else {
        None
    };
    let redemption_id = pending.as_ref().map(|p| p.id);
    // every successful path below completes `pending`, claiming this invite
    let claimed_signup_invite_id = pending.as_ref().and_then(|p| {
        p.unclaimed_signup
            .map(|(signup_invite_id, _)| signup_invite_id)
    });
    if let Some(role) = query_cord_member_role(client, invite.cord_id, actor_id).await? {
        if let Some(pending) = &pending {
            query_cord_invite_redemption_complete(client, pending, actor_id).await?;
        }
        return Ok(CordInviteAccepted {
            cord,
            invite_id: invite.id,
            role,
            role_grant_id: None,
            redemption_id,
            claimed_signup_invite_id,
        });
    }
    let status = if invite.status() != CordInviteStatus::Revoked
        && !query_cord_invite_minter_can_mint(client, &invite, MinterAdminRead::Unlocked).await?
    {
        CordInviteStatus::Revoked
    } else {
        invite.status()
    };
    match (status, &pending) {
        (CordInviteStatus::Active, _) | (CordInviteStatus::Exhausted, Some(_)) => {}
        (CordInviteStatus::Expired, Some(_)) => {
            if query_cord_invite_expired_beyond(
                client,
                invite.id,
                CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
            )
            .await?
            {
                return Err(CordInviteError::Expired);
            }
        }
        (CordInviteStatus::Revoked, _) => return Err(CordInviteError::Revoked),
        (CordInviteStatus::Expired, None) => return Err(CordInviteError::Expired),
        (CordInviteStatus::Exhausted, None) => return Err(CordInviteError::Exhausted),
    }
    let role = CordRole::from_role(&invite.role)
        .ok_or_else(|| CellError::Decode(format!("not a cord role: {}", invite.role)))?;
    if let Some(pending) = &pending {
        // the use was spent when the link was redeemed
        query_cord_invite_redemption_complete(client, pending, actor_id).await?;
    } else {
        query_cord_invite_spend_use(client, invite.id).await?;
    }
    let role_grant_id =
        query_cord_role_grant_create(client, invite.cord_id, actor_id, role, invite.created_by)
            .await?;
    Ok(CordInviteAccepted {
        cord,
        invite_id: invite.id,
        role,
        role_grant_id: Some(role_grant_id),
        redemption_id,
        claimed_signup_invite_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_token_debug_redacts_the_token() {
        let minted = generate_cord_invite_token();
        let rendered = format!("{minted:?}");
        assert!(!rendered.contains(&minted.token), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
        assert!(rendered.contains(&minted.token_hash), "{rendered}");
    }

    #[test]
    fn read_columns_omit_only_the_token_hash() {
        assert_eq!(
            fuz_db::omit_columns(&CORD_INVITE_COLUMNS, &["token_hash"]),
            CORD_INVITE_READ_COLUMNS
        );
    }

    #[test]
    fn manager_roles_are_the_roles_that_manage() {
        let managing: Vec<&str> = crate::roles::CORD_ROLES
            .into_iter()
            .filter(|role| CordRole::from_role(role).is_some_and(CordRole::can_manage))
            .collect();
        assert_eq!(managing, CORD_MANAGER_ROLES);
    }

    #[test]
    fn status_prefers_the_most_deliberate_reason() {
        use CordInviteStatus::{Active, Exhausted, Expired, Revoked};
        assert_eq!(cord_invite_status(false, false, None, 0), Active);
        assert_eq!(cord_invite_status(false, false, None, 5000), Active);
        assert_eq!(cord_invite_status(false, false, Some(2), 1), Active);
        assert_eq!(cord_invite_status(false, false, Some(2), 2), Exhausted);
        assert_eq!(cord_invite_status(false, true, Some(2), 2), Expired);
        assert_eq!(cord_invite_status(true, true, Some(2), 2), Revoked);
        assert_eq!(cord_invite_status(true, false, None, 0), Revoked);
    }

    #[test]
    fn statuses_serialize_as_snake_case() {
        assert_eq!(
            serde_json::to_value(CordInviteStatus::Exhausted).unwrap(),
            serde_json::json!("exhausted")
        );
    }

    #[test]
    fn tokens_are_random_and_hash_to_their_stored_digest() {
        let a = generate_cord_invite_token();
        let b = generate_cord_invite_token();
        assert_ne!(a.token, b.token);
        assert_eq!(a.token.len(), 43, "32 bytes, base64url, unpadded");
        assert!(is_cord_invite_token_in_bounds(&a.token));
        assert_eq!(hash_cord_invite_token(&a.token), a.token_hash);
        assert_eq!(a.token_hash.len(), 64);
        assert_ne!(a.token_hash, a.token, "the digest is not the token");
    }

    #[test]
    fn token_bounds_count_utf16_code_units_like_the_ts_schema() {
        assert!(!is_cord_invite_token_in_bounds(""));
        assert!(!is_cord_invite_token_in_bounds(
            &"a".repeat(CORD_INVITE_TOKEN_LENGTH_MAX + 1)
        ));
        assert!(is_cord_invite_token_in_bounds(
            &"a".repeat(CORD_INVITE_TOKEN_LENGTH_MAX)
        ));
        // two bytes, one code unit each: in bounds though over the max in bytes
        assert!(is_cord_invite_token_in_bounds(
            &"é".repeat(CORD_INVITE_TOKEN_LENGTH_MAX)
        ));
        // four bytes, two code units (a surrogate pair) each
        assert!(is_cord_invite_token_in_bounds(
            &"😀".repeat(CORD_INVITE_TOKEN_LENGTH_MAX / 2)
        ));
        assert!(!is_cord_invite_token_in_bounds(
            &"😀".repeat(CORD_INVITE_TOKEN_LENGTH_MAX / 2 + 1)
        ));
    }
}
