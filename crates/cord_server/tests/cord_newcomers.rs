//! Database tests for newcomer links
//! (`cord_server::invite::redemption_queries`, and accept after a
//! redemption in `cord_server::invite::queries`).
//!
//! What only the database can show: a redemption creates the spine's
//! username invite in the minter's name, records the redemption, and spends
//! one use; redeeming the same username again changes nothing wherever
//! accept would still honor it (an exhausted link, or one expired within the
//! grace), is refused on a link expired past the grace, and answers as a
//! fresh redemption once its spine invite is gone, or once an account holds
//! its username; a taken or reserved username is refused, though an ended or
//! expired link answers it with its own refusal, as it does a free one; the
//! minter's authority (their cord role and global `admin`) is re-read at
//! every redemption and every accept, so a demoted, deleted, tombstoned, or
//! purged minter ends the link, waiting reservations and pending accepts
//! included; concurrent redemptions never spend more uses than the link has;
//! the newcomer's accept after signing up spends nothing, even from an
//! exhausted link or within the grace after expiry, and finds the
//! redemption by username when their signup claimed no invite; and a
//! revoke deletes the waiting reservations, so the stock signup no longer
//! admits them, as does the expiry sweep's pass
//! (`cord_server::invite::sweep`) for links expired past the grace,
//! skipping a link another transaction holds. Last, the upkeep tasks the
//! server runs (`fuz_auth::AuthCleanup`, and the sweep
//! `cord_server::runtime::extra_upkeep` builds): their startup passes run that
//! sweep and the spine's auth cleanup, which closes the expired session it
//! deletes through the closer they're handed, and they end on shutdown.
//!
//! The scenarios run in order from one test function, over a database of
//! their own (`crate::common::DB`), but for the tests on PostgreSQL alone:
//! the races that observe a lock wait, which only PostgreSQL shows, and the
//! expiry sweep with the upkeep tasks, whose `SKIP LOCKED` pass needs
//! row-granular locks pglet doesn't have yet.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;
use std::time::Duration;

use crate::common::{
    CordDispatcher, DB, Remover, accept, account_of, add_member, commit_once_waited_on,
    create_cord, held_tx, mint, purge_first, purge_second, redeem, redemption_list, status_of,
};
use cord_server::cord_authz::CordRole;
use cord_server::cord_chat_attachment_sweep::{
    CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL, CordChatAttachmentSweepSchedule,
};
use cord_server::cord_member_queries::cord_offer_check;
use cord_server::cord_member_queries::{query_cord_leave, query_cord_member_remove};
use cord_server::cord_queries::CordRow;
use cord_server::cord_queries::query_cord_rename;
use cord_server::invite::queries::{
    CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS, CordInviteError, CordInviteStatus,
    hash_cord_invite_token, query_cord_invite_accept, query_cord_invite_find,
    query_cord_invite_revoke,
};
use cord_server::invite::redemption_queries::{
    CORD_INVITE_REDEMPTION_HOLD_SECONDS, CordInviteRedeemed, query_actor_holds_global_admin,
    query_actor_holds_global_admin_unlocked,
};
use cord_server::invite::sweep::{
    CORD_INVITE_EXPIRE_AUDIT_EVENT, CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT,
    CORD_INVITE_SWEEP_INTERVAL, CordInviteExpireReleased, CordInviteSweepSchedule,
    cord_invite_hold_pass, cord_invite_sweep_pass,
};
use cord_server::roles::CORD_SCOPE_KIND;
use cord_server::runtime::extra_upkeep;
use fuz_auth::actor_queries::query_count_active_accounts_with_global_role_locked;
use fuz_auth::invite_queries::{
    CreateInviteInput, query_create_invite, query_invite_claim_unscoped,
    query_invite_find_unclaimed_match_for_update,
};
use fuz_auth::{AuditEmitter, AuditLogEvent, ROLE_ADMIN};
use fuz_cell::CellError;
use fuz_db::tokio_postgres::error::SqlState;
use fuz_db::{ActionDb, Pool};
use fuz_testing::{
    assert_rpc_ok, execute_sql, grant_role, grant_scoped_role, in_tx, query_scalar, seed_actor,
    until_blocked_by, until_lock_waiters, until_lock_waiters_or,
};
use serde_json::json;
use uuid::Uuid;

/// Seed an actor holding a global `admin` grant.
async fn seed_admin(pool: &Pool, username: &str) -> Uuid {
    let actor = seed_actor(pool, username).await;
    grant_role(pool, actor, ROLE_ADMIN).await;
    actor
}

/// Seed an actor who may mint newcomer links on the cord `cord_id`: a global
/// `admin` and one of the cord's stewards.
async fn seed_minter(pool: &Pool, cord_id: Uuid, username: &str) -> Uuid {
    let actor = seed_admin(pool, username).await;
    add_member(pool, cord_id, actor, CordRole::Steward).await;
    actor
}

/// What the stock signup does with a username invite: create the account and
/// claim the invite. Returns the new actor.
async fn sign_up(pool: &Pool, username: &str) -> Uuid {
    let actor = seed_actor(pool, username).await;
    let client = pool.get().await.expect("pool.get");
    let (invite_id, account_id): (Uuid, Uuid) = {
        let row = client
            .query_one(
                "SELECT i.id, ac.account_id FROM invite i, actor ac
                 WHERE i.username = $1 AND i.claimed_at IS NULL AND ac.id = $2",
                &[&username, &actor],
            )
            .await
            .expect("the invite signup would match");
        (row.get(0), row.get(1))
    };
    assert!(
        query_invite_claim_unscoped(&client, &invite_id, &account_id)
            .await
            .expect("claim")
    );
    actor
}

async fn use_count(pool: &Pool, invite_id: Uuid) -> i32 {
    query_scalar(
        pool,
        "SELECT use_count FROM cord_invite WHERE id = $1",
        &[&invite_id],
    )
    .await
}

/// Move the redemptions of `username` through the link `invite_id` to
/// `seconds` ago, as a hold would see them.
async fn backdate_redemption(pool: &Pool, invite_id: Uuid, username: &str, seconds: i64) {
    execute_sql(
        pool,
        "UPDATE cord_invite_redemption
             SET created_at = NOW() - $3::bigint * INTERVAL '1 second'
             WHERE cord_invite_id = $1 AND username = $2",
        &[&invite_id, &username, &seconds],
    )
    .await;
}

/// Move the link's expiry to `seconds` ago.
async fn backdate(pool: &Pool, invite_id: Uuid, seconds: i64) {
    execute_sql(
        pool,
        "UPDATE cord_invite SET expires_at = NOW() - $2::bigint * INTERVAL '1 second'
             WHERE id = $1",
        &[&invite_id, &seconds],
    )
    .await;
}

/// Whether the stock signup would find an invite for `username` (with no
/// email), the predicate it admits or refuses on.
async fn signup_admits(pool: &Pool, username: &str) -> bool {
    let client = pool.get().await.expect("pool.get");
    query_invite_find_unclaimed_match_for_update(&client, None, username)
        .await
        .expect("match")
        .is_some()
}

/// The account that claimed the spine invite `invite_id`, if any.
async fn claimed_by(pool: &Pool, invite_id: Uuid) -> Option<Uuid> {
    query_scalar(
        pool,
        "SELECT claimed_by FROM invite WHERE id = $1",
        &[&invite_id],
    )
    .await
}

/// The link `invite_id`'s redemption counts, as the managers' list reports
/// them: (redeemed, accepted).
async fn redemption_counts(pool: &Pool, cord_id: Uuid, invite_id: Uuid) -> (i64, i64) {
    let client = pool.get().await.expect("pool.get");
    let listed = query_cord_invite_find(&client, cord_id)
        .await
        .expect("find")
        .into_iter()
        .find(|l| l.invite.id == invite_id)
        .expect("listed");
    (listed.redemption_count, listed.redemption_accepted_count)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn newcomer_links_admit_new_people() {
    let pool = DB.open().await;
    let admin = seed_admin(&pool, "admin").await;
    let cord = create_cord(&pool, "the porch", admin).await;

    let (token, link_id, redeemed) =
        scenario_a_redemption_reserves_a_username(&pool, &cord, admin).await;
    let ordinary = scenario_an_ordinary_link_is_for_existing_accounts(&pool, &cord, admin).await;
    let existing =
        scenario_accept_after_redemption_spends_nothing(&pool, &token, link_id, &redeemed).await;
    scenario_existing_accounts_and_early_newcomers(&pool, &cord, admin, existing, &ordinary).await;
    scenario_accept_within_the_grace(&pool, &cord, admin).await;
    scenario_revoke_releases_waiting_reservations(&pool, &cord, admin).await;
    scenario_a_deleted_signup_invite_leaves_the_record(&pool, &cord, admin).await;
    scenario_a_signup_that_claimed_no_invite(&pool, &cord, admin).await;
    scenario_an_account_that_took_a_waiting_username(&pool, &cord, admin).await;
    scenario_an_older_email_invite_won_the_claim(&pool, &cord, admin).await;
    let (demoted, demoted_link) = scenario_a_demoted_minter_ends_the_link(&pool, &cord).await;
    scenario_a_scoped_admin_grant_is_no_authority(&pool, &cord, admin, demoted, &demoted_link)
        .await;
    scenario_a_soft_deleted_minter_ends_the_link(&pool, &cord).await;
    scenario_a_tombstoned_minter_actor_ends_the_link(&pool, &cord).await;
    scenario_a_purged_minter_fails_closed(&pool, &cord).await;
    scenario_dead_links_never_say_whether_a_username_is_free(&pool, &cord, admin).await;
    scenario_redemptions_never_overshoot_max_uses(&pool, &cord, admin).await;
    scenario_a_purge_of_an_accepted_newcomer(&pool, &cord, admin).await;
    scenario_a_held_out_reservation_is_released_and_refunded(&pool, &cord, admin).await;
    scenario_redeeming_again_never_extends_the_hold(&pool, &cord, admin).await;
    scenario_a_refund_never_goes_below_zero(&pool, &cord, admin).await;
    scenario_a_redeem_releases_what_outlived_its_hold(&pool, &cord, admin).await;
    scenario_an_expired_link_keeps_its_reservations_past_the_hold(&pool, &cord, admin).await;
}

/// The races on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn newcomer_links_race_removals_and_purges_in_lock_order() {
    let pool = DB.postgres_only().open().await;
    let admin = seed_admin(&pool, "admin").await;
    let cord = create_cord(&pool, "the porch", admin).await;
    for removal in [
        MinterRemoval::Delete,
        MinterRemoval::Revoke,
        MinterRemoval::Purge,
    ] {
        scenario_a_removal_of_the_minter_mid_redeem(&pool, &cord, removal).await;
    }
    for stall in [AcceptStall::Cord, AcceptStall::Link] {
        for signup in [NewcomerSignup::Claimed, NewcomerSignup::Unclaimed] {
            scenario_a_purge_of_the_minter_mid_accept(&pool, &cord, stall, signup).await;
        }
    }
    scenario_a_purge_a_leave_and_an_accept(&pool, &cord).await;
    scenario_a_purge_of_a_minter_who_renamed_the_cord_mid_accept(&pool).await;
    for at in [
        NewcomerPurge::Locked,
        NewcomerPurge::Cascaded,
        NewcomerPurge::After,
    ] {
        scenario_a_purge_of_the_newcomer_mid_fallback_accept(&pool, &cord, at).await;
    }
    for racer in [LinkUse::Accept, LinkUse::Redeem] {
        for first in [RaceFirst::Remove, RaceFirst::Use] {
            scenario_a_remove_of_the_minter_races_a_use(&pool, &cord, admin, racer, first).await;
        }
    }
}

/// The hold pass and the lock order a revoke and the sweep's passes share,
/// on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn the_hold_and_the_minter_lock_on_real_row_locks() {
    let pool = DB.postgres_only().open().await;
    let admin = seed_admin(&pool, "admin").await;
    let cord = create_cord(&pool, "the porch", admin).await;
    scenario_the_hold_pass_skips_what_another_transaction_holds(&pool, &cord).await;
    scenario_a_signup_claiming_at_the_hold_keeps_its_reservation(&pool, &cord, admin).await;
    scenario_a_redeem_waits_out_a_signup_claiming_at_the_hold(&pool, &cord, admin).await;
    scenario_a_revoke_waits_out_a_purge_of_the_minter(&pool, &cord).await;
    scenario_a_revoke_between_two_admins_across_the_last_admin_guard(&pool, &cord).await;
    scenario_the_expiry_pass_skips_a_minter_being_purged(&pool, &cord).await;
}

/// The hold pass passes over a link whose row another transaction holds, or
/// whose minter's account a soft-delete or member verb holds
/// (`FOR NO KEY UPDATE`), without waiting, and releases them on the next
/// pass once the holder is gone.
async fn scenario_the_hold_pass_skips_what_another_transaction_holds(pool: &Pool, cord: &CordRow) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let busy_minter = seed_minter(pool, cord.id, "hold_busy_link").await;
    let held_minter = seed_minter(pool, cord.id, "hold_held_account").await;
    let (busy, busy_id) = mint(pool, cord.id, busy_minter, Some(3600), Some(3), true).await;
    let (held, held_id) = mint(pool, cord.id, held_minter, Some(3600), Some(3), true).await;
    redeem(pool, &busy, "hold_busy").await.expect("redeem");
    redeem(pool, &held, "hold_held").await.expect("redeem");
    backdate_redemption(pool, busy_id, "hold_busy", hold + 1).await;
    backdate_redemption(pool, held_id, "hold_held", hold + 1).await;
    let held_account = account_of(pool, held_minter).await;

    let mut holder_client = pool.get().await.expect("pool.get");
    let holder = holder_client.transaction().await.expect("begin");
    holder
        .execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            &[&busy_id],
        )
        .await
        .expect("hold the link");
    holder
        .execute(
            "SELECT 1 FROM account WHERE id = $1 FOR NO KEY UPDATE",
            &[&held_account],
        )
        .await
        .expect("hold the minter's account");
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let expired =
        tokio::time::timeout(Duration::from_secs(10), cord_invite_hold_pass(pool, &audit))
            .await
            .expect("the pass skips what is held rather than waiting on it");
    assert!(
        expired
            .iter()
            .all(|e| e.invite_id != busy_id && e.invite_id != held_id),
        "{expired:?}"
    );
    assert!(signup_admits(pool, "hold_busy").await);
    assert!(signup_admits(pool, "hold_held").await);
    holder.rollback().await.expect("release the holds");
    let expired: Vec<Uuid> = cord_invite_hold_pass(pool, &audit)
        .await
        .iter()
        .map(|e| e.invite_id)
        .collect();
    assert!(
        expired.contains(&busy_id) && expired.contains(&held_id),
        "{expired:?}"
    );
    assert_eq!(use_count(pool, busy_id).await, 0);
    assert_eq!(use_count(pool, held_id).await, 0);
}

/// A signup claiming a held-out reservation as the hold pass reaches it: the
/// pass waits on the signup's lock on the spine invite, then finds it
/// claimed, so the newcomer keeps it and its use stays spent.
async fn scenario_a_signup_claiming_at_the_hold_keeps_its_reservation(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let redeemed = redeem(pool, &link, "just_in_time").await.expect("redeem");
    backdate_redemption(pool, link_id, "just_in_time", hold + 1).await;
    let newcomer = seed_actor(pool, "just_in_time_account").await;
    let newcomer_account = account_of(pool, newcomer).await;

    // the stock signup's steps: lock the matching invite, then claim it
    held_tx!(pool, signup, signup_pid);
    let matched = query_invite_find_unclaimed_match_for_update(&signup, None, "just_in_time")
        .await
        .expect("match")
        .expect("the reservation");
    assert_eq!(Some(matched.id), redeemed.redemption.signup_invite_id);

    let passing = tokio::spawn({
        let pool = pool.clone();
        async move {
            let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
            cord_invite_hold_pass(&pool, &audit).await
        }
    });
    until_blocked_by(
        pool,
        signup_pid,
        "the hold pass waits on the signup's invite",
    )
    .await;
    assert!(
        query_invite_claim_unscoped(&signup, &matched.id, &newcomer_account)
            .await
            .expect("claim")
    );
    signup.commit().await.expect("commit the signup");
    let expired = passing.await.expect("the pass");
    assert!(
        expired.iter().all(|e| e.invite_id != link_id),
        "{expired:?}"
    );
    assert_eq!(use_count(pool, link_id).await, 1, "its use stays spent");
    assert_eq!(claimed_by(pool, matched.id).await, Some(newcomer_account));
}

/// A redeem's release of a reservation past its hold, against a signup
/// claiming that reservation: the redeem, holding the link, waits on the
/// signup's lock on the spine invite, then finds it claimed, so the newcomer
/// keeps it, nothing is refunded, and the redeem goes on to reserve its own
/// name.
async fn scenario_a_redeem_waits_out_a_signup_claiming_at_the_hold(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let redeemed = redeem(pool, &link, "claimed_in_time")
        .await
        .expect("redeem");
    backdate_redemption(pool, link_id, "claimed_in_time", hold + 1).await;
    let newcomer = seed_actor(pool, "claimed_in_time_account").await;
    let newcomer_account = account_of(pool, newcomer).await;

    held_tx!(pool, signup, signup_pid);
    let matched = query_invite_find_unclaimed_match_for_update(&signup, None, "claimed_in_time")
        .await
        .expect("match")
        .expect("the reservation");
    assert_eq!(Some(matched.id), redeemed.redemption.signup_invite_id);

    let redeeming = tokio::spawn({
        let pool = pool.clone();
        let link = link.clone();
        async move { redeem(&pool, &link, "after_the_claim").await }
    });
    until_blocked_by(pool, signup_pid, "the redeem waits on the signup's invite").await;
    assert!(
        query_invite_claim_unscoped(&signup, &matched.id, &newcomer_account)
            .await
            .expect("claim")
    );
    signup.commit().await.expect("commit the signup");
    let fresh = redeeming
        .await
        .expect("the redeem task")
        .expect("the redeem");
    assert!(fresh.created);
    assert!(fresh.released_held_out.is_none(), "nothing released");
    assert_eq!(use_count(pool, link_id).await, 2, "no refund");
    assert_eq!(claimed_by(pool, matched.id).await, Some(newcomer_account));
}

/// A manager's revoke racing a purge of the link's minter: the purge holds
/// the minter's account and voids their unclaimed invites, then its cascade
/// writes the link; the revoke share-locks the minter's account before the
/// link, so it waits on the purge there rather than holding the link the
/// purge's cascade needs, and both commit.
async fn scenario_a_revoke_waits_out_a_purge_of_the_minter(pool: &Pool, cord: &CordRow) {
    let minter = seed_minter(pool, cord.id, "revoke_vs_purge").await;
    let minter_account = account_of(pool, minter).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    redeem(pool, &link, "revoke_vs_purge_name")
        .await
        .expect("redeem");

    let revoked = purge_first(
        pool,
        minter_account,
        "the revoke waits on the minter's account",
        {
            let pool = pool.clone();
            let cord_id = cord.id;
            async move { in_tx!(pool, |tx| query_cord_invite_revoke(&tx, cord_id, link_id)) }
        },
    )
    .await;
    let revoked = revoked
        .expect("the revoke commits, no deadlock")
        .expect("the link");
    assert!(revoked.revoked);
    assert!(
        revoked.released_signup_invite_ids.is_empty(),
        "the purge voided the reservation first"
    );
    assert_eq!(status_of(pool, &link).await, CordInviteStatus::Revoked);
}

/// A revoke by one instance admin of another's link, across the spine's
/// last-admin guard: the revoke holds the minter's account and locks its
/// caller's grants at its commit. The guard waits on the minter's account past
/// the caller's, holding neither's grants, so both finish.
async fn scenario_a_revoke_between_two_admins_across_the_last_admin_guard(
    pool: &Pool,
    cord: &CordRow,
) {
    let mut admins = Vec::new();
    for username in ["revoke_vs_guard_a", "revoke_vs_guard_b"] {
        let actor = seed_minter(pool, cord.id, username).await;
        admins.push((account_of(pool, actor).await, actor));
    }
    // the guard reaches the caller's account first
    admins.sort_unstable();
    let [(_, revoker), (_, minter)] = admins[..] else {
        panic!("two admins");
    };
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;

    // holding the link stops the revoke past its account locks and before its
    // commit
    held_tx!(pool, holder, holder_pid);
    holder
        .execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR UPDATE",
            &[&link_id],
        )
        .await
        .expect("hold the link");
    let revoking = CordDispatcher::new(pool.clone()).spawn_call(
        revoker,
        "cord_invite_revoke",
        json!({ "cord_id": cord.id, "invite_id": link_id }),
    );
    until_blocked_by(pool, holder_pid, "the revoke waits on the link").await;
    let guarding = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| {
                query_count_active_accounts_with_global_role_locked(&tx, ROLE_ADMIN, None)
            })
        }
    });
    until_lock_waiters(pool, 2, "the guard waits on the revoke").await;
    holder.rollback().await.expect("release the link");

    assert_rpc_ok(revoking.await.expect("the revoke task"));
    guarding
        .await
        .expect("the guard task")
        .expect("the guard, no deadlock");
    assert_eq!(status_of(pool, &link).await, CordInviteStatus::Revoked);
}

/// The expiry pass passes over a link expired past the grace whose minter's
/// account a purge holds, rather than waiting on it.
async fn scenario_the_expiry_pass_skips_a_minter_being_purged(pool: &Pool, cord: &CordRow) {
    let grace = i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS);
    let minter = seed_minter(pool, cord.id, "expiry_vs_purge").await;
    let minter_account = account_of(pool, minter).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    redeem(pool, &link, "expiry_vs_purge_name")
        .await
        .expect("redeem");
    backdate(pool, link_id, grace + 1).await;

    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    remover
        .lock(&purge, minter_account)
        .await
        .expect("the purge's locks");
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let released = tokio::time::timeout(
        Duration::from_secs(10),
        cord_invite_sweep_pass(pool, &audit),
    )
    .await
    .expect("the pass skips a minter being purged");
    assert!(
        released.iter().all(|r| r.invite_id != link_id),
        "{released:?}"
    );
    purge.rollback().await.expect("release the purge");
    let released = cord_invite_sweep_pass(pool, &audit).await;
    assert!(
        released.iter().any(|r| r.invite_id == link_id),
        "{released:?}"
    );
}

/// The invite sweep, which skips a link another transaction holds, alone and
/// as the server's upkeep runs it beside the spine's auth cleanup.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "pglet: row-granular SKIP LOCKED (pglet skips every row while another transaction holds its one writer lock)"]
async fn the_expiry_sweep_releases_dead_reservations() {
    let pool = DB.postgres_only().open().await;
    let admin = seed_admin(&pool, "admin").await;
    let cord = create_cord(&pool, "the porch", admin).await;
    // links past the grace with nothing waiting, which the sweep releases
    // nothing from, and an ended link (the demoted minter's), which the
    // expiry pass leaves to the end pass
    scenario_accept_within_the_grace(&pool, &cord, admin).await;
    scenario_dead_links_never_say_whether_a_username_is_free(&pool, &cord, admin).await;
    scenario_a_demoted_minter_ends_the_link(&pool, &cord).await;
    scenario_the_expiry_sweep(&pool, &cord, admin).await;
    scenario_the_upkeep_tasks(&pool, &cord, admin).await;
}

/// A redemption creates the spine invite and the row and spends one use;
/// the same username again is idempotent; taken or reserved usernames are
/// refused. Returns the link (two uses) and the redemption.
async fn scenario_a_redemption_reserves_a_username(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) -> (String, Uuid, CordInviteRedeemed) {
    let (token, link_id) = mint(pool, cord.id, admin, Some(3600), Some(2), true).await;
    let redeemed = redeem(pool, &token, "newcomer").await.expect("redeem");
    assert!(redeemed.created);
    assert_eq!(redeemed.cord.id, cord.id);
    assert_eq!(redeemed.invite_id, link_id);
    assert_eq!(redeemed.redemption.cord_invite_id, link_id);
    assert_eq!(redeemed.redemption.username, "newcomer");
    assert_eq!(redeemed.redemption.accepted_at, None);
    let signup_invite_id = redeemed.redemption.signup_invite_id.expect("signup invite");
    {
        let client = pool.get().await.expect("pool.get");
        let row = client
            .query_one(
                "SELECT username, email, created_by, claimed_at IS NULL FROM invite WHERE id = $1",
                &[&signup_invite_id],
            )
            .await
            .expect("the spine invite");
        assert_eq!(row.get::<_, Option<String>>(0).as_deref(), Some("newcomer"));
        assert_eq!(row.get::<_, Option<String>>(1), None, "a username invite");
        assert_eq!(
            row.get::<_, Option<Uuid>>(2),
            Some(admin),
            "created in the minter's name"
        );
        assert!(row.get::<_, bool>(3), "unclaimed");
    }
    assert_eq!(use_count(pool, link_id).await, 1);

    // -- the same username again is idempotent --------------------------------
    let again = redeem(pool, &token, "newcomer")
        .await
        .expect("redeem again");
    assert!(!again.created);
    assert_eq!(again.redemption, redeemed.redemption);
    assert_eq!(use_count(pool, link_id).await, 1, "no new use");
    assert_eq!(
        query_scalar::<i64>(pool, "SELECT COUNT(*) FROM invite", &[]).await,
        1,
        "no new invite"
    );

    // -- taken or reserved usernames ------------------------------------------
    seed_actor(pool, "taken").await;
    {
        let client = pool.get().await.expect("pool.get");
        query_create_invite(
            &client,
            CreateInviteInput {
                email: None,
                username: Some("reserved"),
                created_by: admin,
            },
        )
        .await
        .expect("an instance admin's own invite");
        query_create_invite(
            &client,
            CreateInviteInput {
                email: Some("both@example.com"),
                username: Some("paired"),
                created_by: admin,
            },
        )
        .await
        .expect("an invite naming an email and a username");
        client
            .execute(
                "UPDATE account SET deleted_at = NOW() WHERE username = 'taken'",
                &[],
            )
            .await
            .expect("soft-delete");
    }
    for username in ["taken", "reserved", "paired"] {
        assert!(
            matches!(
                redeem(pool, &token, username).await,
                Err(CordInviteError::UsernameUnavailable)
            ),
            "{username}"
        );
    }
    assert_eq!(
        use_count(pool, link_id).await,
        1,
        "a refusal spends nothing"
    );
    (token, link_id, redeemed)
}

/// Returns an ordinary link, for the scenario after the next.
async fn scenario_an_ordinary_link_is_for_existing_accounts(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) -> String {
    let (ordinary, _) = mint(pool, cord.id, admin, Some(3600), Some(5), false).await;
    assert!(matches!(
        redeem(pool, &ordinary, "someone").await,
        Err(CordInviteError::NotForNewcomers)
    ));
    assert!(matches!(
        redeem(pool, "not a real token", "someone").await,
        Err(CordInviteError::NotFound)
    ));
    ordinary
}

/// Accept after redemption spends nothing, even when exhausted. Returns an
/// existing account the exhausted link refused.
async fn scenario_accept_after_redemption_spends_nothing(
    pool: &Pool,
    token: &str,
    link_id: Uuid,
    redeemed: &CordInviteRedeemed,
) -> Uuid {
    redeem(pool, token, "second").await.expect("the last use");
    assert_eq!(status_of(pool, token).await, CordInviteStatus::Exhausted);
    assert!(matches!(
        redeem(pool, token, "third").await,
        Err(CordInviteError::Exhausted)
    ));
    // still idempotent once exhausted: the reservation stands
    assert!(
        !redeem(pool, token, "second")
            .await
            .expect("idempotent")
            .created
    );
    let newcomer = sign_up(pool, "newcomer").await;
    let joined = accept(pool, token, newcomer).await.expect("accept");
    assert_eq!(joined.role, CordRole::Member);
    assert!(joined.role_grant_id.is_some());
    assert_eq!(joined.redemption_id, Some(redeemed.redemption.id));
    assert_eq!(
        joined.claimed_signup_invite_id, None,
        "the signup claimed the invite, not the accept"
    );
    assert_eq!(use_count(pool, link_id).await, 2, "accept spent nothing");
    {
        let redemptions = redemption_list(pool, link_id).await;
        assert_eq!(redemptions.len(), 2);
        assert_eq!(redemptions[0].accepted_by, Some(newcomer));
        assert!(redemptions[0].accepted_at.is_some());
        assert_eq!(redemptions[1].accepted_by, None);
        assert_eq!(
            redemption_counts(pool, redeemed.cord.id, link_id).await,
            (2, 1)
        );
        // the acceptor and the time are filled together, or neither
        let client = pool.get().await.expect("pool.get");
        for set in ["accepted_by = NULL", "accepted_at = NULL"] {
            let refused = client
                .execute(
                    &format!("UPDATE cord_invite_redemption SET {set} WHERE id = $1"),
                    &[&redemptions[0].id],
                )
                .await
                .expect_err(set);
            assert_eq!(refused.code(), Some(&SqlState::CHECK_VIOLATION), "{set}");
        }
    }
    // accepting again changes nothing
    let again = accept(pool, token, newcomer).await.expect("accept again");
    assert_eq!((again.role_grant_id, again.redemption_id), (None, None));
    // someone who didn't redeem it can't use the exhausted link
    let existing = seed_actor(pool, "existing").await;
    assert!(matches!(
        accept(pool, token, existing).await,
        Err(CordInviteError::Exhausted)
    ));
    // a redeemed username that signs up after exhaustion still joins
    let second = sign_up(pool, "second").await;
    let joined = accept(pool, token, second).await.expect("accept");
    assert!(joined.redemption_id.is_some());
    assert_eq!(use_count(pool, link_id).await, 2);
    existing
}

/// An existing account accepts a newcomer link normally, and a newcomer who
/// got in another way completes their redemption.
async fn scenario_existing_accounts_and_early_newcomers(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
    existing: Uuid,
    ordinary: &str,
) {
    let (open_link, open_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let joined = accept(pool, &open_link, existing).await.expect("accept");
    assert_eq!(joined.redemption_id, None);
    assert_eq!(
        use_count(pool, open_id).await,
        1,
        "an ordinary accept spends a use"
    );

    // -- a newcomer who got in another way completes their redemption --------
    redeem(pool, &open_link, "early").await.expect("redeem");
    let early = sign_up(pool, "early").await;
    accept(pool, ordinary, early)
        .await
        .expect("in through the ordinary link");
    let already = accept(pool, &open_link, early).await.expect("accept");
    assert_eq!(already.role_grant_id, None, "already a member");
    assert!(
        already.redemption_id.is_some(),
        "the redemption is completed"
    );
    assert_eq!(
        use_count(pool, open_id).await,
        2,
        "only the redemption's use"
    );
}

/// Expiry after redemption: accept within the grace.
async fn scenario_accept_within_the_grace(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let (expiring, expiring_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    redeem(pool, &expiring, "late").await.expect("redeem");
    redeem(pool, &expiring, "tardy").await.expect("redeem");
    backdate(pool, expiring_id, 1).await;
    assert!(matches!(
        redeem(pool, &expiring, "later").await,
        Err(CordInviteError::Expired)
    ));
    // within the grace, a waiting username is answered as accept would take it
    let late_again = redeem(pool, &expiring, "late")
        .await
        .expect("a waiting username within the grace");
    assert!(!late_again.created);
    assert_eq!(use_count(pool, expiring_id).await, 2, "no new use");
    let late = sign_up(pool, "late").await;
    let joined = accept(pool, &expiring, late).await.expect("accept");
    assert!(joined.redemption_id.is_some());
    assert_eq!(use_count(pool, expiring_id).await, 2);
    let grace = i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS);
    // past the grace, a dead link answers a waiting username as any other
    backdate(pool, expiring_id, grace + 1).await;
    assert!(matches!(
        redeem(pool, &expiring, "tardy").await,
        Err(CordInviteError::Expired)
    ));
    backdate(pool, expiring_id, grace - 60).await;
    assert!(
        !redeem(pool, &expiring, "tardy")
            .await
            .expect("still within the grace")
            .created
    );
    let tardy = sign_up(pool, "tardy").await;
    backdate(pool, expiring_id, grace + 1).await;
    assert!(matches!(
        accept(pool, &expiring, tardy).await,
        Err(CordInviteError::Expired)
    ));
    backdate(pool, expiring_id, grace - 60).await;
    assert!(
        accept(pool, &expiring, tardy)
            .await
            .expect("within the grace")
            .redemption_id
            .is_some()
    );
}

/// Revoke deletes waiting reservations and refuses the accept.
async fn scenario_revoke_releases_waiting_reservations(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let (revokable, revokable_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let cancelled = redeem(pool, &revokable, "cancelled").await.expect("redeem");
    let cancelled_invite = cancelled.redemption.signup_invite_id.expect("invite");
    redeem(pool, &revokable, "midway").await.expect("redeem");
    let midway = sign_up(pool, "midway").await;
    assert!(signup_admits(pool, "cancelled").await);
    {
        let client = pool.get().await.expect("pool.get");
        let revoked = query_cord_invite_revoke(&client, cord.id, revokable_id)
            .await
            .expect("revoke")
            .expect("exists");
        assert!(revoked.revoked);
        assert_eq!(
            revoked.released_signup_invite_ids,
            vec![cancelled_invite],
            "only the unclaimed reservation"
        );
        let again = query_cord_invite_revoke(&client, cord.id, revokable_id)
            .await
            .expect("revoke again")
            .expect("exists");
        assert!(!again.revoked);
        assert!(again.released_signup_invite_ids.is_empty());
    }
    assert!(
        !signup_admits(pool, "cancelled").await,
        "the stock signup refuses the released username"
    );
    let redemptions = redemption_list(pool, revokable_id).await;
    assert_eq!(
        redemptions
            .iter()
            .map(|r| (r.username.as_str(), r.signup_invite_id.is_some()))
            .collect::<Vec<_>>(),
        [("cancelled", false), ("midway", true)],
        "the redemptions stay as the record"
    );
    assert_eq!(use_count(pool, revokable_id).await, 2);
    assert!(matches!(
        redeem(pool, &revokable, "cancelled").await,
        Err(CordInviteError::Revoked)
    ));
    // the newcomer who signed up before the revoke has an account, not the cord
    assert!(matches!(
        accept(pool, &revokable, midway).await,
        Err(CordInviteError::Revoked)
    ));
    // someone who takes the released username afterward gets nothing from it
    let taker = seed_actor(pool, "cancelled").await;
    assert!(matches!(
        accept(pool, &revokable, taker).await,
        Err(CordInviteError::Revoked)
    ));
}

/// An instance admin deleting the signup invite leaves the record.
async fn scenario_a_deleted_signup_invite_leaves_the_record(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let (deletable, deletable_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let first = redeem(pool, &deletable, "dropped").await.expect("redeem");
    execute_sql(
        pool,
        "DELETE FROM invite WHERE id = $1",
        &[&first.redemption.signup_invite_id.expect("invite")],
    )
    .await;
    let redemptions = redemption_list(pool, deletable_id).await;
    assert_eq!(redemptions.len(), 1, "the redemption stays");
    assert_eq!(redemptions[0].signup_invite_id, None);
    assert_eq!(
        use_count(pool, deletable_id).await,
        1,
        "its use stays spent"
    );
    let fresh = redeem(pool, &deletable, "dropped")
        .await
        .expect("a fresh redemption");
    assert!(fresh.created);
    assert_ne!(fresh.redemption.id, first.redemption.id);
    assert_eq!(use_count(pool, deletable_id).await, 2);
}

/// A signup that claimed no invite (open signup) still completes the
/// redemption, claiming its invite.
async fn scenario_a_signup_that_claimed_no_invite(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let (single, single_id) = mint(pool, cord.id, admin, Some(3600), Some(1), true).await;
    let opener_redeemed = redeem(pool, &single, "opener").await.expect("redeem");
    let opener_invite = opener_redeemed.redemption.signup_invite_id.expect("invite");
    // open signup creates the account and claims nothing
    let opener = seed_actor(pool, "opener").await;
    // someone else's account doesn't reach the reservation
    let bystander = seed_actor(pool, "bystander").await;
    assert!(matches!(
        accept(pool, &single, bystander).await,
        Err(CordInviteError::Exhausted)
    ));
    let joined = accept(pool, &single, opener).await.expect("accept");
    assert!(joined.role_grant_id.is_some());
    assert_eq!(joined.redemption_id, Some(opener_redeemed.redemption.id));
    assert_eq!(joined.claimed_signup_invite_id, Some(opener_invite));
    assert_eq!(use_count(pool, single_id).await, 1, "no second use");
    assert_eq!(
        claimed_by(pool, opener_invite).await,
        Some(account_of(pool, opener).await),
        "the accept claimed the reservation"
    );
    assert_eq!(
        redemption_list(pool, single_id).await[0].accepted_by,
        Some(opener)
    );
}

/// An account that took a waiting username ends its waiting.
async fn scenario_an_account_that_took_a_waiting_username(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    // open signup gives someone the name without claiming its invite, so the
    // reservation could never be signed up; a re-redeem of the name falls
    // through to the new-username path instead of answering `created: false`
    let (drifting, drifting_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    let drifter_redeemed = redeem(pool, &drifting, "drifter").await.expect("redeem");
    let drifter_invite = drifter_redeemed
        .redemption
        .signup_invite_id
        .expect("invite");
    // the spine stores usernames lowercase, and the redeem query compares
    // the input case-insensitively
    let drifter = seed_actor(pool, "drifter").await;
    assert!(matches!(
        redeem(pool, &drifting, "Drifter").await,
        Err(CordInviteError::UsernameUnavailable)
    ));
    assert_eq!(
        use_count(pool, drifting_id).await,
        1,
        "a refusal spends nothing"
    );
    // accept still completes the reservation through the fallback by username
    let joined = accept(pool, &drifting, drifter).await.expect("accept");
    assert_eq!(joined.redemption_id, Some(drifter_redeemed.redemption.id));
    assert_eq!(joined.claimed_signup_invite_id, Some(drifter_invite));
    assert_eq!(use_count(pool, drifting_id).await, 1, "no second use");
}

/// An older email-only invite won the signup's claim.
async fn scenario_an_older_email_invite_won_the_claim(pool: &Pool, cord: &CordRow, admin: Uuid) {
    {
        let client = pool.get().await.expect("pool.get");
        query_create_invite(
            &client,
            CreateInviteInput {
                email: Some("mail@example.com"),
                username: None,
                created_by: admin,
            },
        )
        .await
        .expect("an older email invite");
    }
    let (mailed, mailed_id) = mint(pool, cord.id, admin, Some(3600), Some(1), true).await;
    let mailer_redeemed = redeem(pool, &mailed, "mailer").await.expect("redeem");
    let mailer = seed_actor(pool, "mailer").await;
    {
        // the stock signup, given that email, claims the oldest match
        let client = pool.get().await.expect("pool.get");
        let matched = query_invite_find_unclaimed_match_for_update(
            &client,
            Some("mail@example.com"),
            "mailer",
        )
        .await
        .expect("match")
        .expect("an invite matches");
        assert_ne!(
            Some(matched.id),
            mailer_redeemed.redemption.signup_invite_id,
            "the email invite wins"
        );
        assert!(
            query_invite_claim_unscoped(&client, &matched.id, &account_of(pool, mailer).await)
                .await
                .expect("claim")
        );
    }
    let joined = accept(pool, &mailed, mailer).await.expect("accept");
    assert_eq!(joined.redemption_id, Some(mailer_redeemed.redemption.id));
    assert_eq!(
        joined.claimed_signup_invite_id,
        mailer_redeemed.redemption.signup_invite_id
    );
    assert_eq!(use_count(pool, mailed_id).await, 1, "no second use");
    assert_eq!(
        redemption_counts(pool, cord.id, mailed_id).await,
        (1, 1),
        "the reserved use went to its newcomer"
    );
}

/// A demoted minter ends the link. Returns the minter and the link.
async fn scenario_a_demoted_minter_ends_the_link(pool: &Pool, cord: &CordRow) -> (Uuid, String) {
    let demoted = seed_minter(pool, cord.id, "demoted").await;
    let (demoted_link, _) = mint(pool, cord.id, demoted, Some(3600), Some(3), true).await;
    redeem(pool, &demoted_link, "before").await.expect("redeem");
    redeem(pool, &demoted_link, "pending")
        .await
        .expect("redeem");
    let pending = sign_up(pool, "pending").await;
    execute_sql(
        pool,
        "UPDATE role_grant SET revoked_at = NOW() WHERE actor_id = $1 AND role = $2",
        &[&demoted, &ROLE_ADMIN],
    )
    .await;
    assert!(matches!(
        redeem(pool, &demoted_link, "after").await,
        Err(CordInviteError::Revoked)
    ));
    // the link ended with its minter's authority: a waiting username is
    // refused as any other, and its newcomer's accept as revoked
    assert!(matches!(
        redeem(pool, &demoted_link, "before").await,
        Err(CordInviteError::Revoked)
    ));
    assert!(matches!(
        accept(pool, &demoted_link, pending).await,
        Err(CordInviteError::Revoked)
    ));
    (demoted, demoted_link)
}

async fn scenario_a_scoped_admin_grant_is_no_authority(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
    demoted: Uuid,
    demoted_link: &str,
) {
    {
        // a scoped admin, written directly
        grant_scoped_role(pool, demoted, ROLE_ADMIN, CORD_SCOPE_KIND, cord.id).await;
        let client = pool.get().await.expect("pool.get");
        for (actor, holds) in [(demoted, false), (admin, true)] {
            assert_eq!(
                query_actor_holds_global_admin(&client, actor)
                    .await
                    .expect("read"),
                holds
            );
            assert_eq!(
                query_actor_holds_global_admin_unlocked(&client, actor)
                    .await
                    .expect("read"),
                holds
            );
        }
    }
    assert!(matches!(
        redeem(pool, demoted_link, "after").await,
        Err(CordInviteError::Revoked)
    ));
}

async fn scenario_a_soft_deleted_minter_ends_the_link(pool: &Pool, cord: &CordRow) {
    let departed = seed_minter(pool, cord.id, "departed").await;
    let (departed_link, _) = mint(pool, cord.id, departed, Some(3600), Some(3), true).await;
    execute_sql(
        pool,
        "UPDATE account SET deleted_at = NOW()
                 WHERE id = (SELECT account_id FROM actor WHERE id = $1)",
        &[&departed],
    )
    .await;
    assert!(matches!(
        redeem(pool, &departed_link, "someone").await,
        Err(CordInviteError::Revoked)
    ));
}

/// A tombstoned minter actor ends the link though its account stays live.
async fn scenario_a_tombstoned_minter_actor_ends_the_link(pool: &Pool, cord: &CordRow) {
    let retired = seed_minter(pool, cord.id, "retired").await;
    let (retired_link, _) = mint(pool, cord.id, retired, Some(3600), Some(3), true).await;
    {
        execute_sql(
            pool,
            "UPDATE actor SET deleted_at = NOW() WHERE id = $1",
            &[&retired],
        )
        .await;
        let account_live: bool = query_scalar(
            pool,
            "SELECT deleted_at IS NULL FROM account
                 WHERE id = (SELECT account_id FROM actor WHERE id = $1)",
            &[&retired],
        )
        .await;
        assert!(account_live, "only the actor is tombstoned");
    }
    assert!(matches!(
        redeem(pool, &retired_link, "someone").await,
        Err(CordInviteError::Revoked)
    ));
}

/// A purged minter fails closed: the link's `created_by` names nobody.
async fn scenario_a_purged_minter_fails_closed(pool: &Pool, cord: &CordRow) {
    let purged = seed_minter(pool, cord.id, "purged").await;
    let (purged_link, purged_id) = mint(pool, cord.id, purged, Some(3600), Some(3), true).await;
    redeem(pool, &purged_link, "kept").await.expect("redeem");
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, purged).await)
        .await
        .expect("purge the minter");
    {
        let created_by: Option<Uuid> = query_scalar(
            pool,
            "SELECT created_by FROM cord_invite WHERE id = $1",
            &[&purged_id],
        )
        .await;
        assert_eq!(created_by, Some(purged));
    }
    assert!(matches!(
        redeem(pool, &purged_link, "someone").await,
        Err(CordInviteError::Revoked)
    ));
    // a waiting username ends with its minter
    assert!(matches!(
        redeem(pool, &purged_link, "kept").await,
        Err(CordInviteError::Revoked)
    ));
    assert_eq!(use_count(pool, purged_id).await, 1);
}

/// How the minter loses its authority in
/// [`scenario_a_removal_of_the_minter_mid_redeem`].
#[derive(Debug, Clone, Copy)]
enum MinterRemoval {
    /// The spine's `account_delete`: the last-admin guard (every admin's
    /// account row), the account's row, then the tombstones and the invite
    /// cascade.
    Delete,
    /// The spine's `role_grant_revoke` of the minter's global `admin`: the
    /// last-admin guard, then the revoke, which takes the revokee's account
    /// row (held by the guard already).
    Revoke,
    /// The spine's `account_purge`: the purge lock, the last-admin guard, the
    /// account's `FOR UPDATE`, the invite void, then the delete, which
    /// leaves the link's row as it was.
    Purge,
}

/// A redemption racing a removal of its minter, on real row locks: the
/// redemption waits on the minter's account row the removal holds, then is
/// refused as a revoked link, and the two never deadlock.
///
/// A revoke and a purge take the minter's account row first and write its
/// `admin` grant after it, so the redemption takes the minter's account row
/// before it reads the grant under its share lock: the other order would hold
/// the grant while waiting on the account the removal holds while it waits on
/// the grant. The replay stalls the removal at its first write past the
/// account (a holder of the minter's grant for a revoke, of its actor for a
/// delete or a purge), starts the redemption, then releases the stall.
async fn scenario_a_removal_of_the_minter_mid_redeem(
    pool: &Pool,
    cord: &CordRow,
    removal: MinterRemoval,
) {
    let username = match removal {
        MinterRemoval::Delete => "deleted_mid_redeem",
        MinterRemoval::Revoke => "revoked_mid_redeem",
        MinterRemoval::Purge => "purged_mid_redeem",
    };
    let minter = seed_minter(pool, cord.id, username).await;
    let minter_account = account_of(pool, minter).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    let grant_id: Uuid = query_scalar(
        pool,
        "SELECT id FROM role_grant
                 WHERE actor_id = $1 AND role = $2 AND scope_id IS NULL",
        &[&minter, &ROLE_ADMIN],
    )
    .await;

    let remover = Remover::seed(pool).await;
    held_tx!(pool, stall, stall_pid);
    let (stall_sql, stalled_id) = match removal {
        // shared, so the stall never holds the redemption's own read of the grant
        MinterRemoval::Revoke => ("SELECT 1 FROM role_grant WHERE id = $1 FOR SHARE", grant_id),
        MinterRemoval::Delete | MinterRemoval::Purge => (
            "SELECT 1 FROM actor WHERE id = $1 FOR NO KEY UPDATE",
            minter,
        ),
    };
    stall
        .execute(stall_sql, &[&stalled_id])
        .await
        .expect("hold what the removal writes past the account");

    let removing = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut client = pool.get().await.expect("pool.get");
            let tx = client.transaction().await.expect("begin");
            match removal {
                MinterRemoval::Delete => remover.delete(&tx, minter_account).await,
                MinterRemoval::Revoke => remover.revoke(&tx, grant_id, minter).await,
                MinterRemoval::Purge => {
                    remover
                        .lock(&tx, minter_account)
                        .await
                        .expect("the purge's locks");
                    remover.cascade(&tx, minter_account).await
                }
            }
            .unwrap_or_else(|e| panic!("{removal:?}: the removal: {e}"));
            tx.commit().await.expect("commit the removal");
        }
    });
    until_blocked_by(
        pool,
        stall_pid,
        &format!("{removal:?}: the removal stalls past the minter's account"),
    )
    .await;

    let redeeming = tokio::spawn({
        let pool = pool.clone();
        async move { redeem(&pool, &link, "newcomer_mid_removal").await }
    });
    // the removal is one waiter; the redemption, on the removal, the second
    let waited = until_lock_waiters_or(
        pool,
        2,
        || redeeming.is_finished(),
        &format!("{removal:?}: the redemption waits"),
    )
    .await;
    assert!(
        waited,
        "{removal:?}: the redemption waits on the minter's account row, \
         but finished first: {:?}",
        redeeming.await
    );

    stall.commit().await.expect("release the stall");
    removing.await.expect("the removal, no deadlock");
    let redeemed = redeeming.await.expect("the redemption task");
    assert!(
        matches!(redeemed, Err(CordInviteError::Revoked)),
        "{removal:?}: the redemption that waited is refused as revoked: {redeemed:?}"
    );
    assert_eq!(
        use_count(pool, link_id).await,
        0,
        "{removal:?}: no use spent"
    );
    assert_eq!(
        query_scalar::<i64>(
            pool,
            "SELECT COUNT(*) FROM invite WHERE username = 'newcomer_mid_removal'",
            &[]
        )
        .await,
        0,
        "{removal:?}: no reservation"
    );
}

/// Where [`scenario_a_purge_of_the_minter_mid_accept`] holds the accept.
#[derive(Debug, Clone, Copy)]
enum AcceptStall {
    /// A holder of the cord's row.
    Cord,
    /// A holder of the link's row.
    Link,
}

/// How the newcomer in [`scenario_a_purge_of_the_minter_mid_accept`] signed
/// up.
#[derive(Debug, Clone, Copy)]
enum NewcomerSignup {
    /// Their signup claimed the redemption's spine invite.
    Claimed,
    /// Their signup claimed none (open signup), so accept finds the
    /// redemption by username and locks it with its unclaimed invite, the
    /// invite the purge deletes among the minter's unclaimed ones.
    Unclaimed,
}

/// An accept racing a purge of the link's minter, on real row locks: the
/// purge deletes the minter's unclaimed invites (one may be the redemption's,
/// which a fallback accept locks with its redemption) and the minter's actor
/// (the accept's grant names it as its `granted_by` and the link as its
/// `created_by`, which keep the purged id and so aren't written). Accept
/// key-shares the minter's account row before the link's lock, and the
/// purge takes that row `FOR UPDATE` before any of those writes, so one waits
/// for the other and neither deadlocks: both commit. Held at the cord, the
/// accept takes the minter's account after the purge commits and finds the
/// link dead with its minter, refused as revoked; held at the link, it holds
/// the account already, joins, and the purge then waits it out.
///
/// The replay holds the accept at `stall`, runs the purge until it waits or
/// finishes, then releases the stall.
async fn scenario_a_purge_of_the_minter_mid_accept(
    pool: &Pool,
    cord: &CordRow,
    stall: AcceptStall,
    signup: NewcomerSignup,
) {
    let label = format!("{stall:?} {signup:?}");
    let suffix = format!("{stall:?}_{signup:?}").to_lowercase();
    let minter = seed_minter(pool, cord.id, &format!("purged_{suffix}")).await;
    let minter_account = account_of(pool, minter).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    let username = format!("joining_{suffix}");
    redeem(pool, &link, &username).await.expect("redeem");
    let newcomer = match signup {
        NewcomerSignup::Claimed => sign_up(pool, &username).await,
        NewcomerSignup::Unclaimed => seed_actor(pool, &username).await,
    };

    held_tx!(pool, stall_tx, stall_pid);
    let (sql, id) = match stall {
        AcceptStall::Cord => (
            "SELECT 1 FROM cell WHERE id = $1 FOR NO KEY UPDATE",
            cord.id,
        ),
        AcceptStall::Link => (
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            link_id,
        ),
    };
    stall_tx.execute(sql, &[&id]).await.expect("the stall");

    let accepting = tokio::spawn({
        let pool = pool.clone();
        let link = link.clone();
        async move { accept(&pool, &link, newcomer).await }
    });
    until_blocked_by(
        pool,
        stall_pid,
        &format!("{label}: the accept waits at the stall"),
    )
    .await;

    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, minter_account).await }
    });
    // the accept is one waiter; a purge that waits is the second
    until_lock_waiters_or(
        pool,
        2,
        || purging.is_finished(),
        &format!("{label}: the purge waits or commits"),
    )
    .await;

    stall_tx.commit().await.expect("release the stall");
    let purged = purging.await.expect("the purge task");
    let accepted = accepting.await.expect("the accept task");
    assert!(purged.is_ok(), "{label}: the purge commits: {purged:?}");
    match stall {
        AcceptStall::Cord => assert!(
            matches!(accepted, Err(CordInviteError::Revoked)),
            "{label}: the accept after the purge finds the link dead: {accepted:?}"
        ),
        AcceptStall::Link => {
            let accepted = accepted.unwrap_or_else(|e| panic!("{label}: the accept joins: {e:?}"));
            assert!(accepted.role_grant_id.is_some(), "{label}: a new grant");
        }
    }
    let created_by: Option<Uuid> = query_scalar(
        pool,
        "SELECT created_by FROM cord_invite WHERE id = $1",
        &[&link_id],
    )
    .await;
    assert_eq!(
        created_by,
        Some(minter),
        "{label}: the link keeps its minter's id"
    );
}

/// Three writers on real row locks, none waiting forever: a purge of a link's
/// minter, which holds every instance admin's account row from its guard;
/// a member leaving the cord who is an instance admin, which holds the
/// cord's row and then waits on its own account row the purge holds; and an accept of the
/// link, which waits on the cord's row. Accept takes the cord's row before
/// its lock on the minter, so it holds nothing the purge waits on: the purge
/// commits, then the leave, then the accept, which finds the link dead with
/// its minter.
async fn scenario_a_purge_a_leave_and_an_accept(pool: &Pool, cord: &CordRow) {
    let minter = seed_minter(pool, cord.id, "purged_three_way").await;
    let minter_account = account_of(pool, minter).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), false).await;
    let leaver = seed_admin(pool, "leaving_three_way").await;
    add_member(pool, cord.id, leaver, CordRole::Member).await;
    let joiner = seed_actor(pool, "joining_three_way").await;

    // the purge's locks, held open
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, minter_account)
        .await
        .expect("the purge's locks");

    let leaving = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_leave(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                leaver
            ))
        }
    });
    until_blocked_by(
        pool,
        purge_pid,
        "the leave holds the cord and waits on its account",
    )
    .await;
    let accepting = tokio::spawn({
        let pool = pool.clone();
        async move { accept(&pool, &link, joiner).await }
    });
    // the leave is one waiter; the accept, on the leave, the second
    until_lock_waiters(pool, 2, "the accept waits").await;

    let purged = match remover.cascade(&purge, minter_account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    let left = leaving.await.expect("the leave task");
    let accepted = accepting.await.expect("the accept task");
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    assert!(left.is_ok(), "the leave commits: {left:?}");
    assert!(
        matches!(accepted, Err(CordInviteError::Revoked)),
        "the accept finds the link dead: {accepted:?}"
    );
    assert_eq!(use_count(pool, link_id).await, 0);
}

/// An accept racing a purge of a link's minter who renamed the link's cord,
/// on real row locks: the purge holds the minter's account `FOR UPDATE`, and
/// the accept holds the cord's row while it waits on that account. The
/// cord's row names no actor, so the purge's cascade never writes it: the
/// purge commits, then the accept finds the link dead with its minter.
async fn scenario_a_purge_of_a_minter_who_renamed_the_cord_mid_accept(pool: &Pool) {
    let minter = seed_admin(pool, "renaming_minter").await;
    let minter_account = account_of(pool, minter).await;
    let cord = create_cord(pool, "the renamed porch", minter).await;
    in_tx!(pool, |tx| query_cord_rename(
        &tx,
        cord.id,
        "the porch, renamed",
    ))
    .expect("rename")
    .expect("the cord exists");
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), false).await;
    let joiner = seed_actor(pool, "joining_renamed").await;

    let accepted = purge_first(
        pool,
        minter_account,
        "the accept holds the cord and waits on the minter's account",
        {
            let pool = pool.clone();
            async move { accept(&pool, &link, joiner).await }
        },
    )
    .await;
    assert!(
        matches!(accepted, Err(CordInviteError::Revoked)),
        "the accept finds the link dead: {accepted:?}"
    );
    assert_eq!(use_count(pool, link_id).await, 0);
}

/// Where a purge of the newcomer stands when their fallback accept starts.
#[derive(Debug, Clone, Copy)]
enum NewcomerPurge {
    /// It holds the newcomer's account and has deleted nothing.
    Locked,
    /// It has deleted the account and the actor, uncommitted.
    Cascaded,
    /// It hasn't started, and comes while the accept is uncommitted.
    After,
}

/// A fallback accept racing a purge of the newcomer accepting, on real row
/// locks: the newcomer's signup claimed no invite, so the accept claims the
/// redemption's for their account. That claim names the account with no
/// foreign key, so it waits on nothing, and the two first meet at the
/// newcomer's actor, which the accept's grant names and the purge deletes.
/// Neither order deadlocks: an accept that reaches the actor first commits
/// and the purge takes its grant, and one that comes after the delete waits
/// the purge out and fails on the removed actor, writing nothing.
async fn scenario_a_purge_of_the_newcomer_mid_fallback_accept(
    pool: &Pool,
    cord: &CordRow,
    at: NewcomerPurge,
) {
    let label = format!("{at:?}").to_lowercase();
    let minter = seed_minter(pool, cord.id, &format!("minting_{label}")).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    let username = format!("newcomer_{label}");
    let signup_invite = redeem(pool, &link, &username)
        .await
        .expect("redeem")
        .redemption
        .signup_invite_id
        .expect("the reservation");
    // open signup: an account with the username, the invite left unclaimed
    let newcomer = seed_actor(pool, &username).await;
    let newcomer_account = account_of(pool, newcomer).await;

    let joins = match at {
        NewcomerPurge::Locked => {
            let remover = Remover::seed(pool).await;
            held_tx!(pool, purge);
            remover
                .lock(&purge, newcomer_account)
                .await
                .expect("the purge's locks");
            tokio::time::timeout(Duration::from_secs(10), accept(pool, &link, newcomer))
                .await
                .expect("the accept waits on nothing the purge holds")
                .expect("the accept commits");
            remover
                .cascade(&purge, newcomer_account)
                .await
                .expect("the purge's cascade");
            purge.commit().await.expect("the purge commits");
            true
        }
        NewcomerPurge::Cascaded => {
            let remover = Remover::seed(pool).await;
            held_tx!(pool, purge);
            remover
                .lock(&purge, newcomer_account)
                .await
                .expect("the purge's locks");
            remover
                .cascade(&purge, newcomer_account)
                .await
                .expect("the purge's cascade");
            let accepting = tokio::spawn({
                let pool = pool.clone();
                async move { accept(&pool, &link, newcomer).await }
            });
            let accepted = commit_once_waited_on(
                pool,
                purge,
                accepting,
                "the accept's grant waits on the deleted actor",
            )
            .await;
            let Err(CordInviteError::Db(CellError::Db(e))) = &accepted else {
                panic!("the accept fails on the removed actor: {accepted:?}");
            };
            assert_eq!(
                e.code(),
                Some(&SqlState::FOREIGN_KEY_VIOLATION),
                "the accept fails on the removed actor, not a deadlock: {e:?}"
            );
            false
        }
        NewcomerPurge::After => {
            held_tx!(pool, accepting);
            query_cord_invite_accept(&accepting, &hash_cord_invite_token(&link), newcomer)
                .await
                .expect("accept");
            purge_second(
                pool,
                accepting,
                newcomer_account,
                "the purge waits on the actor the accept's grant names",
            )
            .await;
            true
        }
    };

    let grants: i64 = query_scalar(
        pool,
        "SELECT COUNT(*) FROM role_grant WHERE actor_id = $1",
        &[&newcomer],
    )
    .await;
    assert_eq!(grants, 0, "{label}: no grant outlives the newcomer");
    assert_eq!(
        claimed_by(pool, signup_invite).await,
        joins.then_some(newcomer_account),
        "{label}: a claim that committed keeps the purged id"
    );
    assert_eq!(
        use_count(pool, link_id).await,
        1,
        "{label}: only the redeem's use"
    );
}

/// A closed or expired link never says whether a username is free.
async fn scenario_dead_links_never_say_whether_a_username_is_free(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let grace = i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS);
    // someone else's waiting reservation, through another link
    let (holding, _) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    redeem(pool, &holding, "holder").await.expect("redeem");
    let closer = seed_minter(pool, cord.id, "closer").await;
    let (closed, _) = mint(pool, cord.id, closer, Some(3600), Some(3), true).await;
    execute_sql(
        pool,
        "UPDATE role_grant SET revoked_at = NOW() WHERE actor_id = $1 AND role = $2",
        &[&closer, &ROLE_ADMIN],
    )
    .await;
    let (in_grace, in_grace_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    backdate(pool, in_grace_id, 1).await;
    let (past_grace, past_grace_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    backdate(pool, past_grace_id, grace + 1).await;
    let (revoked, revoked_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    {
        let client = pool.get().await.expect("pool.get");
        query_cord_invite_revoke(&client, cord.id, revoked_id)
            .await
            .expect("revoke")
            .expect("exists");
    }
    // a live account's name, a soft-deleted one's, a reservation, and a free
    // name all get the link's own refusal, never `UsernameUnavailable`
    for username in ["admin", "taken", "holder", "unheard"] {
        assert!(
            matches!(
                redeem(pool, &closed, username).await,
                Err(CordInviteError::Revoked)
            ),
            "ended: {username}"
        );
        assert!(
            matches!(
                redeem(pool, &in_grace, username).await,
                Err(CordInviteError::Expired)
            ),
            "expired within the grace: {username}"
        );
        assert!(
            matches!(
                redeem(pool, &past_grace, username).await,
                Err(CordInviteError::Expired)
            ),
            "expired past the grace: {username}"
        );
        assert!(
            matches!(
                redeem(pool, &revoked, username).await,
                Err(CordInviteError::Revoked)
            ),
            "revoked: {username}"
        );
    }
}

async fn scenario_redemptions_never_overshoot_max_uses(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let max_uses = 3;
    let (busy, busy_id) = mint(pool, cord.id, admin, Some(3600), Some(max_uses), true).await;
    let handles: Vec<_> = (0..10)
        .map(|i| {
            let pool = pool.clone();
            let token = busy.clone();
            tokio::spawn(
                async move { redeem(&pool, &token, &format!("rush{i}")).await.map(|_| ()) },
            )
        })
        .collect();
    let mut redeemed = 0;
    let mut exhausted = 0;
    for handle in handles {
        match handle.await.expect("join") {
            Ok(()) => redeemed += 1,
            Err(CordInviteError::Exhausted) => exhausted += 1,
            Err(e) => panic!("unexpected: {e:?}"),
        }
    }
    assert_eq!((redeemed, exhausted), (3, 7));
    assert_eq!(use_count(pool, busy_id).await, 3);
    assert_eq!(
        query_scalar::<i64>(
            pool,
            "SELECT COUNT(*) FROM invite WHERE username LIKE 'rush%'",
            &[]
        )
        .await,
        3,
        "one spine invite per redemption"
    );

    // the same username at once: one reservation, one use
    let (same, same_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let pool = pool.clone();
            let token = same.clone();
            tokio::spawn(async move { redeem(&pool, &token, "twin").await })
        })
        .collect();
    let mut created = 0;
    for handle in handles {
        if handle.await.expect("join").expect("redeem").created {
            created += 1;
        }
    }
    assert_eq!(created, 1);
    assert_eq!(use_count(pool, same_id).await, 1);
}

/// The expiry sweep releases what expired links still reserve.
async fn scenario_the_expiry_sweep(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let grace = i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS);
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    // expired past the grace: two waiting, one signed up but not accepted,
    // one accepted
    let (swept, swept_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    let gone = redeem(pool, &swept, "gone").await.expect("redeem");
    let lost = redeem(pool, &swept, "lost").await.expect("redeem");
    redeem(pool, &swept, "joiner").await.expect("redeem");
    redeem(pool, &swept, "settled").await.expect("redeem");
    sign_up(pool, "joiner").await;
    let settled = sign_up(pool, "settled").await;
    accept(pool, &swept, settled).await.expect("accept");
    backdate(pool, swept_id, grace + 1).await;
    // expired within the grace, and live
    let (graced, graced_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    redeem(pool, &graced, "graced").await.expect("redeem");
    backdate(pool, graced_id, grace - 60).await;
    let (live, _) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    redeem(pool, &live, "waiting").await.expect("redeem");
    // expired past the grace, but busy when the pass runs
    let (busy_link, busy_link_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    let held = redeem(pool, &busy_link, "held").await.expect("redeem");
    backdate(pool, busy_link_id, grace + 1).await;

    let released = {
        let mut client = pool.get().await.expect("pool.get");
        let tx = client.transaction().await.expect("begin");
        tx.execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            &[&busy_link_id],
        )
        .await
        .expect("hold the busy link's lock");
        // a pass that waits on the lock instead of skipping it would hang
        let released = tokio::time::timeout(
            Duration::from_secs(10),
            cord_invite_sweep_pass(pool, &audit),
        )
        .await
        .expect("the pass skips a busy link");
        tx.rollback().await.expect("rollback");
        released
    };
    let gone_invite = gone.redemption.signup_invite_id.expect("invite");
    let lost_invite = lost.redemption.signup_invite_id.expect("invite");
    assert_eq!(
        released,
        [CordInviteExpireReleased {
            cord_id: cord.id,
            invite_id: swept_id,
            released_signup_invite_ids: vec![gone_invite, lost_invite],
        }],
        "only the waiting reservations of the link expired past the grace, the busy one skipped"
    );
    for username in ["gone", "lost"] {
        assert!(
            !signup_admits(pool, username).await,
            "the stock signup refuses the released {username}"
        );
    }
    // the untouched: within the grace, live, busy, and the demoted minter's
    // (ended, but the end pass, not this one, releases it)
    for username in ["graced", "waiting", "before", "held"] {
        assert!(signup_admits(pool, username).await, "{username}");
    }
    assert_eq!(
        redemption_list(pool, swept_id)
            .await
            .iter()
            .map(|r| (
                r.username.as_str(),
                r.signup_invite_id.is_some(),
                r.accepted_by
            ))
            .collect::<Vec<_>>(),
        [
            ("gone", false, None),
            ("lost", false, None),
            ("joiner", true, None),
            ("settled", true, Some(settled)),
        ],
        "the redemptions stay as the record; claimed and accepted ones keep their invites"
    );
    // audited with no actor, account, or IP
    {
        let client = pool.get().await.expect("pool.get");
        let rows = client
            .query(
                "SELECT actor_id, account_id, ip, metadata::text FROM audit_log
                 WHERE event_type = 'cord_invite_expire'",
                &[],
            )
            .await
            .expect("audit rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, Option<Uuid>>(0), None);
        assert_eq!(rows[0].get::<_, Option<Uuid>>(1), None);
        assert_eq!(rows[0].get::<_, Option<String>>(2), None);
        let metadata: serde_json::Value =
            serde_json::from_str(&rows[0].get::<_, String>(3)).expect("metadata");
        assert_eq!(
            metadata,
            serde_json::json!({
                "cord_id": cord.id,
                "invite_id": swept_id,
                "released_signup_invite_ids": [gone_invite, lost_invite],
            })
        );
    }
    // the busy link waits for the next pass
    let released = cord_invite_sweep_pass(pool, &audit).await;
    assert_eq!(
        released
            .iter()
            .map(|r| (r.invite_id, r.released_signup_invite_ids.clone()))
            .collect::<Vec<_>>(),
        [(
            busy_link_id,
            vec![held.redemption.signup_invite_id.expect("invite")]
        )]
    );
    assert!(!signup_admits(pool, "held").await);
    // then nothing is left to release
    assert!(cord_invite_sweep_pass(pool, &audit).await.is_empty());
    assert_eq!(
        query_scalar::<i64>(
            pool,
            "SELECT COUNT(*) FROM audit_log WHERE event_type = 'cord_invite_expire'",
            &[]
        )
        .await,
        2
    );
    // the late signups the sweep released the usernames of get no reservation
    let gone_actor = seed_actor(pool, "gone").await;
    assert!(matches!(
        accept(pool, &swept, gone_actor).await,
        Err(CordInviteError::Expired)
    ));
}

/// Cord's own upkeep ([`extra_upkeep`]): the invite sweep's startup pass runs
/// through the emitter it's handed, and cancelling the token ends every task.
/// The spine's auth cleanup, which runs beside it, is `fuz_auth`'s to test.
async fn scenario_the_upkeep_tasks(pool: &Pool, cord: &CordRow, admin: Uuid) {
    const TIMEOUT: Duration = Duration::from_secs(30);
    // what the invite sweep releases: a link expired past the grace
    let grace = i64::from(CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    redeem(pool, &link, "unkept").await.expect("redeem");
    backdate(pool, link_id, grace + 1).await;
    assert!(signup_admits(pool, "unkept").await);

    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let (tx, mut audited) = tokio::sync::mpsc::unbounded_channel::<Arc<AuditLogEvent>>();
    audit.add_listener(Arc::new(move |event| {
        // a send after the scenario's last `recv` has nowhere to go
        let _ = tx.send(event);
        Box::pin(async {})
    }));
    let shutdown = fuz_http::CancellationToken::new();
    // the facts directory the orphan-temp sweeper watches: a fresh one, so
    // its startup pass finds nothing
    let facts_dir = fuz_testing::TestDir::new("cord_upkeep_facts");
    let tasks: Vec<_> = extra_upkeep(
        pool.clone(),
        Arc::clone(&audit),
        CordInviteSweepSchedule::Every {
            interval: CORD_INVITE_SWEEP_INTERVAL,
        },
        CordChatAttachmentSweepSchedule::Every {
            interval: CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL,
        },
        facts_dir.path().to_path_buf(),
    )
    .into_iter()
    .map(|task| task(shutdown.clone()))
    .collect();
    assert_eq!(
        tasks.len(),
        3,
        "the orphan-temp sweeper, the attachment sweep, and the invite sweep"
    );

    // the invite sweep's startup pass audits the link it expired
    tokio::time::timeout(TIMEOUT, async {
        loop {
            let event = audited.recv().await.expect("the listener is registered");
            if event.event_type == CORD_INVITE_EXPIRE_AUDIT_EVENT
                && event.metadata.as_ref().expect("metadata")["invite_id"]
                    == serde_json::json!(link_id)
            {
                break;
            }
        }
    })
    .await
    .expect("the startup pass audits the expired link");
    assert!(!signup_admits(pool, "unkept").await);
    // each tick runs the end pass before the expiry pass, so the demoted
    // minter's link (`scenario_a_demoted_minter_ends_the_link`) has ended
    // and released its waiting reservation by now
    assert!(!signup_admits(pool, "before").await);
    assert!(tasks.iter().all(|task| !task.is_finished()));

    shutdown.cancel();
    for task in tasks {
        tokio::time::timeout(TIMEOUT, task)
            .await
            .expect("cancelling the token ends each task")
            .expect("the task ends cleanly");
    }
}

/// A purge of a newcomer who accepted leaves their redemption as the record:
/// `accepted_by` has no foreign key, so the purge never writes the row, and
/// it keeps naming the actor and the time they joined.
async fn scenario_a_purge_of_an_accepted_newcomer(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    redeem(pool, &link, "accepted_then_purged")
        .await
        .expect("redeem");
    let newcomer = sign_up(pool, "accepted_then_purged").await;
    accept(pool, &link, newcomer).await.expect("accept");
    let before = redemption_counts(pool, cord.id, link_id).await;
    let account = account_of(pool, newcomer).await;
    let purged = Remover::seed(pool).await.purge(pool, account).await;
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let redemptions = redemption_list(pool, link_id).await;
    assert_eq!(redemptions[0].accepted_by, Some(newcomer));
    assert!(redemptions[0].accepted_at.is_some());
    assert_eq!(redemption_counts(pool, cord.id, link_id).await, before);
}

/// Which use of a link [`scenario_a_remove_of_the_minter_races_a_use`] races.
#[derive(Debug, Clone, Copy)]
enum LinkUse {
    /// An existing account's accept, which locks the cord, then the minter's
    /// account, then the link.
    Accept,
    /// A newcomer's redeem, which locks the minter's account, then the link.
    Redeem,
}

/// Which side of [`scenario_a_remove_of_the_minter_races_a_use`] goes first.
#[derive(Debug, Clone, Copy)]
enum RaceFirst {
    /// The remove holds what the use waits on.
    Remove,
    /// The use holds what the remove waits on.
    Use,
}

/// A remove of a link's minter racing a use of the link, on real row locks.
/// The remove takes the cord's lock, then the minter's account (its grant
/// revoke), then the minter's links; accept takes the cord, the minter's
/// account, then the link, and redeem the minter's account, then the link.
/// Each pair meets on its first shared lock, so one waits for the other and
/// neither deadlocks: a use that goes first commits and the remove ends the
/// link after it (releasing a redemption's reservation), and a remove that
/// goes first ends the link, so the use is refused as revoked.
///
/// The replay holds the side going first at the link's row (a stall), starts
/// the other, which waits on what the first holds, then releases the stall.
async fn scenario_a_remove_of_the_minter_races_a_use(
    pool: &Pool,
    cord: &CordRow,
    owner: Uuid,
    racer: LinkUse,
    first: RaceFirst,
) {
    let label = format!("{racer:?} {first:?}");
    let suffix = format!("{racer:?}_{first:?}").to_lowercase();
    let minter = seed_minter(pool, cord.id, &format!("removed_{suffix}")).await;
    let (link, link_id) = mint(pool, cord.id, minter, Some(3600), Some(3), true).await;
    let username = format!("racing_{suffix}");
    let joiner = seed_actor(pool, &format!("joiner_{suffix}")).await;

    held_tx!(pool, stall, stall_pid);
    stall
        .execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            &[&link_id],
        )
        .await
        .expect("hold the link");

    let removing = || {
        let pool = pool.clone();
        let cord_id = cord.id;
        tokio::spawn(async move {
            in_tx!(pool, |tx| query_cord_member_remove(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                owner,
                minter
            ))
        })
    };
    let using = || {
        let pool = pool.clone();
        let link = link.clone();
        let username = username.clone();
        tokio::spawn(async move {
            match racer {
                LinkUse::Accept => accept(&pool, &link, joiner).await.map(|_| ()),
                LinkUse::Redeem => redeem(&pool, &link, &username).await.map(|_| ()),
            }
        })
    };
    let (removed, used) = match first {
        RaceFirst::Remove => {
            let removed = removing();
            until_blocked_by(
                pool,
                stall_pid,
                &format!("{label}: the remove waits at the link"),
            )
            .await;
            let used = using();
            until_lock_waiters(pool, 2, &format!("{label}: the use waits on the remove")).await;
            (removed, used)
        }
        RaceFirst::Use => {
            let used = using();
            until_blocked_by(
                pool,
                stall_pid,
                &format!("{label}: the use waits at the link"),
            )
            .await;
            let removed = removing();
            until_lock_waiters(pool, 2, &format!("{label}: the remove waits on the use")).await;
            (removed, used)
        }
    };
    stall.commit().await.expect("release the stall");
    let removed = removed
        .await
        .expect("the remove task")
        .unwrap_or_else(|e| panic!("{label}: the remove commits: {e:?}"));
    let used = used.await.expect("the use task");
    let ended: Vec<Uuid> = removed
        .ended_links
        .iter()
        .map(|e| e.invite.invite.id)
        .collect();
    assert_eq!(ended, [link_id], "{label}: the remove ends the link");
    assert_eq!(status_of(pool, &link).await, CordInviteStatus::Revoked);
    let reserved = query_scalar::<i64>(
        pool,
        &format!("SELECT COUNT(*) FROM invite WHERE username = '{username}'"),
        &[],
    )
    .await;
    match first {
        RaceFirst::Remove => {
            assert!(
                matches!(used, Err(CordInviteError::Revoked)),
                "{label}: the use after the remove is refused: {used:?}"
            );
            assert_eq!(use_count(pool, link_id).await, 0, "{label}: no use spent");
        }
        RaceFirst::Use => {
            assert!(used.is_ok(), "{label}: the use commits first: {used:?}");
            assert_eq!(use_count(pool, link_id).await, 1, "{label}");
            if matches!(racer, LinkUse::Redeem) {
                assert_eq!(
                    removed.ended_links[0].released_signup_invite_ids.len(),
                    1,
                    "{label}: the remove releases the reservation"
                );
            }
        }
    }
    assert_eq!(reserved, 0, "{label}: no reservation outlives the link");
}

/// A reservation still waiting when its hold runs out is released and its
/// use refunded by the hold pass, audited with no actor; a claimed one, and
/// one still within its hold, are untouched; a revoke releases without a
/// refund.
async fn scenario_a_held_out_reservation_is_released_and_refunded(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(5), true).await;
    let lapsed = redeem(pool, &link, "lapsed").await.expect("redeem");
    let lapsed_too = redeem(pool, &link, "lapsed_too").await.expect("redeem");
    redeem(pool, &link, "claimer").await.expect("redeem");
    sign_up(pool, "claimer").await;
    redeem(pool, &link, "within").await.expect("redeem");
    for username in ["lapsed", "lapsed_too", "claimer"] {
        backdate_redemption(pool, link_id, username, hold + 1).await;
    }
    backdate_redemption(pool, link_id, "within", hold - 60).await;
    assert_eq!(use_count(pool, link_id).await, 4);

    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let expired = cord_invite_hold_pass(pool, &audit).await;
    let mine: Vec<_> = expired.iter().filter(|e| e.invite_id == link_id).collect();
    let lapsed_invites = vec![
        lapsed.redemption.signup_invite_id.expect("invite"),
        lapsed_too.redemption.signup_invite_id.expect("invite"),
    ];
    assert_eq!(mine.len(), 1, "{expired:?}");
    assert_eq!(mine[0].released_signup_invite_ids, lapsed_invites);
    assert_eq!(mine[0].refunded, 2);
    assert_eq!(use_count(pool, link_id).await, 2, "two uses refunded");
    for username in ["lapsed", "lapsed_too"] {
        assert!(
            !signup_admits(pool, username).await,
            "{username} is free again"
        );
    }
    assert!(signup_admits(pool, "within").await, "within its hold");
    // the claimed one keeps its invite, and its use
    assert_eq!(
        query_scalar::<i64>(
            pool,
            "SELECT COUNT(*) FROM invite WHERE username = 'claimer' AND claimed_at IS NOT NULL",
            &[]
        )
        .await,
        1
    );
    {
        let client = pool.get().await.expect("pool.get");
        let rows = client
            .query(
                "SELECT actor_id, ip, metadata::text FROM audit_log
                 WHERE event_type = $1 AND metadata->>'invite_id' = $2",
                &[
                    &CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT,
                    &link_id.to_string(),
                ],
            )
            .await
            .expect("audit rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, Option<Uuid>>(0), None);
        assert_eq!(rows[0].get::<_, Option<String>>(1), None);
        let metadata: serde_json::Value =
            serde_json::from_str(&rows[0].get::<_, String>(2)).expect("metadata");
        assert_eq!(
            metadata,
            serde_json::json!({
                "cord_id": cord.id,
                "invite_id": link_id,
                "released_signup_invite_ids": lapsed_invites,
                "refunded": 2,
            })
        );
    }
    // nothing more to release, and the released usernames are free to reserve
    assert!(
        cord_invite_hold_pass(pool, &audit)
            .await
            .iter()
            .all(|e| e.invite_id != link_id)
    );
    assert!(redeem(pool, &link, "lapsed").await.expect("redeem").created);
    assert_eq!(use_count(pool, link_id).await, 3);

    // a revoke releases what's waiting without a refund: the link is dead
    {
        let client = pool.get().await.expect("pool.get");
        let revoked = query_cord_invite_revoke(&client, cord.id, link_id)
            .await
            .expect("revoke")
            .expect("exists");
        assert_eq!(revoked.released_signup_invite_ids.len(), 2);
    }
    assert_eq!(use_count(pool, link_id).await, 3, "no refund on a revoke");
}

/// Redeeming a waiting username again within its hold changes nothing,
/// its hold included; past the hold, a redeem releases it, refunds its use,
/// and reserves the username afresh.
async fn scenario_redeeming_again_never_extends_the_hold(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(1), true).await;
    let first = redeem(pool, &link, "patient").await.expect("redeem");
    backdate_redemption(pool, link_id, "patient", hold - 60).await;
    let created_at = |pool: Pool| async move {
        query_scalar::<bool>(
            &pool,
            "SELECT created_at <= NOW() - $2::bigint * INTERVAL '1 second'
                 FROM cord_invite_redemption WHERE id = $1",
            &[&first.redemption.id, &(hold - 60)],
        )
        .await
    };
    let again = redeem(pool, &link, "patient").await.expect("redeem");
    assert!(!again.created);
    assert!(again.released_held_out.is_none());
    assert!(created_at(pool.clone()).await, "the hold isn't extended");
    assert_eq!(use_count(pool, link_id).await, 1);

    // past the hold, on a link the reservation used up: released, refunded,
    // and reserved afresh with the refunded use
    backdate_redemption(pool, link_id, "patient", hold + 1).await;
    let fresh = redeem(pool, &link, "patient").await.expect("redeem");
    assert!(fresh.created);
    let released = fresh
        .released_held_out
        .expect("the old reservation released");
    assert_eq!(
        released.released_signup_invite_ids,
        [first.redemption.signup_invite_id.expect("invite")]
    );
    assert_eq!(released.refunded, 1);
    assert_ne!(fresh.redemption.id, first.redemption.id);
    assert_eq!(use_count(pool, link_id).await, 1);
    assert!(signup_admits(pool, "patient").await);
    assert_eq!(redemption_list(pool, link_id).await.len(), 2);
}

/// A refund never takes `use_count` below zero.
async fn scenario_a_refund_never_goes_below_zero(pool: &Pool, cord: &CordRow, admin: Uuid) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    redeem(pool, &link, "unspent").await.expect("redeem");
    backdate_redemption(pool, link_id, "unspent", hold + 1).await;
    execute_sql(
        pool,
        "UPDATE cord_invite SET use_count = 0 WHERE id = $1",
        &[&link_id],
    )
    .await;
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let expired = cord_invite_hold_pass(pool, &audit).await;
    let mine = expired
        .iter()
        .find(|e| e.invite_id == link_id)
        .expect("released");
    assert_eq!(mine.refunded, 0);
    assert_eq!(use_count(pool, link_id).await, 0);
}

/// Any redeem of a link releases its reservations past their hold, under its
/// lock on the link, so a link they alone used up admits a new username.
async fn scenario_a_redeem_releases_what_outlived_its_hold(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(1), true).await;
    let squatted = redeem(pool, &link, "squatted").await.expect("redeem");
    assert!(matches!(
        redeem(pool, &link, "newcomer_after").await,
        Err(CordInviteError::Exhausted)
    ));
    backdate_redemption(pool, link_id, "squatted", hold + 1).await;
    let fresh = redeem(pool, &link, "newcomer_after").await.expect("redeem");
    assert!(fresh.created);
    let released = fresh.released_held_out.expect("the squat released");
    assert_eq!(
        released.released_signup_invite_ids,
        [squatted.redemption.signup_invite_id.expect("invite")]
    );
    assert_eq!(released.refunded, 1);
    assert_eq!(use_count(pool, link_id).await, 1);
    assert!(!signup_admits(pool, "squatted").await);
    assert!(signup_admits(pool, "newcomer_after").await);
}

/// The hold covers unexpired links only: on a link expired within the
/// accept grace, a reservation past its hold is left to the expiry pass, and
/// a redeem of it answers `created: false` as before, refunding nothing.
async fn scenario_an_expired_link_keeps_its_reservations_past_the_hold(
    pool: &Pool,
    cord: &CordRow,
    admin: Uuid,
) {
    let hold = i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS);
    let (link, link_id) = mint(pool, cord.id, admin, Some(3600), Some(3), true).await;
    redeem(pool, &link, "expiring_hold").await.expect("redeem");
    backdate_redemption(pool, link_id, "expiring_hold", hold + 1).await;
    backdate(pool, link_id, 1).await;
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    assert!(
        cord_invite_hold_pass(pool, &audit)
            .await
            .iter()
            .all(|e| e.invite_id != link_id)
    );
    let again = redeem(pool, &link, "expiring_hold").await.expect("redeem");
    assert!(!again.created);
    assert!(again.released_held_out.is_none());
    assert_eq!(use_count(pool, link_id).await, 1);
    assert!(signup_admits(pool, "expiring_hold").await);
}
