//! The invite sweep, which tidies links and reservations in three passes.
//!
//! It ends the links whose minter can no longer mint them, releases the
//! waiting reservations of newcomer links that expired past the accept
//! grace, and releases, with a refund, the reservations whose hold ran out.
//!
//! A redemption reserves its username as a spine username invite, which the
//! stock signup admits whoever signs up with. Revoking the link releases the
//! reservations still waiting on their signup; expiry alone doesn't, and
//! once a link has been expired for longer than
//! [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`], accept refuses its
//! newcomers, so its waiting reservations can no longer lead anyone into the
//! cord. The sweep deletes them, so the stock signup stops admitting their
//! usernames on an invite-gated instance.
//!
//! [`crate::runtime::run_app`] runs [`spawn_cord_invite_sweep`] beside the
//! server, on the spine's periodic task loop
//! ([`fuz_http::spawn_periodic`]): a pass at startup, after migrations, then
//! one every [`CORD_INVITE_SWEEP_INTERVAL`], until shutdown, unless the
//! server's [`CordInviteSweepSchedule`] is `Off`. Each tick runs
//! the end pass, then the expiry pass, then the hold pass.
//!
//! A link lives only while its minter can still mint it
//! ([`query_cord_invite_minter_can_mint`]). Cord's member verbs end a link
//! when they take that away; accept, redeem, and preview refuse it at use
//! when something else did (an account delete or purge, a lost global
//! `admin`). The end pass ([`cord_invite_end_pass`]) stamps those links
//! `revoked`, so the managers' list catches up on later passes, and
//! releases their waiting reservations: it selects the unrevoked links,
//! not yet expired past the grace, whose minter can't mint them (the oldest
//! first, at most `CORD_INVITE_END_PASS_LIMIT` a pass), then ends each in its own transaction. It locks the minter's
//! account `FOR SHARE` and then the link, both with `SKIP LOCKED`, the order
//! accept and redeem take, so a link whose account or row another
//! transaction holds waits for the next pass. It re-checks
//! the rule under the locks, revokes and releases through
//! [`query_cord_invite_revoke`], and audits `cord_invite_revoke` with
//! `reason: "minter_lost_authority"` and the released spine invite ids, with
//! no actor, account, or IP.
//!
//! The expiry pass ([`cord_invite_sweep_pass`]) selects the links expired
//! past the grace (by the database clock) that still have waiting
//! reservations, then releases each in its own transaction: it share-locks
//! the minter's account and then takes the link's lock, the link lock accept
//! and redeem take, both with `SKIP LOCKED`, so it orders against them and
//! against a soft-delete or purge of the minter as revoke does, and a link
//! that's busy waits for the next pass. It then releases through
//! [`query_cord_invite_redemption_release`] and audits `cord_invite_expire`
//! with the released spine invite ids, in the same transaction. The event
//! has no actor, account, or IP: no request is behind it.
//!
//! The hold pass ([`cord_invite_hold_pass`]) selects the live links (not
//! revoked, not expired) holding a reservation still waiting on its signup
//! a hold
//! ([`crate::invite::redemption_queries::CORD_INVITE_REDEMPTION_HOLD_SECONDS`])
//! after it was made, the longest-held first and at most
//! `CORD_INVITE_END_PASS_LIMIT` a pass, then
//! releases each link's in its own transaction, under the same `SKIP LOCKED`
//! locks as the end pass, through
//! [`query_cord_invite_redemption_release_held_out`], which refunds their
//! uses to the link. It audits `cord_invite_redemption_expire`
//! with the released spine invite ids and the uses refunded, with no actor,
//! account, or IP. A signup claiming a reservation as the pass reaches it
//! keeps it: the pass waits on the signup's lock on the spine invite and then
//! finds it claimed.
//!
//! Failures never stop the server: a failed link is logged and the pass
//! moves on, and a pass that can't reach the database is logged and retried
//! on the next tick.

use std::sync::Arc;
use std::time::Duration;

use deadpool_postgres::{Object, Pool};
use fuz_auth::{AuditEmitter, AuditLogInput, AuditRouting, CollectingAuditPostCommit};
use fuz_cell::CellError;
use fuz_db::{DbError, commit_checked};
use fuz_http::CancellationToken;
use serde_json::json;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::invite::queries::{
    CORD_INVITE_END_REASON_MINTER_LOST_AUTHORITY, CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
    CordInviteRevoked, MinterAdminRead, query_cord_invite_minter_can_mint,
    query_cord_invite_minter_lost_authority, query_cord_invite_revoke,
    query_cord_invite_try_lock_expired_beyond, query_cord_invite_try_lock_holding,
    query_cord_invite_try_lock_unrevoked,
};
use crate::invite::redemption_queries::{
    CordInviteHoldReleased, query_cord_invite_expired_with_waiting_redemptions,
    query_cord_invite_redemption_release, query_cord_invite_redemption_release_held_out,
    query_cord_invite_with_held_out_redemptions,
};

/// How often the invite sweep runs after its startup pass (10 minutes).
pub const CORD_INVITE_SWEEP_INTERVAL: Duration = Duration::from_mins(10);

/// The audit event a sweep writes for each link it releases.
pub const CORD_INVITE_EXPIRE_AUDIT_EVENT: &str = "cord_invite_expire";

/// The audit event the end pass writes for each link it ends, as a revoke
/// writes.
pub const CORD_INVITE_REVOKE_AUDIT_EVENT: &str = "cord_invite_revoke";

/// The audit event the hold pass writes for each link whose reservations it
/// releases, and a redeem for a reservation past its hold it releases.
pub const CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT: &str = "cord_invite_redemption_expire";

/// One link's reservations the hold pass released.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteHoldExpired {
    pub cord_id: Uuid,
    pub invite_id: Uuid,
    /// The spine username invites deleted, never empty.
    pub released_signup_invite_ids: Vec<Uuid>,
    /// The uses refunded to the link.
    pub refunded: i32,
}

/// One link the end pass ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteEnded {
    pub cord_id: Uuid,
    pub invite_id: Uuid,
    /// The spine username invites deleted, possibly none.
    pub released_signup_invite_ids: Vec<Uuid>,
}

/// One link's reservations, released by a sweep pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordInviteExpireReleased {
    pub cord_id: Uuid,
    pub invite_id: Uuid,
    /// The spine username invites deleted, never empty.
    pub released_signup_invite_ids: Vec<Uuid>,
}

/// Whether a server runs the invite sweep beside itself, and how often.
///
/// A required choice, as the spine's `AuthCleanupSchedule` is: `cordd` runs
/// it [`Every`](Self::Every) [`CORD_INVITE_SWEEP_INTERVAL`], and
/// `testing_cordd` turns it [`Off`](Self::Off), so no pass writes beside the
/// cross-backend suites; the database suites drive the passes directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordInviteSweepSchedule {
    /// A pass when the server starts serving, then one per `interval`,
    /// which must be nonzero.
    Every { interval: Duration },
    /// No sweep.
    Off,
}

/// Spawn the invite sweep, which runs until `shutdown` is cancelled: a pass
/// now, then one every `interval`, each the end pass, the expiry pass, and
/// the hold pass.
///
/// Shutdown drops a pass in progress, which rolls back the link it was on;
/// the next start's pass picks it up. The handle resolves once the sweep has
/// stopped.
///
/// # Panics
///
/// If `interval` is zero, or when called outside a tokio runtime.
pub fn spawn_cord_invite_sweep(
    pool: Pool,
    audit: Arc<AuditEmitter>,
    interval: Duration,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    fuz_http::spawn_periodic("cord invite sweep", interval, shutdown, move || {
        let pool = pool.clone();
        let audit = Arc::clone(&audit);
        async move {
            let ended = cord_invite_end_pass(&pool, &audit).await;
            if !ended.is_empty() {
                tracing::info!(
                    links = ended.len(),
                    "ended the invite links whose minter can no longer mint them"
                );
            }
            let released = cord_invite_sweep_pass(&pool, &audit).await;
            if !released.is_empty() {
                tracing::info!(
                    links = released.len(),
                    "released the waiting reservations of expired newcomer links"
                );
            }
            let held_out = cord_invite_hold_pass(&pool, &audit).await;
            if !held_out.is_empty() {
                tracing::info!(
                    links = held_out.len(),
                    "released the reservations whose hold ran out"
                );
            }
            // a pass logs its own failures and never fails the loop
            Ok::<(), !>(())
        }
    })
}

/// One end pass, returning the links it ended.
///
/// Ends every unrevoked link, not yet expired past
/// [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`], whose minter can no longer
/// mint it, each in its own transaction, auditing `cord_invite_revoke` for
/// each.
///
/// Never fails: a database it can't reach, or a link that fails, is logged
/// at `warn` and left for the next pass.
pub async fn cord_invite_end_pass(pool: &Pool, audit: &Arc<AuditEmitter>) -> Vec<CordInviteEnded> {
    let mut client = match pool.get().await {
        Ok(client) => client,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite end pass: no database connection"
            );
            return Vec::new();
        }
    };
    let invite_ids = match query_cord_invite_minter_lost_authority(
        &client,
        CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
    )
    .await
    {
        Ok(invite_ids) => invite_ids,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite end pass: selecting links failed"
            );
            return Vec::new();
        }
    };
    let mut ended = Vec::new();
    for invite_id in invite_ids {
        match end_link(&mut client, audit, invite_id).await {
            Ok(Some(link)) => ended.push(link),
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(
                    error = %fuz_sys::cli::format_error_chain(&e),
                    %invite_id,
                    "cord invite end pass: ending a link failed"
                );
            }
        }
    }
    ended
}

/// End one link in its own transaction, or `None` when it or its minter's
/// account is busy, or it no longer qualifies.
async fn end_link(
    client: &mut Object,
    audit: &Arc<AuditEmitter>,
    invite_id: Uuid,
) -> Result<Option<CordInviteEnded>, SweepLinkError> {
    let tx = client.transaction().await.map_err(CellError::Db)?;
    // dropping `tx` uncommitted rolls it back
    let Some(invite) = query_cord_invite_try_lock_unrevoked(&tx, invite_id).await? else {
        return Ok(None);
    };
    // the minter may have regained what they lost since the pass selected it
    if query_cord_invite_minter_can_mint(&tx, &invite, MinterAdminRead::Unlocked).await? {
        return Ok(None);
    }
    let Some(CordInviteRevoked {
        revoked: true,
        released_signup_invite_ids,
        ..
    }) = query_cord_invite_revoke(&tx, invite.cord_id, invite.id).await?
    else {
        return Ok(None);
    };
    let post_commit = CollectingAuditPostCommit::default();
    // no request behind it, so no actor, account, or IP
    audit
        .emit_in_tx(
            &tx,
            AuditLogInput::for_custom_event(
                CORD_INVITE_REVOKE_AUDIT_EVENT,
                AuditRouting::InTx,
                AuditRouting::Pool,
            )
            .metadata(json!({
                "cord_id": invite.cord_id,
                "invite_id": invite.id,
                "released_signup_invite_ids": released_signup_invite_ids,
                "reason": CORD_INVITE_END_REASON_MINTER_LOST_AUTHORITY,
            })),
            &post_commit,
        )
        .await
        .map_err(CellError::Db)?;
    commit_checked(tx).await.map_err(SweepLinkError::Commit)?;
    post_commit.drain().await;
    Ok(Some(CordInviteEnded {
        cord_id: invite.cord_id,
        invite_id: invite.id,
        released_signup_invite_ids,
    }))
}

/// One hold pass, returning what it released.
///
/// Releases the reservations of every live (unrevoked, unexpired) link whose
/// hold
/// ([`crate::invite::redemption_queries::CORD_INVITE_REDEMPTION_HOLD_SECONDS`])
/// ran out while they waited on their signup, refunding their uses, each
/// link in its own transaction, auditing `cord_invite_redemption_expire` for
/// each.
///
/// Never fails: a database it can't reach, or a link that fails, is logged
/// at `warn` and left for the next pass.
pub async fn cord_invite_hold_pass(
    pool: &Pool,
    audit: &Arc<AuditEmitter>,
) -> Vec<CordInviteHoldExpired> {
    let mut client = match pool.get().await {
        Ok(client) => client,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite hold pass: no database connection"
            );
            return Vec::new();
        }
    };
    let invite_ids = match query_cord_invite_with_held_out_redemptions(&client).await {
        Ok(invite_ids) => invite_ids,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite hold pass: selecting links failed"
            );
            return Vec::new();
        }
    };
    let mut expired = Vec::new();
    for invite_id in invite_ids {
        match hold_link(&mut client, audit, invite_id).await {
            Ok(Some(link)) => expired.push(link),
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(
                    error = %fuz_sys::cli::format_error_chain(&e),
                    %invite_id,
                    "cord invite hold pass: releasing a link's held-out reservations failed"
                );
            }
        }
    }
    expired
}

/// Release one link's held-out reservations in their own transaction, or
/// `None` when it or its minter's account is busy, it no longer qualifies,
/// or a signup claimed what was waiting.
async fn hold_link(
    client: &mut Object,
    audit: &Arc<AuditEmitter>,
    invite_id: Uuid,
) -> Result<Option<CordInviteHoldExpired>, SweepLinkError> {
    let tx = client.transaction().await.map_err(CellError::Db)?;
    // dropping `tx` uncommitted rolls it back
    let Some(invite) = query_cord_invite_try_lock_holding(&tx, invite_id).await? else {
        return Ok(None);
    };
    let Some(CordInviteHoldReleased {
        released_signup_invite_ids,
        refunded,
    }) = query_cord_invite_redemption_release_held_out(&tx, invite.id).await?
    else {
        return Ok(None);
    };
    let post_commit = CollectingAuditPostCommit::default();
    // no request behind it, so no actor, account, or IP
    audit
        .emit_in_tx(
            &tx,
            AuditLogInput::for_custom_event(
                CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT,
                AuditRouting::InTx,
                AuditRouting::Pool,
            )
            .metadata(json!({
                "cord_id": invite.cord_id,
                "invite_id": invite.id,
                "released_signup_invite_ids": released_signup_invite_ids,
                "refunded": refunded,
            })),
            &post_commit,
        )
        .await
        .map_err(CellError::Db)?;
    commit_checked(tx).await.map_err(SweepLinkError::Commit)?;
    post_commit.drain().await;
    Ok(Some(CordInviteHoldExpired {
        cord_id: invite.cord_id,
        invite_id: invite.id,
        released_signup_invite_ids,
        refunded,
    }))
}

/// One sweep pass, returning what it released.
///
/// Releases the waiting reservations of every newcomer link expired past
/// [`CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS`], each link in its own
/// transaction, auditing `cord_invite_expire` for each.
///
/// Never fails: a database it can't reach, or a link that fails, is logged
/// at `warn` and left for the next pass.
pub async fn cord_invite_sweep_pass(
    pool: &Pool,
    audit: &Arc<AuditEmitter>,
) -> Vec<CordInviteExpireReleased> {
    let mut client = match pool.get().await {
        Ok(client) => client,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite sweep: no database connection"
            );
            return Vec::new();
        }
    };
    let invite_ids = match query_cord_invite_expired_with_waiting_redemptions(
        &client,
        CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
    )
    .await
    {
        Ok(invite_ids) => invite_ids,
        Err(e) => {
            tracing::warn!(
                error = %fuz_sys::cli::format_error_chain(&e),
                "cord invite sweep: selecting expired links failed"
            );
            return Vec::new();
        }
    };
    let mut released = Vec::new();
    for invite_id in invite_ids {
        match sweep_link(&mut client, audit, invite_id).await {
            Ok(Some(link)) => released.push(link),
            Ok(None) => {}
            Err(e) => {
                tracing::warn!(
                    error = %fuz_sys::cli::format_error_chain(&e),
                    %invite_id,
                    "cord invite sweep: releasing a link's reservations failed"
                );
            }
        }
    }
    released
}

/// Why releasing one link failed: a statement inside its transaction, or
/// the commit.
#[derive(Debug, thiserror::Error)]
enum SweepLinkError {
    /// A driver or decode failure inside the transaction.
    #[error(transparent)]
    Query(#[from] CellError),
    /// The `COMMIT` failed, or [`commit_checked`]'s pre-commit probe found
    /// the transaction aborted and rolled it back.
    #[error("commit failed")]
    Commit(#[source] DbError),
}

/// Release one link's waiting reservations in their own transaction, or
/// `None` when the link is busy, no longer qualifies, or had nothing left
/// to release.
async fn sweep_link(
    client: &mut Object,
    audit: &Arc<AuditEmitter>,
    invite_id: Uuid,
) -> Result<Option<CordInviteExpireReleased>, SweepLinkError> {
    let tx = client.transaction().await.map_err(CellError::Db)?;
    // dropping `tx` uncommitted rolls it back
    let Some(cord_id) = query_cord_invite_try_lock_expired_beyond(
        &tx,
        invite_id,
        CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
    )
    .await?
    else {
        return Ok(None);
    };
    let released_signup_invite_ids = query_cord_invite_redemption_release(&tx, invite_id).await?;
    if released_signup_invite_ids.is_empty() {
        // a signup claimed what was waiting since the pass selected the link
        return Ok(None);
    }
    // the listener fan-out (the admin audit stream) runs once the row commits
    let post_commit = CollectingAuditPostCommit::default();
    // no request behind it, so no actor, account, or IP
    audit
        .emit_in_tx(
            &tx,
            AuditLogInput::for_custom_event(
                CORD_INVITE_EXPIRE_AUDIT_EVENT,
                AuditRouting::InTx,
                AuditRouting::Pool,
            )
            .metadata(json!({
                "cord_id": cord_id,
                "invite_id": invite_id,
                "released_signup_invite_ids": released_signup_invite_ids,
            })),
            &post_commit,
        )
        .await
        .map_err(CellError::Db)?;
    commit_checked(tx).await.map_err(SweepLinkError::Commit)?;
    post_commit.drain().await;
    Ok(Some(CordInviteExpireReleased {
        cord_id,
        invite_id,
        released_signup_invite_ids,
    }))
}

#[cfg(test)]
mod tests {
    use fuz_testing::{LogCapture, unreachable_pool};

    use super::*;

    #[tokio::test]
    async fn a_pass_without_a_database_logs_and_releases_nothing() {
        let pool = unreachable_pool();
        let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
        assert!(cord_invite_end_pass(&pool, &audit).await.is_empty());
        assert!(cord_invite_sweep_pass(&pool, &audit).await.is_empty());
        assert!(cord_invite_hold_pass(&pool, &audit).await.is_empty());
    }

    #[tokio::test]
    async fn the_sweep_survives_an_outage_and_stops_on_shutdown() {
        let logs = LogCapture::start();
        let pool = unreachable_pool();
        let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
        let shutdown = CancellationToken::new();
        let sweep =
            spawn_cord_invite_sweep(pool, audit, Duration::from_millis(10), shutdown.clone());
        // each tick's last pass logs its failure, so a later tick's shows the
        // sweep went on past an outage
        let mut failed_ticks = 0;
        tokio::time::timeout(Duration::from_secs(10), async {
            while failed_ticks < 3 {
                tokio::time::sleep(Duration::from_millis(5)).await;
                failed_ticks += logs
                    .take_at(tracing::Level::WARN)
                    .iter()
                    .filter(|event| {
                        event.message == "cord invite hold pass: no database connection"
                    })
                    .count();
            }
        })
        .await
        .expect("an outage doesn't end the sweep");
        shutdown.cancel();
        tokio::time::timeout(Duration::from_secs(10), sweep)
            .await
            .expect("the sweep stops once shutdown is cancelled")
            .expect("the sweep task ends cleanly");
    }
}
