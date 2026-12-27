//! Queries for the `cord_invite_redemption` table: newcomer links redeemed
//! for a username.
//!
//! A link minted by an instance admin with `admits_newcomers` can bring
//! someone with no account onto the instance. They redeem the link for a
//! username ([`query_cord_invite_redeem`]), which reserves it as a spine
//! username invite created in the minter's name, then sign up through the
//! spine's stock invite-gated signup, which claims that invite, then accept
//! the link signed in ([`crate::invite::queries::query_cord_invite_accept`]).
//! The redemption row ties the three together: the link, the signup invite,
//! and, once they accept, the actor who joined.
//!
//! The spine's username invite carries no secret: whoever signs up first
//! with the reserved username claims it. Revoking the link deletes the
//! reservations still waiting on their signup
//! ([`query_cord_invite_redemption_release`]), and so does the expiry sweep
//! ([`crate::invite::sweep`]) once the link has been expired for longer
//! than the accept grace
//! ([`query_cord_invite_expired_with_waiting_redemptions`]).
//!
//! A reservation on an unexpired link is held for
//! [`CORD_INVITE_REDEMPTION_HOLD_SECONDS`] from its redemption. One still
//! waiting on its signup then is released and its use refunded to the link,
//! by the sweep's hold pass
//! ([`query_cord_invite_redemption_release_held_out`]) or by the next
//! redeem of the link, which releases every such reservation under its lock
//! on the link before it answers. Redeeming a waiting username again within
//! its hold answers it without extending the hold, so a username can't be
//! held past it without another redeem (and its share of the per-IP
//! budget). That redeem's refund and its new use cancel out, so a token
//! holder can keep a name reserved by redeeming it again every hour;
//! closing that needs a signup bound to a secret, which is out of scope
//! here. An expired link's reservations stay until the expiry pass, and a
//! revoke, the end of a link, and the expiry pass release without
//! refunding: the link is dead.
//!
//! The link's use is spent at redemption, so the accept that follows spends
//! none and still succeeds once the link's other uses run out. When the
//! newcomer's signup claimed no invite (under open signup, or because an
//! older invite matching their email won), accept finds the redemption by
//! their username instead and claims its invite then.
//!
//! Redemption locks the link's row, as accept does, so concurrent
//! redemptions and accepts of one link run one at a time and never spend
//! more uses than it has. Before it, the minter's account row is taken under
//! a share lock (the link read unlocked to find the minter, then re-checked
//! under its lock), so a purge of the minter, which holds that row and then
//! sets the link's `created_by` null, either commits first or waits for the
//! redemption. Accept key-shares the same row, after the cord's lock
//! ([`crate::invite::queries`] has why the two differ): redeem needs the
//! account's share lock for the issuer rule `query_create_invite` enforces,
//! and takes no cord lock, so the member verbs' cord-then-account order
//! never meets it. Every redemption then checks the minter can still mint the
//! link (`query_cord_invite_minter_can_mint`): their cord role, then their
//! global `admin` grant under another share lock, account before grant as
//! the last-admin guard takes them, so a delete of the minter or a revoke of
//! the grant either commits first and refuses the redemption, or waits for
//! the redemption to commit (a delete then deletes its signup invite with the
//! minter's other unclaimed ones). A change of the minter's cord role goes
//! through Cord's member verbs, which take the minter's account before the
//! link, so it is ordered the same way. Redeeming a username already waiting
//! on the link is checked too: accept refuses a link whose minter can't mint
//! it, so its reservations can't lead anyone in.
//!
//! Every function takes any `GenericClient`; call the writers inside a
//! transaction.

use deadpool_postgres::GenericClient;
use fuz_auth::ROLE_ADMIN;
use fuz_auth::account_queries::{query_account_by_username, query_account_lock_live_parties};
use fuz_auth::invite_queries::{
    CreateInviteInput, InviteCreateError, query_create_invite, query_invite_claim_unscoped,
    query_invite_delete_unclaimed,
};
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_member_queries::live_role_grant_sql;
use crate::cord_queries::{CordRow, query_cord_get};
use crate::invite::queries::CORD_INVITE_END_PASS_LIMIT;
use crate::invite::queries::{
    CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS, CordInviteError, CordInviteRow, CordInviteStatus,
    MinterAdminRead, query_cord_invite_by_token_hash, query_cord_invite_expired_beyond,
    query_cord_invite_lock_by_token_hash, query_cord_invite_minter_can_mint,
    query_cord_invite_spend_use,
};

/// The `cord_invite_redemption` table's columns, in projection order. The
/// PG-gated `columns` test checks they name every live column.
pub const CORD_INVITE_REDEMPTION_COLUMNS: [&str; 7] = [
    "id",
    "cord_invite_id",
    "signup_invite_id",
    "username",
    "created_at",
    "accepted_by",
    "accepted_at",
];

const CORD_INVITE_REDEMPTION_TIMESTAMP_COLUMNS: [&str; 2] = ["created_at", "accepted_at"];

/// How long a redemption holds its username for the newcomer's signup, in
/// seconds (one hour), from the redemption.
///
/// A reservation still unclaimed then is released and its use refunded to
/// the link; redeeming the username again within the hold doesn't extend
/// it.
pub const CORD_INVITE_REDEMPTION_HOLD_SECONDS: u32 = 60 * 60;

/// A `cord_invite_redemption` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteRedemptionRow {
    pub id: Uuid,
    /// The link redeemed.
    pub cord_invite_id: Uuid,
    /// The spine username invite the redemption created, or `None` once it
    /// was deleted unclaimed (by an instance admin, a release, or the hold
    /// running out).
    pub signup_invite_id: Option<Uuid>,
    /// The reserved username, lowercased.
    pub username: String,
    /// UTC ISO-8601, second precision, as is `accepted_at`.
    pub created_at: String,
    /// The actor who accepted the link after signing up.
    pub accepted_by: Option<Uuid>,
    pub accepted_at: Option<String>,
}

/// The projection qualified by `alias`, timestamps ISO-formatted.
fn redemption_cols(alias: &str) -> String {
    qualify_columns(
        &CORD_INVITE_REDEMPTION_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_INVITE_REDEMPTION_COLUMNS,
            &CORD_INVITE_REDEMPTION_TIMESTAMP_COLUMNS,
            alias,
        ),
    )
}

/// Decode the [`redemption_cols`] projection positionally.
fn decode_redemption(row: &Row) -> CordInviteRedemptionRow {
    CordInviteRedemptionRow {
        id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "id")),
        cord_invite_id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "cord_invite_id")),
        signup_invite_id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "signup_invite_id")),
        username: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "username")),
        created_at: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "created_at")),
        accepted_by: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "accepted_by")),
        accepted_at: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "accepted_at")),
    }
}

/// Selects a row when the actor `$1` holds a live global `$2` (`admin`)
/// grant ([`live_role_grant_sql`]); `lock` is the locking clause, if any.
fn global_admin_grant_sql(lock: &str) -> String {
    live_role_grant_sql(
        "1",
        &format!("rg.actor_id = $1 AND rg.role = $2 AND rg.scope_id IS NULL LIMIT 1 {lock}"),
    )
}

/// Whether the actor `actor_id` holds an active **global** `admin` grant, on
/// a live actor of a live account: the authority a newcomer link needs,
/// both when it's minted and whenever it's redeemed.
///
/// A locking read: `FOR SHARE OF rg` takes a share lock on the admitting
/// grant, so a concurrent revoke of it is ordered against this transaction
/// (it commits first and this read excludes the grant, or it waits for this
/// transaction). The actor and account tombstones are read but not locked,
/// as in the spine's own re-check.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_actor_holds_global_admin<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            &global_admin_grant_sql("FOR SHARE OF rg"),
            &[&actor_id, &ROLE_ADMIN],
        )
        .await?
        .is_some())
}

/// [`query_actor_holds_global_admin`] without the lock, for the minter checks
/// that take none: accept's, and the preview's.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_actor_holds_global_admin_unlocked<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(&global_admin_grant_sql(""), &[&actor_id, &ROLE_ADMIN])
        .await?
        .is_some())
}

/// A successful redemption.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteRedeemed {
    pub cord: CordRow,
    pub invite_id: Uuid,
    pub redemption: CordInviteRedemptionRow,
    /// `false` when this username's redemption through the link was already
    /// waiting, so this username's reservation is unchanged and no use was
    /// spent (other reservations past their hold may have been released; see
    /// `released_held_out`).
    pub created: bool,
    /// The link's reservations past their hold that this redeem released,
    /// refunding their uses, under its lock on the link before it answered.
    pub released_held_out: Option<CordInviteHoldReleased>,
}

/// Reservations released because their hold ran out, and the uses refunded
/// for them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteHoldReleased {
    /// The spine username invites deleted, never empty.
    pub released_signup_invite_ids: Vec<Uuid>,
    /// The uses given back to the link: one per release, but never taking
    /// `use_count` below zero.
    pub refunded: i32,
}

/// Redeem the newcomer link whose token hashes to `token_hash` for
/// `username`, which the caller has validated with the spine's username
/// rules and lowercased.
///
/// In order: read the link unlocked and share-lock its minter's account
/// (the module doc has why); lock the link; refuse it unknown (or its cord
/// gone), revoked, without `admits_newcomers`, or expired more than
/// [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`] ago; refuse it as revoked
/// when its minter can no longer mint it (`query_cord_invite_minter_can_mint`:
/// their account deleted or purged, out of the cord's managers, or no longer
/// holding a global `admin`). Then, when this username's redemption through
/// the link is still waiting (unaccepted, its signup invite unclaimed, and no
/// account holding the username), return it unchanged, spending nothing:
/// accept would still honor that reservation, so a newcomer retrying after a
/// failed signup can redeem it again. Before that check, on a link not yet
/// expired, every reservation past its hold
/// ([`CORD_INVITE_REDEMPTION_HOLD_SECONDS`]) is released and its use
/// refunded, so a held-out username is reserved afresh and a link those
/// reservations alone used up admits a new one. Otherwise the link must be
/// open to a new reservation: refuse it expired or exhausted; refuse a
/// username an account has (live or soft-deleted) or an unclaimed spine
/// invite reserves; then create the spine username invite in the minter's
/// name, record the redemption, and spend one use.
///
/// So a waiting username is answered with `created: false` wherever accept
/// would take it: within its hold on an active or exhausted link, and on
/// one expired within the grace, hold or not. A dead link, revoked (its
/// minter's authority ended included), expired past the grace, or not for
/// newcomers, refuses a waiting username
/// as it would any other, so it tells nobody which usernames are waiting on
/// it.
///
/// # Errors
///
/// [`CordInviteError`] naming why the link can't be redeemed for the
/// username, or a driver failure.
pub async fn query_cord_invite_redeem<C: GenericClient + ?Sized>(
    client: &C,
    token_hash: &str,
    username: &str,
) -> Result<CordInviteRedeemed, CordInviteError> {
    let Some(unlocked) = query_cord_invite_by_token_hash(client, token_hash).await? else {
        return Err(CordInviteError::NotFound);
    };
    let live_minter = match unlocked.created_by {
        Some(minter) if unlocked.admits_newcomers => query_lock_live_minter(client, minter).await?,
        _ => None,
    };
    let Some(invite) = query_cord_invite_lock_by_token_hash(client, token_hash).await? else {
        return Err(CordInviteError::NotFound);
    };
    // no cord lock: a redemption changes no membership
    let Some(cord) = query_cord_get(client, invite.cord_id).await? else {
        return Err(CordInviteError::NotFound);
    };
    let status = invite.status();
    if status == CordInviteStatus::Revoked {
        return Err(CordInviteError::Revoked);
    }
    if !invite.admits_newcomers {
        return Err(CordInviteError::NotForNewcomers);
    }
    if status == CordInviteStatus::Expired
        && query_cord_invite_expired_beyond(
            client,
            invite.id,
            CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
        )
        .await?
    {
        return Err(CordInviteError::Expired);
    }
    // ahead of the waiting check: accept refuses a link whose minter can't
    // mint it, waiting reservations included
    let minted_by = require_minting_minter(client, &invite, live_minter).await?;
    // on an unexpired link, release every reservation past its hold here,
    // under the link's lock, refunding their uses, so a link they alone used
    // up admits a new name and a held-out username is reserved afresh below;
    // an expired link's are left to the expiry pass
    let mut invite = invite;
    let released_held_out = if status == CordInviteStatus::Expired {
        None
    } else {
        release_held_out_redemptions(client, invite.id).await?
    };
    if let Some(released) = &released_held_out {
        invite.use_count = (invite.use_count - released.refunded).max(0);
    }
    let status = invite.status();
    // a waiting reservation is answered wherever accept would still honor it
    if let Some(redemption) = query_waiting_redemption(client, invite.id, username).await? {
        return Ok(CordInviteRedeemed {
            cord,
            invite_id: invite.id,
            redemption,
            created: false,
            released_held_out,
        });
    }
    // a new reservation needs a live link
    if status == CordInviteStatus::Expired {
        return Err(CordInviteError::Expired);
    }
    if status == CordInviteStatus::Exhausted {
        return Err(CordInviteError::Exhausted);
    }
    if query_account_by_username(client, username)
        .await
        .map_err(CellError::Db)?
        .is_some()
        || query_username_reserved(client, username).await?
    {
        return Err(CordInviteError::UsernameUnavailable);
    }
    let signup_invite = match query_create_invite(
        client,
        CreateInviteInput {
            email: None,
            username: Some(username),
            created_by: minted_by,
        },
    )
    .await
    {
        Ok(signup_invite) => signup_invite,
        // a concurrent reservation of the same username committed first
        Err(InviteCreateError::Duplicate) => return Err(CordInviteError::UsernameUnavailable),
        Err(InviteCreateError::IssuerNotActive) => return Err(CordInviteError::Revoked),
        Err(InviteCreateError::Query(e)) => return Err(CellError::Db(e).into()),
    };
    let sql = format!(
        "INSERT INTO cord_invite_redemption (cord_invite_id, signup_invite_id, username)
         VALUES ($1, $2, $3)
         RETURNING {}",
        redemption_cols("cord_invite_redemption"),
    );
    let redemption = decode_redemption(
        &client
            .query_one(&sql, &[&invite.id, &signup_invite.id, &username])
            .await
            .map_err(CellError::Db)?,
    );
    query_cord_invite_spend_use(client, invite.id).await?;
    Ok(CordInviteRedeemed {
        cord,
        invite_id: invite.id,
        redemption,
        created: true,
        released_held_out,
    })
}

/// Share-lock the account row of the actor `minter`, returning `minter` when
/// the actor and its account are live, `None` when the account is deleted or
/// tombstoned, or the actor is tombstoned or gone.
///
/// Through the spine's `query_account_lock_live_parties`, which resolves the
/// actor's account inside the locking statement and reads the actor's
/// tombstone after the lock. A tombstoned minter on a live account is
/// refused here, as [`require_minting_minter`]'s live-grant reads would
/// refuse it.
///
/// Taken before the link's lock, under the share lock `query_create_invite`
/// takes on its issuer's account. A removal of the minter takes that row
/// first: a purge then sets the link's `created_by` null through its
/// cascade, so the link's lock taken first would hold what the cascade waits
/// on while waiting on the account the purge holds. Every removal also takes
/// the row before the minter's `admin` grant (the last-admin guard's order),
/// which [`require_minting_minter`] reads after it. A removal committed first is
/// waited for and closes the link to new reservations; one arriving later
/// waits for the redemption, and a delete or purge then deletes its signup
/// invite with the minter's other unclaimed ones.
async fn query_lock_live_minter<C: GenericClient + ?Sized>(
    client: &C,
    minter: Uuid,
) -> Result<Option<Uuid>, CordInviteError> {
    let parties = query_account_lock_live_parties(client, &[], &[minter])
        .await
        .map_err(CellError::Db)?;
    Ok(parties.actor_is_live(&minter).then_some(minter))
}

/// The link's minter, if it is `live_minter` (whose account
/// [`query_lock_live_minter`] locked live before the link's lock) and can
/// still mint the link (`query_cord_invite_minter_can_mint`, its `admin`
/// grant share-locked); a null `created_by` fails closed. A link whose minter
/// can't mint it has ended, so it is refused as revoked.
///
/// `created_by` is re-read under the link's lock: a purge of the minter
/// committed between the unlocked read and the account lock has nulled it,
/// and any other change leaves the account locked for an actor that is no
/// longer the minter, so both refuse.
async fn require_minting_minter<C: GenericClient + ?Sized>(
    client: &C,
    invite: &CordInviteRow,
    live_minter: Option<Uuid>,
) -> Result<Uuid, CordInviteError> {
    let Some(minted_by) = invite.created_by else {
        return Err(CordInviteError::Revoked);
    };
    if live_minter != Some(minted_by) {
        return Err(CordInviteError::Revoked);
    }
    if !query_cord_invite_minter_can_mint(client, invite, MinterAdminRead::Locked).await? {
        return Err(CordInviteError::Revoked);
    }
    Ok(minted_by)
}

/// The redemption of `username` through the link `cord_invite_id` that is
/// still waiting on its newcomer: unaccepted, with its signup invite still
/// there and unclaimed, and no account (live or soft-deleted) holding the
/// username, compared lowercased as the spine compares usernames. An account
/// can take a waiting username without claiming its invite (under open
/// signup, or through an older email invite); the reservation can then never
/// be signed up, so redeem doesn't answer it as waiting: a redeem of the name
/// falls through to the new-username path, which refuses it. (Release and the
/// sweep still count it among a link's waiting reservations; dropping its
/// stale signup invite is harmless.)
async fn query_waiting_redemption<C: GenericClient + ?Sized>(
    client: &C,
    cord_invite_id: Uuid,
    username: &str,
) -> Result<Option<CordInviteRedemptionRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_invite_redemption r
         JOIN invite i ON i.id = r.signup_invite_id
         WHERE r.cord_invite_id = $1
           AND r.username = $2
           AND r.accepted_at IS NULL
           AND i.claimed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM account a WHERE LOWER(a.username) = LOWER($2)
           )",
        redemption_cols("r"),
    );
    Ok(client
        .query_opt(&sql, &[&cord_invite_id, &username])
        .await?
        .as_ref()
        .map(decode_redemption))
}

/// Whether an unclaimed spine invite names `username`, which the spine's
/// unique index would refuse to reserve again.
async fn query_username_reserved<C: GenericClient + ?Sized>(
    client: &C,
    username: &str,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            "SELECT 1 FROM invite
             WHERE claimed_at IS NULL AND username IS NOT NULL
               AND LOWER(username) = LOWER($1)
             LIMIT 1",
            &[&username],
        )
        .await?
        .is_some())
}

/// A redemption waiting on its newcomer's accept, locked by
/// [`query_cord_invite_redemption_pending_for_actor`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteRedemptionPending {
    pub id: Uuid,
    /// The redemption's signup invite and the caller's account, when the
    /// invite is still unclaimed: completing the redemption claims it.
    pub unclaimed_signup: Option<(Uuid, Uuid)>,
}

/// The actor's pending redemption of the link `cord_invite_id`, locked.
///
/// That is an unaccepted redemption whose signup invite was claimed by the
/// account the actor `actor_id` belongs to, or failing that, one whose
/// signup invite is still unclaimed and names that account's username
/// (lowercased, as the spine matches it).
///
/// The fallback covers a signup that claimed no invite: under open signup
/// the spine claims none, and with an older email-only invite matching the
/// signup's email it claims that one. It trusts the username exactly as far
/// as the spine's own signup would have, since that invite admits whoever
/// signs up with the username.
///
/// The redemption, and in the fallback its signup invite, stay locked until
/// the transaction ends.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_redemption_pending_for_actor<C: GenericClient + ?Sized>(
    client: &C,
    cord_invite_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<CordInviteRedemptionPending>, CellError> {
    if let Some(row) = client
        .query_opt(
            "SELECT r.id FROM cord_invite_redemption r
             JOIN invite i ON i.id = r.signup_invite_id
             JOIN actor ac ON ac.account_id = i.claimed_by
             WHERE r.cord_invite_id = $1
               AND ac.id = $2
               AND r.accepted_at IS NULL
             ORDER BY r.created_at, r.id
             LIMIT 1
             FOR NO KEY UPDATE OF r",
            &[&cord_invite_id, &actor_id],
        )
        .await?
    {
        return Ok(Some(CordInviteRedemptionPending {
            id: row.get(0),
            unclaimed_signup: None,
        }));
    }
    Ok(client
        .query_opt(
            "SELECT r.id, i.id, a.id FROM cord_invite_redemption r
             JOIN invite i ON i.id = r.signup_invite_id
             JOIN actor ac ON ac.id = $2
             JOIN account a ON a.id = ac.account_id
             WHERE r.cord_invite_id = $1
               AND r.accepted_at IS NULL
               AND i.claimed_at IS NULL
               AND r.username = LOWER(a.username)
             ORDER BY r.created_at, r.id
             LIMIT 1
             FOR NO KEY UPDATE OF r, i",
            &[&cord_invite_id, &actor_id],
        )
        .await?
        .map(|row| CordInviteRedemptionPending {
            id: row.get(0),
            unclaimed_signup: Some((row.get(1), row.get(2))),
        }))
}

/// Mark the pending redemption `pending` accepted by the actor `actor_id`,
/// now, first claiming its signup invite for the caller's account when their
/// signup didn't.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure, or [`CellError::Decode`] if the
/// locked signup invite was somehow claimed already.
pub async fn query_cord_invite_redemption_complete<C: GenericClient + ?Sized>(
    client: &C,
    pending: &CordInviteRedemptionPending,
    actor_id: Uuid,
) -> Result<(), CellError> {
    if let Some((signup_invite_id, account_id)) = pending.unclaimed_signup
        && !query_invite_claim_unscoped(client, &signup_invite_id, &account_id).await?
    {
        return Err(CellError::Decode(format!(
            "signup invite {signup_invite_id} was claimed despite its row lock"
        )));
    }
    client
        .execute(
            "UPDATE cord_invite_redemption SET accepted_by = $2, accepted_at = NOW()
             WHERE id = $1 AND accepted_at IS NULL",
            &[&pending.id, &actor_id],
        )
        .await?;
    Ok(())
}

/// Delete the spine username invites of the link `cord_invite_id`'s
/// redemptions that are still waiting on their signup, through the spine's
/// own [`query_invite_delete_unclaimed`], and return their ids.
///
/// Callers hold the link's lock and call this once the link refuses its
/// newcomers' accepts: revoked, or expired past the accept grace. A claimed
/// invite stays: its account exists, and the dead link refuses its accept.
/// The redemptions stay as the record, their `signup_invite_id` nulled by
/// the foreign key, so nothing can accept through them.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_redemption_release<C: GenericClient + ?Sized>(
    client: &C,
    cord_invite_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    let waiting: Vec<Uuid> = client
        .query(
            "SELECT i.id FROM cord_invite_redemption r
             JOIN invite i ON i.id = r.signup_invite_id
             WHERE r.cord_invite_id = $1
               AND r.accepted_at IS NULL
               AND i.claimed_at IS NULL
             ORDER BY r.created_at, r.id",
            &[&cord_invite_id],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    let mut released = Vec::with_capacity(waiting.len());
    for signup_invite_id in waiting {
        // rechecks `claimed_at`, so a signup that claimed it meanwhile keeps it
        if query_invite_delete_unclaimed(client, &signup_invite_id).await? {
            released.push(signup_invite_id);
        }
    }
    Ok(released)
}

/// Release the held-out reservations of the link `cord_invite_id` and refund
/// their uses.
///
/// Those whose hold ([`CORD_INVITE_REDEMPTION_HOLD_SECONDS`], by the database
/// clock) has run out while still waiting on their signup; `None` when none
/// was released.
///
/// The sweep's hold pass, under its locks on the minter's account and the
/// link. Each spine invite is deleted through
/// [`query_invite_delete_unclaimed`], which rechecks `claimed_at`, so a
/// signup claiming one at the boundary keeps it (the delete waits on the
/// signup's row lock and then finds it claimed) and its use stays spent. The
/// refund never takes `use_count` below zero.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_redemption_release_held_out<C: GenericClient + ?Sized>(
    client: &C,
    cord_invite_id: Uuid,
) -> Result<Option<CordInviteHoldReleased>, CellError> {
    release_held_out_redemptions(client, cord_invite_id).await
}

/// [`query_cord_invite_redemption_release_held_out`]'s body, which a redeem
/// also runs under its own lock on the link.
async fn release_held_out_redemptions<C: GenericClient + ?Sized>(
    client: &C,
    cord_invite_id: Uuid,
) -> Result<Option<CordInviteHoldReleased>, CellError> {
    let held_out: Vec<Uuid> = client
        .query(
            "SELECT i.id FROM cord_invite_redemption r
             JOIN invite i ON i.id = r.signup_invite_id
             WHERE r.cord_invite_id = $1
               AND r.accepted_at IS NULL
               AND i.claimed_at IS NULL
               AND r.created_at + $2::bigint * INTERVAL '1 second' <= NOW()
             ORDER BY r.created_at, r.id",
            &[
                &cord_invite_id,
                &i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS),
            ],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    let mut released = Vec::with_capacity(held_out.len());
    for signup_invite_id in held_out {
        // rechecks `claimed_at`, so a signup that claimed it meanwhile keeps it
        if query_invite_delete_unclaimed(client, &signup_invite_id).await? {
            released.push(signup_invite_id);
        }
    }
    if released.is_empty() {
        return Ok(None);
    }
    let count = i32::try_from(released.len())
        .map_err(|_| CellError::Decode("too many reservations to refund".to_owned()))?;
    // the caller holds the link's lock, so the count read here stands
    let use_count: i32 = client
        .query_one(
            "SELECT use_count FROM cord_invite WHERE id = $1",
            &[&cord_invite_id],
        )
        .await?
        .get(0);
    let refunded = count.min(use_count).max(0);
    client
        .execute(
            "UPDATE cord_invite SET use_count = use_count - $2::int WHERE id = $1",
            &[&cord_invite_id, &refunded],
        )
        .await?;
    Ok(Some(CordInviteHoldReleased {
        released_signup_invite_ids: released,
        refunded,
    }))
}

/// The links the sweep's hold pass releases and refunds, the longest-held
/// first, at most `CORD_INVITE_END_PASS_LIMIT` a pass.
///
/// Those holding a reservation whose hold has run out while it still waits
/// on its signup.
///
/// Only unrevoked, unexpired links: an expired one's reservations wait for
/// the expiry pass, which releases them past the accept grace without a
/// refund. Unlocked: the sweep locks each link on its own before releasing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_with_held_out_redemptions<C: GenericClient + ?Sized>(
    client: &C,
) -> Result<Vec<Uuid>, CellError> {
    let sql = format!(
        "SELECT ci.id FROM cord_invite ci
         JOIN cord_invite_redemption r ON r.cord_invite_id = ci.id
         JOIN invite i ON i.id = r.signup_invite_id
         WHERE ci.revoked_at IS NULL
           AND (ci.expires_at IS NULL OR ci.expires_at > NOW())
           AND r.accepted_at IS NULL
           AND i.claimed_at IS NULL
           AND r.created_at + $1::bigint * INTERVAL '1 second' <= NOW()
         GROUP BY ci.id
         ORDER BY MIN(r.created_at), ci.id
         LIMIT {CORD_INVITE_END_PASS_LIMIT}"
    );
    Ok(client
        .query(&sql, &[&i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS)])
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect())
}

/// The links that expired more than `grace_seconds` ago and still have
/// waiting reservations: what the expiry sweep releases.
///
/// A waiting reservation is an unaccepted redemption whose spine invite is
/// unclaimed. Expiry is by the database clock; the soonest expired come
/// first. Revoked links qualify too; their revoke released what was waiting
/// then.
///
/// Unlocked: the sweep locks each link on its own before releasing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_invite_expired_with_waiting_redemptions<C: GenericClient + ?Sized>(
    client: &C,
    grace_seconds: u32,
) -> Result<Vec<Uuid>, CellError> {
    Ok(client
        .query(
            "SELECT ci.id FROM cord_invite ci
             WHERE ci.expires_at IS NOT NULL
               AND ci.expires_at + $1::bigint * INTERVAL '1 second' <= NOW()
               AND EXISTS (
                 SELECT 1 FROM cord_invite_redemption r
                 JOIN invite i ON i.id = r.signup_invite_id
                 WHERE r.cord_invite_id = ci.id
                   AND r.accepted_at IS NULL
                   AND i.claimed_at IS NULL
               )
             ORDER BY ci.expires_at, ci.id",
            &[&i64::from(grace_seconds)],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect())
}
