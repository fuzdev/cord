//! Database tests for cord invite links
//! (`cord_server::invite::queries`).
//!
//! What only the database can show: the table keeps a digest, never the
//! token, and refuses a bad role, a non-positive limit, or a use past the
//! limit; the status a read reports follows revocation, the database
//! clock, and the use count; accepting grants exactly one `cord_member` role
//! and spends one use, an existing member spends none, and concurrent
//! accepts never spend more uses than the link has; a link lives only while
//! its minter can mint it, so a remove, a leave, or a demotion to member ends
//! the minter's links on that cord at once, and an account delete or purge
//! ends them at use, then through the sweep's end pass.
//!
//! Its scenarios run in order from one test function, over a database of
//! its own (`crate::common::DB`).

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use crate::common::{DB, Remover, accept, account_of, add_member, create_cord, mint, status_of};
use cord_server::cord_authz::CordRole;
use cord_server::cord_member_queries::cord_offer_check;
use cord_server::cord_member_queries::{
    query_cord_leave, query_cord_member_remove, query_cord_member_role_set, query_cord_members,
};
use cord_server::cord_queries::CordRow;
use cord_server::invite::queries::{
    CORD_INVITE_END_REASON_MINTER_LOST_AUTHORITY, CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS,
    CordInviteError, CordInviteStatus, hash_cord_invite_token, query_cord_invite_find,
    query_cord_invite_lock_with_minter_account, query_cord_invite_minter_lost_authority,
    query_cord_invite_revoke,
};
use cord_server::invite::sweep::cord_invite_end_pass;
use cord_server::roles::CORD_SCOPE_KIND;
use fuz_auth::AuditEmitter;
use fuz_cell::CellError;
use fuz_db::{ActionDb, Pool};
use fuz_testing::{execute_sql, in_tx, query_scalar, seed_actor};
use uuid::Uuid;

async fn cord_grant_count(pool: &Pool, cord_id: Uuid, actor_id: Uuid) -> i64 {
    query_scalar(
        pool,
        "SELECT COUNT(*) FROM role_grant
             WHERE scope_kind = $1 AND scope_id = $2 AND actor_id = $3 AND revoked_at IS NULL",
        &[&CORD_SCOPE_KIND, &cord_id, &actor_id],
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn invite_links_admit_existing_accounts() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "owner").await;
    let guest = seed_actor(&pool, "guest").await;
    let cord = create_cord(&pool, "the porch", owner).await;

    let (token, invite_id) = scenario_the_stored_row_and_its_guards(&pool, &cord, owner).await;
    scenario_accept_grants_one_role_and_one_use(&pool, &cord, owner, guest, &token).await;
    let third = scenario_an_exhausted_link(&pool, &token, guest).await;
    let revokable_id = scenario_a_revoked_link(&pool, &cord, owner, third).await;
    let expiring_id = scenario_an_expired_link(&pool, &cord, owner, third).await;
    scenario_an_unknown_token(&pool, &cord, third).await;
    scenario_the_list(&pool, &cord, &[expiring_id, revokable_id, invite_id]).await;
    scenario_a_deleted_cord_takes_its_links(&pool, &cord, owner, third).await;
    scenario_a_purged_minters_link_is_dead(&pool).await;
    scenario_the_accept_lock_refuses_another_minter(&pool).await;
    scenario_the_member_verbs_end_a_managers_links(&pool).await;
    scenario_a_deleted_minter_ends_at_use_then_by_the_sweep(&pool).await;
    scenario_accepts_never_overshoot_max_uses(&pool).await;
}

/// The sweep's end pass, on real row locks, passes over a link whose minter's
/// account another transaction holds (a purge's `FOR UPDATE`, or a
/// soft-delete's or member verb's `FOR NO KEY UPDATE`) or whose own row is
/// held: it returns without ending them and without waiting, and ends them
/// on the next pass once the holder is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "pglet: row-granular SKIP LOCKED (pglet skips every row while another transaction holds its one writer lock)"]
async fn the_end_pass_skips_what_another_transaction_holds() {
    let pool = DB.postgres_only().open().await;
    let host = seed_actor(&pool, "skip_host").await;
    let cord = create_cord(&pool, "the porch", host).await;
    let mut links = Vec::new();
    for name in ["purging", "deleting", "busy_link"] {
        let minter = seed_actor(&pool, name).await;
        add_member(&pool, cord.id, minter, CordRole::Steward).await;
        let (token, id) = mint(&pool, cord.id, minter, None, None, false).await;
        links.push((minter, token, id));
    }
    let mut holder_client = pool.get().await.expect("pool.get");
    let mut accounts = Vec::new();
    for (minter, ..) in &links {
        accounts.push(account_of(&pool, *minter).await);
    }
    // every minter loses their authority
    holder_client
        .execute(
            "UPDATE account SET deleted_at = NOW() WHERE id = ANY($1::uuid[])",
            &[&accounts],
        )
        .await
        .expect("soft-delete the minters");
    let holder = holder_client.transaction().await.expect("begin");
    holder
        .execute(
            "SELECT 1 FROM account WHERE id = $1 FOR UPDATE",
            &[&accounts[0]],
        )
        .await
        .expect("hold the first minter's account, as a purge does");
    holder
        .execute(
            "SELECT 1 FROM account WHERE id = $1 FOR NO KEY UPDATE",
            &[&accounts[1]],
        )
        .await
        .expect("hold the second minter's account, as a soft-delete does");
    holder
        .execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            &[&links[2].2],
        )
        .await
        .expect("hold the third link's row");

    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let ended = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        cord_invite_end_pass(&pool, &audit),
    )
    .await
    .expect("the pass skips what is held rather than waiting on it");
    for (_, token, id) in &links {
        assert!(ended.iter().all(|e| e.invite_id != *id), "{ended:?}");
        assert_eq!(status_of(&pool, token).await, CordInviteStatus::Active);
    }

    holder.rollback().await.expect("release the holds");
    let ended: Vec<Uuid> = cord_invite_end_pass(&pool, &audit)
        .await
        .iter()
        .map(|e| e.invite_id)
        .collect();
    for (_, token, id) in &links {
        assert!(ended.contains(id), "{ended:?}");
        assert_eq!(status_of(&pool, token).await, CordInviteStatus::Revoked);
    }
}

/// The stored row: a digest, the member role, no newcomer flag; then the
/// table's own guards. Returns the link, with two uses and an hour to live.
async fn scenario_the_stored_row_and_its_guards(
    pool: &Pool,
    cord: &CordRow,
    owner: Uuid,
) -> (String, Uuid) {
    let (token, invite_id) = mint(pool, cord.id, owner, Some(3600), Some(2), false).await;
    let client = pool.get().await.expect("pool.get");
    let row = client
        .query_one(
            "SELECT token_hash, role, admits_newcomers, created_by, use_count,
                    expires_at > NOW() + INTERVAL '59 minutes'
             FROM cord_invite WHERE id = $1",
            &[&invite_id],
        )
        .await
        .expect("row");
    let stored_hash: String = row.get(0);
    assert_eq!(stored_hash, hash_cord_invite_token(&token));
    assert_ne!(stored_hash, token, "the raw token is never stored");
    assert_eq!(row.get::<_, String>(1), "cord_member");
    assert!(!row.get::<_, bool>(2));
    assert_eq!(row.get::<_, Option<Uuid>>(3), Some(owner));
    assert_eq!(row.get::<_, i32>(4), 0);
    assert!(
        row.get::<_, bool>(5),
        "expiry counts from the database's now"
    );
    assert_eq!(status_of(pool, &token).await, CordInviteStatus::Active);

    for (sql, what) in [
        (
            "INSERT INTO cord_invite (cord_id, token_hash, role) VALUES ($1, 'h1', 'cord_steward')",
            "a role other than cord_member",
        ),
        (
            "INSERT INTO cord_invite (cord_id, token_hash, max_uses) VALUES ($1, 'h2', 0)",
            "a zero use limit",
        ),
        (
            "INSERT INTO cord_invite (cord_id, token_hash, max_uses, use_count) VALUES ($1, 'h3', 1, 2)",
            "a use count past the limit",
        ),
    ] {
        assert!(client.execute(sql, &[&cord.id]).await.is_err(), "{what}");
    }
    let dup = client
        .execute(
            "INSERT INTO cord_invite (cord_id, token_hash) VALUES ($1, $2)",
            &[&cord.id, &hash_cord_invite_token(&token)],
        )
        .await;
    assert!(dup.is_err(), "token digests are unique");
    (token, invite_id)
}

/// Accept grants one role and spends one use; accepting again, or the owner
/// accepting, spends nothing and keeps the role they have.
async fn scenario_accept_grants_one_role_and_one_use(
    pool: &Pool,
    cord: &CordRow,
    owner: Uuid,
    guest: Uuid,
    token: &str,
) {
    let accepted = accept(pool, token, guest).await.expect("accept");
    assert_eq!(accepted.cord.id, cord.id);
    assert_eq!(accepted.role, CordRole::Member);
    assert!(accepted.role_grant_id.is_some());
    assert_eq!(cord_grant_count(pool, cord.id, guest).await, 1);
    {
        let granted_by: Option<Uuid> = query_scalar(
            pool,
            "SELECT granted_by FROM role_grant WHERE id = $1",
            &[&accepted.role_grant_id.unwrap()],
        )
        .await;
        assert_eq!(granted_by, Some(owner), "the link's minter granted it");
    }

    let again = accept(pool, token, guest).await.expect("accept again");
    assert_eq!((again.role, again.role_grant_id), (CordRole::Member, None));
    let by_owner = accept(pool, token, owner).await.expect("owner accepts");
    assert_eq!(
        (by_owner.role, by_owner.role_grant_id),
        (CordRole::Owner, None)
    );
    assert_eq!(cord_grant_count(pool, cord.id, guest).await, 1);
    assert_eq!(cord_grant_count(pool, cord.id, owner).await, 1);
}

/// The second use exhausts the link; a member still gets their role back.
/// Returns an actor the link refused, for the scenarios after.
async fn scenario_an_exhausted_link(pool: &Pool, token: &str, guest: Uuid) -> Uuid {
    let second = seed_actor(pool, "second").await;
    let third = seed_actor(pool, "third").await;
    accept(pool, token, second).await.expect("second use");
    assert_eq!(status_of(pool, token).await, CordInviteStatus::Exhausted);
    assert!(matches!(
        accept(pool, token, third).await,
        Err(CordInviteError::Exhausted)
    ));
    // a member still gets their role back from a dead link
    assert!(accept(pool, token, guest).await.is_ok());
    third
}

/// Revoking is idempotent and refuses the accept. Returns the link's id.
async fn scenario_a_revoked_link(pool: &Pool, cord: &CordRow, owner: Uuid, third: Uuid) -> Uuid {
    let (revokable, revokable_id) = mint(pool, cord.id, owner, None, None, false).await;
    {
        let client = pool.get().await.expect("pool.get");
        let first = query_cord_invite_revoke(&client, cord.id, revokable_id)
            .await
            .expect("revoke")
            .expect("exists");
        assert!(first.revoked);
        assert!(first.released_signup_invite_ids.is_empty());
        let first_revoked_at = first.invite.invite.revoked_at.clone().expect("revoked_at");
        let again = query_cord_invite_revoke(&client, cord.id, revokable_id)
            .await
            .expect("revoke again")
            .expect("exists");
        assert!(!again.revoked, "a second revoke changes nothing");
        assert_eq!(again.invite.invite.revoked_at, Some(first_revoked_at));
        // another cord's id doesn't reach it
        assert!(
            query_cord_invite_revoke(&client, Uuid::nil(), revokable_id)
                .await
                .expect("revoke")
                .is_none()
        );
    }
    assert_eq!(status_of(pool, &revokable).await, CordInviteStatus::Revoked);
    assert!(matches!(
        accept(pool, &revokable, third).await,
        Err(CordInviteError::Revoked)
    ));
    revokable_id
}

/// Expiry follows the database clock. Returns the link's id.
async fn scenario_an_expired_link(pool: &Pool, cord: &CordRow, owner: Uuid, third: Uuid) -> Uuid {
    let (expiring, expiring_id) = mint(pool, cord.id, owner, Some(60), None, false).await;
    execute_sql(
        pool,
        "UPDATE cord_invite SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
        &[&expiring_id],
    )
    .await;
    assert_eq!(status_of(pool, &expiring).await, CordInviteStatus::Expired);
    assert!(matches!(
        accept(pool, &expiring, third).await,
        Err(CordInviteError::Expired)
    ));
    expiring_id
}

async fn scenario_an_unknown_token(pool: &Pool, cord: &CordRow, third: Uuid) {
    assert!(matches!(
        accept(pool, "not a real token", third).await,
        Err(CordInviteError::NotFound)
    ));
    assert_eq!(cord_grant_count(pool, cord.id, third).await, 0);
}

/// The list is newest first, with statuses as read: `expected` is the
/// expired, revoked, and exhausted links' ids, newest first.
async fn scenario_the_list(pool: &Pool, cord: &CordRow, expected: &[Uuid; 3]) {
    let client = pool.get().await.expect("pool.get");
    let listed: Vec<(Uuid, CordInviteStatus)> = query_cord_invite_find(&client, cord.id)
        .await
        .expect("find")
        .iter()
        .map(|r| (r.invite.id, r.invite.status()))
        .collect();
    assert_eq!(
        listed,
        vec![
            (expected[0], CordInviteStatus::Expired),
            (expected[1], CordInviteStatus::Revoked),
            (expected[2], CordInviteStatus::Exhausted),
        ]
    );
}

async fn scenario_a_deleted_cord_takes_its_links(
    pool: &Pool,
    cord: &CordRow,
    owner: Uuid,
    third: Uuid,
) {
    let (orphan, _) = mint(pool, cord.id, owner, None, None, false).await;
    execute_sql(
        pool,
        "UPDATE cell SET deleted_at = NOW() WHERE id = $1",
        &[&cord.id],
    )
    .await;
    assert!(
        matches!(
            accept(pool, &orphan, third).await,
            Err(CordInviteError::NotFound)
        ),
        "a link to a deleted cord is unknown"
    );
    execute_sql(pool, "DELETE FROM cell WHERE id = $1", &[&cord.id]).await;
    let left: i64 = query_scalar(pool, "SELECT COUNT(*) FROM cord_invite", &[]).await;
    assert_eq!(left, 0, "links cascade with their cord");
}

/// A purged minter's link is dead: its `created_by` still names them, accept
/// refuses it as revoked, and one end pass stamps it, leaving the next nothing.
async fn scenario_a_purged_minters_link_is_dead(pool: &Pool) {
    let minter = seed_actor(pool, "minter").await;
    let joiner = seed_actor(pool, "joiner").await;
    let kept = create_cord(pool, "the yard", minter).await;
    let (kept_token, kept_id) = mint(pool, kept.id, minter, None, None, false).await;
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, minter).await)
        .await
        .expect("purge the minter");
    {
        let created_by: Option<Uuid> = query_scalar(
            pool,
            "SELECT created_by FROM cord_invite WHERE id = $1",
            &[&kept_id],
        )
        .await;
        assert_eq!(created_by, Some(minter));
    }
    let accepted = accept(pool, &kept_token, joiner).await;
    assert!(
        matches!(accepted, Err(CordInviteError::Revoked)),
        "{accepted:?}"
    );
    assert_eq!(cord_grant_count(pool, kept.id, joiner).await, 0);

    assert_eq!(status_of(pool, &kept_token).await, CordInviteStatus::Active);
    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let ended = cord_invite_end_pass(pool, &audit).await;
    assert!(ended.iter().any(|e| e.invite_id == kept_id), "{ended:?}");
    assert_eq!(
        status_of(pool, &kept_token).await,
        CordInviteStatus::Revoked
    );
    let client = pool.get().await.expect("pool.get");
    let left =
        query_cord_invite_minter_lost_authority(&client, CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS)
            .await
            .expect("select the links to end");
    assert!(!left.contains(&kept_id), "{left:?}");
}

/// Accept's lock takes the minter the caller read before it: a link that names
/// another by then refuses as a broken invariant, and one that names nobody
/// passes, for the minter check to refuse.
async fn scenario_the_accept_lock_refuses_another_minter(pool: &Pool) {
    let minter = seed_actor(pool, "read_minter").await;
    let other = seed_actor(pool, "other_minter").await;
    let cord = create_cord(pool, "the gate", minter).await;
    let (token, id) = mint(pool, cord.id, minter, None, None, false).await;
    let hash = hash_cord_invite_token(&token);
    let read = |read: Option<Uuid>| {
        let hash = hash.clone();
        async move {
            in_tx!(pool, |tx| query_cord_invite_lock_with_minter_account(
                &tx, &hash, read
            ))
        }
    };
    let locked = read(Some(minter)).await.expect("the lock");
    assert_eq!(locked.expect("the link").id, id);
    for stale in [Some(other), None] {
        let refused = read(stale).await;
        assert!(matches!(refused, Err(CellError::Decode(_))), "{refused:?}");
    }
    execute_sql(
        pool,
        "UPDATE cord_invite SET created_by = NULL WHERE id = $1",
        &[&id],
    )
    .await;
    let locked = read(Some(minter)).await.expect("the lock");
    assert_eq!(locked.expect("the link").created_by, None);
}

/// Remove, demotion to member, and leave each end the member's links on the
/// cord in the change's transaction, and only theirs, on that cord; an owner
/// stepping down to steward, who can still manage, keeps theirs.
async fn scenario_the_member_verbs_end_a_managers_links(pool: &Pool) {
    let owner = seed_actor(pool, "verb_owner").await;
    let co_owner = seed_actor(pool, "verb_co_owner").await;
    let removed = seed_actor(pool, "verb_removed").await;
    let demoted = seed_actor(pool, "verb_demoted").await;
    let leaving = seed_actor(pool, "verb_leaving").await;
    let guest = seed_actor(pool, "verb_guest").await;
    let cord = create_cord(pool, "the den", owner).await;
    let elsewhere = create_cord(pool, "the attic", removed).await;
    add_member(pool, cord.id, co_owner, CordRole::Owner).await;
    for steward in [removed, demoted, leaving] {
        add_member(pool, cord.id, steward, CordRole::Steward).await;
    }
    let (removed_link, removed_id) = mint(pool, cord.id, removed, None, None, false).await;
    let (removed_elsewhere, _) = mint(pool, elsewhere.id, removed, None, None, false).await;
    let (demoted_link, demoted_id) = mint(pool, cord.id, demoted, None, None, false).await;
    let (leaving_link, leaving_id) = mint(pool, cord.id, leaving, None, None, false).await;
    let (co_owner_link, _) = mint(pool, cord.id, co_owner, None, None, false).await;
    let (owner_link, _) = mint(pool, cord.id, owner, None, None, false).await;

    let change = in_tx!(pool, |tx| query_cord_member_remove(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        removed
    ))
    .expect("remove");
    let ended: Vec<Uuid> = change
        .ended_links
        .iter()
        .map(|e| e.invite.invite.id)
        .collect();
    assert_eq!(ended, [removed_id]);
    assert_eq!(
        status_of(pool, &removed_link).await,
        CordInviteStatus::Revoked
    );
    assert_eq!(
        status_of(pool, &removed_elsewhere).await,
        CordInviteStatus::Active,
        "a link on another cord they still manage stays"
    );

    let change = in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        demoted,
        CordRole::Member
    ))
    .expect("demote");
    let ended: Vec<Uuid> = change
        .ended_links
        .iter()
        .map(|e| e.invite.invite.id)
        .collect();
    assert_eq!(ended, [demoted_id]);

    let change = in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        leaving
    ))
    .expect("leave");
    let ended: Vec<Uuid> = change
        .ended_links
        .iter()
        .map(|e| e.invite.invite.id)
        .collect();
    assert_eq!(ended, [leaving_id]);

    // an owner stepping down to steward still manages, so keeps their links
    let change = in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        co_owner,
        CordRole::Steward
    ))
    .expect("step down");
    assert!(change.ended_links.is_empty());

    for link in [&removed_link, &demoted_link, &leaving_link] {
        assert_eq!(status_of(pool, link).await, CordInviteStatus::Revoked);
        assert!(matches!(
            accept(pool, link, guest).await,
            Err(CordInviteError::Revoked)
        ));
    }
    assert_eq!(
        status_of(pool, &co_owner_link).await,
        CordInviteStatus::Active
    );
    accept(pool, &co_owner_link, guest)
        .await
        .expect("the stepped-down owner's link still admits");
    assert_eq!(status_of(pool, &owner_link).await, CordInviteStatus::Active);
}

/// A soft-deleted minter's link is refused at accept, though its stored
/// status still reads active; the sweep's end pass then stamps it revoked
/// and audits why.
async fn scenario_a_deleted_minter_ends_at_use_then_by_the_sweep(pool: &Pool) {
    let host = seed_actor(pool, "deleted_host").await;
    let minter = seed_actor(pool, "deleted_minter").await;
    let guest = seed_actor(pool, "deleted_guest").await;
    let cord = create_cord(pool, "the shed", host).await;
    add_member(pool, cord.id, minter, CordRole::Steward).await;
    let (link, link_id) = mint(pool, cord.id, minter, None, None, false).await;
    let (host_link, _) = mint(pool, cord.id, host, None, None, false).await;
    execute_sql(
        pool,
        "UPDATE account SET deleted_at = NOW()
                 WHERE id = (SELECT account_id FROM actor WHERE id = $1)",
        &[&minter],
    )
    .await;
    assert_eq!(status_of(pool, &link).await, CordInviteStatus::Active);
    assert!(matches!(
        accept(pool, &link, guest).await,
        Err(CordInviteError::Revoked)
    ));

    let audit = Arc::new(AuditEmitter::new(pool.clone(), Arc::default()));
    let ended = cord_invite_end_pass(pool, &audit).await;
    assert!(
        ended
            .iter()
            .any(|e| e.invite_id == link_id && e.cord_id == cord.id),
        "{ended:?}"
    );
    assert_eq!(status_of(pool, &link).await, CordInviteStatus::Revoked);
    assert_eq!(status_of(pool, &host_link).await, CordInviteStatus::Active);
    assert!(
        cord_invite_end_pass(pool, &audit)
            .await
            .iter()
            .all(|e| e.invite_id != link_id),
        "a stamped link isn't ended twice"
    );
    let client = pool.get().await.expect("pool.get");
    let rows = client
        .query(
            "SELECT actor_id, metadata::text FROM audit_log
             WHERE event_type = 'cord_invite_revoke' AND metadata->>'invite_id' = $1",
            &[&link_id.to_string()],
        )
        .await
        .expect("audit rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].get::<_, Option<Uuid>>(0), None, "no actor");
    let metadata: serde_json::Value =
        serde_json::from_str(&rows[0].get::<_, String>(1)).expect("metadata");
    assert_eq!(
        metadata,
        serde_json::json!({
            "cord_id": cord.id,
            "invite_id": link_id,
            "released_signup_invite_ids": [],
            "reason": CORD_INVITE_END_REASON_MINTER_LOST_AUTHORITY,
        })
    );
}

async fn scenario_accepts_never_overshoot_max_uses(pool: &Pool) {
    let host = seed_actor(pool, "host").await;
    let busy = create_cord(pool, "the kitchen", host).await;
    let max_uses = 3;
    let (busy_token, busy_id) = mint(pool, busy.id, host, None, Some(max_uses), false).await;
    let mut guests = Vec::new();
    for i in 0..10 {
        guests.push(seed_actor(pool, &format!("rush_{i}")).await);
    }
    let handles: Vec<_> = guests
        .iter()
        .map(|&actor| {
            let pool = pool.clone();
            let token = busy_token.clone();
            tokio::spawn(async move { accept(&pool, &token, actor).await.map(|_| ()) })
        })
        .collect();
    let mut joined = 0;
    let mut exhausted = 0;
    for handle in handles {
        match handle.await.expect("join") {
            Ok(()) => joined += 1,
            Err(CordInviteError::Exhausted) => exhausted += 1,
            Err(e) => panic!("unexpected: {e:?}"),
        }
    }
    assert_eq!((joined, exhausted), (3, 7));
    let client = pool.get().await.expect("pool.get");
    let use_count: i32 = client
        .query_one(
            "SELECT use_count FROM cord_invite WHERE id = $1",
            &[&busy_id],
        )
        .await
        .expect("row")
        .get(0);
    assert_eq!(use_count, 3);
    let members = query_cord_members(&client, busy.id).await.expect("members");
    assert_eq!(members.len(), 4, "the host and three guests");
}

/// Every verb that takes a link's token declares it secret, so `GET /rpc`
/// refuses preview, the one that is a read, and no link's token is served from
/// a URL.
#[test]
fn the_verbs_that_take_a_token_declare_it_secret() {
    let secret: Vec<&str> = crate::common::detached_specs()
        .iter()
        .filter(|spec| spec.sensitivity == Some(fuz_auth::Sensitivity::Secret))
        .map(|spec| spec.method)
        .collect();
    assert_eq!(
        secret,
        [
            "cord_invite_preview",
            "cord_invite_redeem",
            "cord_invite_accept"
        ]
    );
}
