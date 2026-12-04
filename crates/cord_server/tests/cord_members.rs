//! Database tests for cord membership changes
//! (`cord_server::cord_member_queries`).
//!
//! What only the database can show: a role change leaves exactly one active
//! cord grant per (actor, cord), with the old one revoked; the permission
//! tiers and the last-owner rule hold against membership read under the
//! cord's lock; nobody removes themself; the unlocked managing verbs' role
//! read sees a demotion or removal the request's snapshot doesn't;
//! soft-deleted actors aren't members; two owners leaving at once can't
//! both get out; an invite accept racing a removal and a role change on
//! the same actor ends with at most one role and no deadlock; and a role set
//! and an accept take the cord's scope lock before any row, so with the lock
//! held exclusive (as a teardown would) they wait holding nothing. A ban
//! removes a member or a former one and keeps them out of every link until
//! it's lifted, never reaches someone the cord hasn't seen, holds remove's
//! tiers, ends a banned steward's links, and orders against an accept on the
//! cord's lock, either way round. The former-member read lists each actor
//! whose account left, by the role they last held, and nobody still in the
//! cord, banned, or soft-deleted.
//!
//! The scenarios run in order from one test function, over a database of
//! their own (`common::DB`), but for the ones that observe a lock
//! wait, which only PostgreSQL shows: those are a test of their own, on
//! PostgreSQL alone.

#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use common::{DB, add_member, assert_refused, create_cord, mint, purge_account_steps, seed_actor};
use cord_server::cord_authz::{CordRole, cord_role_in};
use cord_server::cord_ban_queries::{query_cord_ban_list, query_cord_banned};
use cord_server::cord_member_queries::cord_offer_check;
use cord_server::cord_member_queries::{
    CORD_REVOKE_REASON_BAN, CORD_REVOKE_REASON_LEAVE, CORD_REVOKE_REASON_REMOVE,
    CORD_REVOKE_REASON_ROLE_SET, CordMemberError, query_cord_ban_lift, query_cord_former_members,
    query_cord_leave, query_cord_manager_role, query_cord_member_ban, query_cord_member_remove,
    query_cord_member_role_set, query_cord_members,
};
use cord_server::cord_queries::{CordRow, query_cord_rename};
use cord_server::invite::queries::{
    CordInviteError, hash_cord_invite_token, query_cord_invite_accept,
};
use cord_server::roles::{CORD_MEMBER, CORD_SCOPE_KIND};
use fuz_auth::account_queries::{query_account_lock_for_purge, query_account_purge_advisory_lock};
use fuz_auth::query_scope_lock_exclusive;
use fuz_db::{ActionDb, Pool};
use fuz_testing::{backend_pid, in_tx, until_blocked_by, until_lock_waiters};
use uuid::Uuid;

/// The members as (actor, role), owners first.
async fn roster(pool: &Pool, cord_id: Uuid) -> Vec<(Uuid, CordRole)> {
    let client = pool.get().await.expect("pool.get");
    query_cord_members(&client, cord_id)
        .await
        .expect("members")
        .iter()
        .map(|m| (m.actor_id, m.role))
        .collect()
}

/// Every active cord-scoped grant row on the cord, as (actor, role).
async fn active_grants(pool: &Pool, cord_id: Uuid) -> Vec<(Uuid, String)> {
    let client = pool.get().await.expect("pool.get");
    let mut rows: Vec<(Uuid, String)> = client
        .query(
            "SELECT actor_id, role FROM role_grant
             WHERE scope_kind = $1 AND scope_id = $2 AND revoked_at IS NULL",
            &[&CORD_SCOPE_KIND, &cord_id],
        )
        .await
        .expect("grants")
        .iter()
        .map(|r| (r.get(0), r.get(1)))
        .collect();
    rows.sort();
    rows
}

/// The revoke reasons recorded for an actor's cord grants on the cord.
async fn revoke_reasons(pool: &Pool, cord_id: Uuid, actor_id: Uuid) -> Vec<String> {
    let client = pool.get().await.expect("pool.get");
    client
        .query(
            "SELECT revoked_reason FROM role_grant
             WHERE scope_id = $1 AND actor_id = $2 AND revoked_at IS NOT NULL
             ORDER BY revoked_at, id",
            &[&cord_id, &actor_id],
        )
        .await
        .expect("revoked")
        .iter()
        .map(|r| r.get(0))
        .collect()
}

/// The first cord and the people in and around it.
#[derive(Debug, Clone)]
struct Porch {
    cord: CordRow,
    owner: Uuid,
    steward: Uuid,
    member: Uuid,
    other: Uuid,
    stranger: Uuid,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn membership_changes_keep_one_role_and_an_owner() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "owner").await;
    let steward = seed_actor(&pool, "steward").await;
    let member = seed_actor(&pool, "member").await;
    let other = seed_actor(&pool, "other").await;
    let stranger = seed_actor(&pool, "stranger").await;
    let cord = create_cord(&pool, "the porch", owner).await;
    add_member(&pool, cord.id, steward, CordRole::Steward).await;
    add_member(&pool, cord.id, member, CordRole::Member).await;
    add_member(&pool, cord.id, other, CordRole::Member).await;
    let porch = Porch {
        cord,
        owner,
        steward,
        member,
        other,
        stranger,
    };

    scenario_the_roster(&pool, &porch).await;
    scenario_only_owners_set_roles(&pool, &porch).await;
    scenario_the_last_owner_stays(&pool, &porch).await;
    scenario_remove(&pool, &porch).await;
    scenario_leave(&pool, &porch).await;
    scenario_soft_deleted_actors_arent_members(&pool, &porch).await;
    scenario_two_owners_leaving_at_once(&pool).await;
    let (shed, host) = scenario_the_unlocked_verbs_read_the_role_afresh(&pool, stranger).await;
    scenario_accept_remove_and_role_set_race(&pool, &shed, host).await;
}

/// The lock order on real row locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn membership_changes_take_their_locks_in_order() {
    let pool = DB.postgres_only().open().await;
    scenario_a_purge_of_a_renamer_mid_remove(&pool).await;
    scenario_the_scope_lock_comes_first(&pool).await;
    for ban_first in [false, true] {
        scenario_a_ban_racing_an_accept(&pool, ban_first).await;
    }
    scenario_a_ban_waits_out_a_purge_of_its_target(&pool).await;
    scenario_a_purge_waits_out_a_ban_of_its_target(&pool).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bans_keep_their_account_out() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "ban_owner").await;
    let co_owner = seed_actor(&pool, "ban_co_owner").await;
    let steward = seed_actor(&pool, "ban_steward").await;
    let other_steward = seed_actor(&pool, "ban_other_steward").await;
    let member = seed_actor(&pool, "ban_member").await;
    let leaver = seed_actor(&pool, "ban_leaver").await;
    let stranger = seed_actor(&pool, "ban_stranger").await;
    let cord = create_cord(&pool, "the yard", owner).await;
    add_member(&pool, cord.id, co_owner, CordRole::Owner).await;
    add_member(&pool, cord.id, steward, CordRole::Steward).await;
    add_member(&pool, cord.id, other_steward, CordRole::Steward).await;
    add_member(&pool, cord.id, member, CordRole::Member).await;
    add_member(&pool, cord.id, leaver, CordRole::Member).await;
    let (link, _) = mint(&pool, cord.id, owner, None, None, false).await;
    let ban = |caller: Uuid, target: Uuid| {
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_ban(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                caller,
                target
            ))
        }
    };
    let accept = |actor: Uuid| {
        let pool = pool.clone();
        let link = link.clone();
        async move {
            in_tx!(pool, |tx| query_cord_invite_accept(
                &tx,
                &hash_cord_invite_token(&link),
                actor
            ))
        }
    };

    // a member: removed, refused at every link, back through a link once lifted
    let banned = ban(steward, member).await.expect("ban");
    assert!(banned.created);
    assert_eq!(banned.removed.len(), 1);
    assert_eq!(banned.ban.actor_id, member);
    assert_eq!(banned.ban.created_by, Some(steward));
    assert!(
        !roster(&pool, cord.id)
            .await
            .iter()
            .any(|(a, _)| *a == member)
    );
    assert_eq!(
        revoke_reasons(&pool, cord.id, member).await,
        [CORD_REVOKE_REASON_BAN]
    );
    assert_refused!(accept(member).await, CordInviteError::Banned);
    // banning again keeps the first ban
    let again = ban(owner, member).await.expect("ban again");
    assert!(!again.created);
    assert!(again.removed.is_empty());
    assert_eq!(again.ban.created_by, Some(steward));
    let lifted = in_tx!(pool, |tx| query_cord_ban_lift(
        &tx, cord.id, steward, member
    ))
    .expect("lift");
    assert!(lifted);
    assert!(
        !roster(&pool, cord.id)
            .await
            .iter()
            .any(|(a, _)| *a == member),
        "lifting grants nothing"
    );
    accept(member).await.expect("back through a link");

    // a former member: leaving first doesn't dodge it
    in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        leaver
    ))
    .expect("leave");
    let banned = ban(owner, leaver).await.expect("ban a former member");
    assert!(banned.created && banned.removed.is_empty());
    assert_refused!(accept(leaver).await, CordInviteError::Banned);

    // someone the cord has never seen
    assert_refused!(ban(owner, stranger).await, CordMemberError::MemberNotFound);
    // remove's tiers: a steward bans no steward or owner, nobody bans themself
    assert_refused!(
        ban(steward, other_steward).await,
        CordMemberError::Forbidden
    );
    assert_refused!(ban(steward, owner).await, CordMemberError::Forbidden);
    assert_refused!(ban(member, leaver).await, CordMemberError::Forbidden);
    assert_refused!(ban(owner, owner).await, CordMemberError::SelfBan);
    // an owner bans another owner while one remains
    let banned = ban(owner, co_owner).await.expect("ban an owner");
    assert!(banned.created);

    // a banned steward's links end with the removal
    let (stewards_link, stewards_link_id) =
        mint(&pool, cord.id, other_steward, None, None, false).await;
    let banned = ban(owner, other_steward).await.expect("ban a steward");
    let ended: Vec<Uuid> = banned.removed[0]
        .ended_links
        .iter()
        .map(|e| e.invite.invite.id)
        .collect();
    assert_eq!(ended, [stewards_link_id]);
    assert_eq!(
        common::status_of(&pool, &stewards_link).await,
        cord_server::invite::queries::CordInviteStatus::Revoked
    );

    // the list: newest first, each naming its actor and who banned
    let client = pool.get().await.expect("pool.get");
    let bans: Vec<(Uuid, Option<Uuid>)> = query_cord_ban_list(&client, cord.id)
        .await
        .expect("list")
        .iter()
        .map(|b| (b.actor_id, b.created_by))
        .collect();
    assert_eq!(
        bans,
        [
            (other_steward, Some(owner)),
            (co_owner, Some(owner)),
            (leaver, Some(owner)),
        ]
    );
    // each ban records its banner's role; a steward lifts no owner's ban
    let roles: Vec<(Uuid, CordRole)> = query_cord_ban_list(&client, cord.id)
        .await
        .expect("list")
        .iter()
        .map(|b| (b.actor_id, b.banned_as))
        .collect();
    assert!(
        roles.iter().all(|(_, role)| *role == CordRole::Owner),
        "{roles:?}"
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_ban_lift(
            &tx, cord.id, steward, leaver
        )),
        CordMemberError::Forbidden
    );
    // a plain member neither lifts nor sees
    drop(client);
    add_member(&pool, cord.id, stranger, CordRole::Member).await;
    assert_refused!(
        in_tx!(pool, |tx| query_cord_ban_lift(
            &tx, cord.id, stranger, leaver
        )),
        CordMemberError::Forbidden
    );
}

/// A ban racing an accept of the banned person, on the cord's lock: an
/// accept that holds the cord first commits, and the ban then removes them;
/// a ban that holds it first commits, and the accept then refuses
/// `Banned`. A stall holds the side going second's path open: the link row
/// for an accept going first, the target's account for a ban going first
/// (the ban waits at its explicit `FOR KEY SHARE` on the account, holding
/// the cord).
async fn scenario_a_ban_racing_an_accept(pool: &Pool, ban_first: bool) {
    let suffix = if ban_first {
        "ban_first"
    } else {
        "accept_first"
    };
    let owner = seed_actor(pool, &format!("race_owner_{suffix}")).await;
    let target = seed_actor(pool, &format!("race_target_{suffix}")).await;
    let cord = create_cord(pool, &format!("race {suffix}"), owner).await;
    add_member(pool, cord.id, target, CordRole::Member).await;
    in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        target
    ))
    .expect("leave");
    let (link, link_id) = mint(pool, cord.id, owner, None, None, false).await;
    let target_account: Uuid = {
        let client = pool.get().await.expect("pool.get");
        client
            .query_one("SELECT account_id FROM actor WHERE id = $1", &[&target])
            .await
            .expect("actor")
            .get(0)
    };

    let mut stall_client = pool.get().await.expect("pool.get");
    let stall = stall_client.transaction().await.expect("begin");
    let stall_pid = backend_pid(&stall).await;
    if ban_first {
        stall
            .execute(
                "SELECT 1 FROM account WHERE id = $1 FOR UPDATE",
                &[&target_account],
            )
            .await
            .expect("hold the target's account");
    } else {
        stall
            .execute(
                "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
                &[&link_id],
            )
            .await
            .expect("hold the link");
    }
    let banning = || {
        let pool = pool.clone();
        let cord_id = cord.id;
        tokio::spawn(async move {
            in_tx!(pool, |tx| query_cord_member_ban(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                owner,
                target
            ))
        })
    };
    let accepting = || {
        let pool = pool.clone();
        let link = link.clone();
        tokio::spawn(async move {
            in_tx!(pool, |tx| query_cord_invite_accept(
                &tx,
                &hash_cord_invite_token(&link),
                target
            ))
        })
    };
    let (banned, accepted) = if ban_first {
        let banned = banning();
        until_blocked_by(pool, stall_pid, "the ban waits holding the cord").await;
        let accepted = accepting();
        until_lock_waiters(pool, 2, "the accept waits on the cord").await;
        (banned, accepted)
    } else {
        let accepted = accepting();
        until_blocked_by(pool, stall_pid, "the accept waits holding the cord").await;
        let banned = banning();
        until_lock_waiters(pool, 2, "the ban waits on the cord").await;
        (banned, accepted)
    };
    stall.rollback().await.expect("release the stall");
    let banned = banned
        .await
        .expect("the ban task")
        .unwrap_or_else(|e| panic!("{suffix}: the ban commits: {e:?}"));
    let accepted = accepted.await.expect("the accept task");
    assert!(banned.created, "{suffix}");
    if ban_first {
        assert_refused!(accepted, CordInviteError::Banned);
        assert!(banned.removed.is_empty(), "{suffix}");
    } else {
        accepted.unwrap_or_else(|e| panic!("{suffix}: the accept joins first: {e:?}"));
        assert_eq!(banned.removed.len(), 1, "{suffix}: the ban removes them");
    }
    assert!(
        !roster(pool, cord.id)
            .await
            .iter()
            .any(|(a, _)| *a == target)
    );
    let client = pool.get().await.expect("pool.get");
    assert!(
        query_cord_banned(&client, cord.id, target)
            .await
            .expect("read")
    );
}

/// Owners first, soft-deleted actors left out.
async fn scenario_the_roster(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        owner,
        steward,
        member,
        other,
        ..
    } = porch.clone();
    assert_eq!(
        roster(pool, cord.id).await,
        vec![
            (owner, CordRole::Owner),
            (steward, CordRole::Steward),
            (member, CordRole::Member),
            (other, CordRole::Member),
        ]
    );
}

/// Owners set roles, keeping one role per (actor, cord).
async fn scenario_only_owners_set_roles(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        owner,
        steward,
        member,
        other,
        stranger,
    } = porch.clone();
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            steward,
            member,
            CordRole::Steward
        )),
        CordMemberError::Forbidden,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            member,
            member,
            CordRole::Owner
        )),
        CordMemberError::Forbidden,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            stranger,
            member,
            CordRole::Steward
        )),
        CordMemberError::CordNotFound,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            owner,
            stranger,
            CordRole::Steward
        )),
        CordMemberError::MemberNotFound,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            Uuid::nil(),
            owner,
            member,
            CordRole::Steward
        )),
        CordMemberError::CordNotFound,
    );

    // promote a member: the old grant is revoked, the new one is the only
    // active cord grant they hold
    let change = in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        member,
        CordRole::Steward
    ))
    .expect("promote");
    assert_eq!(change.member.role, CordRole::Member);
    assert_eq!(change.revoked.len(), 1);
    assert_eq!(change.revoked[0].role, CordRole::Member);
    assert_eq!(
        change.granted.map(|(_, role)| role),
        Some(CordRole::Steward)
    );
    assert!(
        active_grants(pool, cord.id)
            .await
            .iter()
            .filter(|(actor, _)| *actor == member)
            .map(|(_, role)| role.as_str())
            .eq(["cord_steward"]),
        "one role per (actor, cord)"
    );
    assert_eq!(
        revoke_reasons(pool, cord.id, member).await,
        [CORD_REVOKE_REASON_ROLE_SET]
    );

    // setting the same role again changes nothing
    let change = in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        member,
        CordRole::Steward
    ))
    .expect("no-op");
    assert!(!change.changed());

    // a stray second grant (which no verb writes) is folded away by the next
    // role change
    add_member(pool, cord.id, other, CordRole::Steward).await;
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        other,
        CordRole::Member
    ))
    .expect("normalize");
    assert!(
        active_grants(pool, cord.id)
            .await
            .iter()
            .filter(|(actor, _)| *actor == other)
            .map(|(_, role)| role.as_str())
            .eq([CORD_MEMBER]),
    );
}

/// The last owner can't step down or leave until another owner is made;
/// after this, `steward` is the only owner and `member` a steward.
async fn scenario_the_last_owner_stays(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        owner,
        steward,
        member,
        other,
        ..
    } = porch.clone();
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            owner,
            owner,
            CordRole::Steward
        )),
        CordMemberError::LastOwner,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_leave(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            owner
        )),
        CordMemberError::LastOwner,
    );
    // removing yourself is leaving, so the remove verb refuses it outright
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_remove(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            owner,
            owner
        )),
        CordMemberError::SelfRemove,
    );

    // a second owner lets the first step down
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        steward,
        CordRole::Owner
    ))
    .expect("second owner");
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        owner,
        CordRole::Member
    ))
    .expect("step down");
    assert_eq!(
        roster(pool, cord.id).await,
        vec![
            (steward, CordRole::Owner),
            (member, CordRole::Steward),
            // members of one role sort by username
            (other, CordRole::Member),
            (owner, CordRole::Member),
        ]
    );
    // the one who stepped down has no owner power left, under the lock
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            owner,
            owner,
            CordRole::Owner
        )),
        CordMemberError::Forbidden,
    );
    // `steward` is now the only owner
}

async fn scenario_remove(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        owner,
        steward,
        member,
        other,
        stranger,
    } = porch.clone();
    // the last-owner scenario made `steward` the only owner, `member` a steward
    let (new_owner, new_steward) = (steward, member);
    // a steward removes plain members only
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_remove(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            new_steward,
            new_owner
        )),
        CordMemberError::Forbidden,
    );
    // nobody removes themself, whatever their role
    for caller in [new_owner, new_steward, other] {
        assert_refused!(
            in_tx!(pool, |tx| query_cord_member_remove(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord.id,
                caller,
                caller
            )),
            CordMemberError::SelfRemove,
        );
    }
    // a member removes no one
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_remove(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            other,
            owner
        )),
        CordMemberError::Forbidden,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_remove(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            new_steward,
            stranger
        )),
        CordMemberError::MemberNotFound,
    );
    let change = in_tx!(pool, |tx| query_cord_member_remove(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        new_steward,
        other
    ))
    .expect("steward removes a member");
    assert_eq!(change.revoked.len(), 1);
    assert_eq!(
        revoke_reasons(pool, cord.id, other).await.last().unwrap(),
        CORD_REVOKE_REASON_REMOVE
    );
    // the owner removes a steward
    in_tx!(pool, |tx| query_cord_member_remove(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        new_owner,
        new_steward
    ))
    .expect("owner removes a steward");
    assert_eq!(
        roster(pool, cord.id).await,
        vec![(new_owner, CordRole::Owner), (owner, CordRole::Member)]
    );
    // a removed member is out: they can't act on the cord
    assert_refused!(
        in_tx!(pool, |tx| query_cord_leave(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            other
        )),
        CordMemberError::CordNotFound,
    );
}

async fn scenario_leave(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        owner,
        steward,
        ..
    } = porch.clone();
    let new_owner = steward;
    in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner
    ))
    .expect("a member leaves");
    assert_eq!(
        revoke_reasons(pool, cord.id, owner).await.last().unwrap(),
        CORD_REVOKE_REASON_LEAVE
    );
    assert_eq!(
        roster(pool, cord.id).await,
        vec![(new_owner, CordRole::Owner)]
    );
}

async fn scenario_soft_deleted_actors_arent_members(pool: &Pool, porch: &Porch) {
    let Porch {
        cord,
        steward,
        stranger,
        ..
    } = porch.clone();
    let new_owner = steward;
    add_member(pool, cord.id, stranger, CordRole::Owner).await;
    {
        let client = pool.get().await.expect("pool.get");
        client
            .execute(
                "UPDATE actor SET deleted_at = NOW() WHERE id = $1",
                &[&stranger],
            )
            .await
            .expect("soft-delete");
    }
    assert_eq!(
        roster(pool, cord.id).await,
        vec![(new_owner, CordRole::Owner)]
    );
    // so a soft-deleted owner doesn't count toward keeping the cord owned
    assert_refused!(
        in_tx!(pool, |tx| query_cord_leave(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            new_owner
        )),
        CordMemberError::LastOwner,
    );
    assert_refused!(
        in_tx!(pool, |tx| query_cord_member_role_set(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            new_owner,
            stranger,
            CordRole::Member
        )),
        CordMemberError::MemberNotFound,
    );
}

/// Two owners leave at once: one stays.
async fn scenario_two_owners_leaving_at_once(pool: &Pool) {
    let a = seed_actor(pool, "race_a").await;
    let b = seed_actor(pool, "race_b").await;
    let raced = create_cord(pool, "the stoop", a).await;
    add_member(pool, raced.id, b, CordRole::Owner).await;
    for _ in 0..5 {
        let leave = |actor: Uuid| {
            let pool = pool.clone();
            let cord_id = raced.id;
            tokio::spawn(async move {
                let mut client = pool.get().await.expect("pool.get");
                let tx = client.transaction().await.expect("begin");
                let result =
                    query_cord_leave(&tx, &cord_offer_check(&ActionDb::Tx(&tx)), cord_id, actor)
                        .await;
                // hold the lock a moment so the other leave has to wait on it
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                if result.is_ok() {
                    tx.commit().await.expect("commit");
                } else {
                    tx.rollback().await.expect("rollback");
                }
                result.map(|_| ())
            })
        };
        let (ra, rb) = tokio::join!(leave(a), leave(b));
        let (ra, rb) = (ra.expect("join"), rb.expect("join"));
        let left: Vec<bool> = vec![ra.is_ok(), rb.is_ok()];
        assert_eq!(
            left.iter().filter(|ok| **ok).count(),
            1,
            "exactly one owner leaves: {ra:?} {rb:?}"
        );
        let refused = if ra.is_ok() { rb } else { ra };
        assert!(
            matches!(refused, Err(CordMemberError::LastOwner)),
            "{refused:?}"
        );
        let remaining = roster(pool, raced.id).await;
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].1, CordRole::Owner);
        // put the one who left back for the next round
        let gone = if remaining[0].0 == a { b } else { a };
        add_member(pool, raced.id, gone, CordRole::Owner).await;
    }
}

/// Rename and invite create and revoke gate on `query_cord_manager_role`,
/// which reads the database in the action's transaction; the request's
/// role-grant snapshot, taken before it, can still show a lost role.
/// Returns the cord it made and its owner.
async fn scenario_the_unlocked_verbs_read_the_role_afresh(
    pool: &Pool,
    stranger: Uuid,
) -> (CordRow, Uuid) {
    let host = seed_actor(pool, "host").await;
    let deputy = seed_actor(pool, "deputy").await;
    let shed = create_cord(pool, "the shed", host).await;
    add_member(pool, shed.id, deputy, CordRole::Steward).await;
    let snapshot = || async {
        let client = pool.get().await.expect("pool.get");
        fuz_auth::actor_queries::query_role_grant_find_active_for_actor(&client, &deputy)
            .await
            .expect("grants")
    };
    let manager_role = || async {
        let client = pool.get().await.expect("pool.get");
        query_cord_manager_role(&client, shed.id, deputy).await
    };
    assert!(matches!(manager_role().await, Ok(CordRole::Steward)));
    assert!(matches!(
        {
            let client = pool.get().await.expect("pool.get");
            query_cord_manager_role(&client, shed.id, host).await
        },
        Ok(CordRole::Owner)
    ));
    assert!(matches!(
        {
            let client = pool.get().await.expect("pool.get");
            query_cord_manager_role(&client, shed.id, stranger).await
        },
        Err(CordMemberError::CordNotFound)
    ));
    // demoted: the stale snapshot still says steward, the fresh read refuses
    let stale = snapshot().await;
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        shed.id,
        host,
        deputy,
        CordRole::Member
    ))
    .expect("demote");
    assert_eq!(cord_role_in(&stale, shed.id), Some(CordRole::Steward));
    assert!(matches!(
        manager_role().await,
        Err(CordMemberError::Forbidden)
    ));
    // removed: the stale snapshot still says member, the fresh read masks
    let stale = snapshot().await;
    in_tx!(pool, |tx| query_cord_member_remove(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        shed.id,
        host,
        deputy
    ))
    .expect("remove");
    assert_eq!(cord_role_in(&stale, shed.id), Some(CordRole::Member));
    assert!(matches!(
        manager_role().await,
        Err(CordMemberError::CordNotFound)
    ));
    (shed, host)
}

/// The three writers take the cord's lock (accept after the link's), so
/// whatever order they land in, the actor ends with at most one cord role
/// and nobody deadlocks.
async fn scenario_accept_remove_and_role_set_race(pool: &Pool, shed: &CordRow, host: Uuid) {
    let (token, _) = mint(pool, shed.id, host, None, None, false).await;
    let token_hash = hash_cord_invite_token(&token);
    for round in 0..8_u64 {
        let target = seed_actor(pool, &format!("contested_{round}")).await;
        add_member(pool, shed.id, target, CordRole::Member).await;
        // stagger the starts differently each round to vary the interleaving
        let delay = |slot: u64| std::time::Duration::from_millis(((round + slot) % 3) * 5);
        let run = |slot: u64, op: u8| {
            let pool = pool.clone();
            let token_hash = token_hash.clone();
            let cord_id = shed.id;
            let start = delay(slot);
            tokio::spawn(async move {
                tokio::time::sleep(start).await;
                let mut client = pool.get().await.expect("pool.get");
                let tx = client.transaction().await.expect("begin");
                let result: Result<&'static str, String> = match op {
                    0 => match query_cord_invite_accept(&tx, &token_hash, target).await {
                        Ok(a) if a.role_grant_id.is_some() => Ok("joined"),
                        Ok(_) => Ok("already in"),
                        Err(e @ CordInviteError::Db(_)) => Err(format!("{e:?}")),
                        Err(e) => Err(format!("unexpected: {e:?}")),
                    },
                    1 => match query_cord_member_remove(
                        &tx,
                        &cord_offer_check(&ActionDb::Tx(&tx)),
                        cord_id,
                        host,
                        target,
                    )
                    .await
                    {
                        Ok(_) => Ok("removed"),
                        Err(CordMemberError::MemberNotFound) => Ok("not in"),
                        Err(e) => Err(format!("{e:?}")),
                    },
                    _ => match query_cord_member_role_set(
                        &tx,
                        &cord_offer_check(&ActionDb::Tx(&tx)),
                        cord_id,
                        host,
                        target,
                        CordRole::Steward,
                    )
                    .await
                    {
                        Ok(_) => Ok("promoted"),
                        Err(CordMemberError::MemberNotFound) => Ok("not in"),
                        Err(e) => Err(format!("{e:?}")),
                    },
                };
                // hold the locks a moment so the others queue on them
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                if result.is_ok() {
                    tx.commit().await.expect("commit");
                } else {
                    tx.rollback().await.expect("rollback");
                }
                result
            })
        };
        let all = async { tokio::join!(run(0, 0), run(1, 1), run(2, 2)) };
        let (accepted, removed, promoted) =
            tokio::time::timeout(std::time::Duration::from_secs(10), all)
                .await
                .expect("no hang: every writer finishes");
        let outcome = [
            accepted.expect("join").expect("accept"),
            removed.expect("join").expect("remove"),
            promoted.expect("join").expect("role set"),
        ];
        // one role per (actor, cord), and the roster agrees with the grants
        let grants: Vec<String> = active_grants(pool, shed.id)
            .await
            .into_iter()
            .filter(|(actor, _)| *actor == target)
            .map(|(_, role)| role)
            .collect();
        assert!(
            grants.len() <= 1,
            "round {round}: {outcome:?} left {grants:?}"
        );
        let listed: Vec<CordRole> = roster(pool, shed.id)
            .await
            .into_iter()
            .filter(|(actor, _)| *actor == target)
            .map(|(_, role)| role)
            .collect();
        assert_eq!(
            listed.iter().map(|r| r.as_str()).collect::<Vec<_>>(),
            grants.iter().map(String::as_str).collect::<Vec<_>>(),
            "round {round}: {outcome:?}"
        );
        // the end state follows from the order the writers landed in: the
        // removal, if it found the actor, took them out; only an accept
        // landing after it can put them back (a role change after the
        // removal finds no one), as a member, or as a steward when the role
        // change landed after that accept
        match outcome {
            // out for good: a join lands after the removal, so it would leave
            // them in
            [a, "removed", _] if grants.is_empty() => assert_eq!(
                a, "already in",
                "round {round}: joined yet left out: {outcome:?}"
            ),
            [_, "removed", _] => {
                assert_eq!(
                    outcome[0], "joined",
                    "round {round}: back in with nothing to bring them back: {outcome:?}"
                );
                let steward_ok = outcome[2] == "promoted" && grants == ["cord_steward"];
                assert!(
                    grants == ["cord_member"] || steward_ok,
                    "round {round}: {outcome:?} left {grants:?}"
                );
            }
            [_, "not in", _] => panic!("round {round}: the removal missed a member: {outcome:?}"),
            _ => unreachable!(),
        }
    }
}

/// A remove racing a purge of the member it removes, who renamed the cord, on
/// real row locks: the remove holds the cord's row and waits on the member's
/// account row, which the purge holds from its first statements. The cord's
/// row names no actor, so the purge's cascade never writes it: the purge
/// commits, then the remove, the member already gone.
async fn scenario_a_purge_of_a_renamer_mid_remove(pool: &Pool) {
    let host = seed_actor(pool, "renamed_host").await;
    let cord = create_cord(pool, "the renamed shed", host).await;
    let renamer = seed_actor(pool, "renamer").await;
    add_member(pool, cord.id, renamer, CordRole::Steward).await;
    in_tx!(pool, |tx| query_cord_rename(
        &tx,
        cord.id,
        "the shed, renamed",
    ))
    .expect("rename")
    .expect("the cord exists");
    let renamer_account: Uuid = {
        let client = pool.get().await.expect("pool.get");
        client
            .query_one("SELECT account_id FROM actor WHERE id = $1", &[&renamer])
            .await
            .expect("the actor")
            .get(0)
    };

    // the purge's lock and the target's account row, held open
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    query_account_purge_advisory_lock(&purge)
        .await
        .expect("the purge lock");
    assert!(
        query_account_lock_for_purge(&purge, &renamer_account)
            .await
            .expect("lock the target for purge")
    );

    let removing = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_remove(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                host,
                renamer
            ))
        }
    });
    until_blocked_by(
        pool,
        purge_pid,
        "the remove holds the cord and waits on the renamer's account",
    )
    .await;

    let purged = match purge_account_steps(&purge, renamer, renamer_account).await {
        Ok(()) => purge.commit().await,
        Err(e) => Err(e),
    };
    let removed = removing.await.expect("the remove task");
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    assert!(removed.is_ok(), "the remove commits: {removed:?}");
    assert_eq!(roster(pool, cord.id).await, vec![(host, CordRole::Owner)]);
}

/// Take `sql`'s row lock with `NOWAIT` in a transaction of its own, rolled
/// back: `Err` when another transaction holds a conflicting lock.
async fn try_row_lock(pool: &Pool, sql: &str, id: Uuid) -> Result<(), String> {
    let mut client = pool.get().await.expect("pool.get");
    let tx = client.transaction().await.expect("begin");
    let result = tx
        .query(sql, &[&id])
        .await
        .map(|_| ())
        .map_err(|e| format!("{e:?}"));
    tx.rollback().await.expect("rollback");
    result
}

const CORD_ROW_PROBE: &str = "SELECT 1 FROM cell WHERE id = $1 FOR NO KEY UPDATE NOWAIT";
const LINK_ROW_PROBE: &str = "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE NOWAIT";
// the purge's lock, which conflicts with accept's `FOR KEY SHARE`
const ACCOUNT_ROW_PROBE: &str = "SELECT 1 FROM account WHERE id = $1 FOR UPDATE NOWAIT";

/// With the cord's scope lock held exclusive, as a teardown of the cord
/// would hold it while it revokes the cord's grants and then reaches the
/// cord's row, a role set and an accept wait on that lock before taking any
/// row: the cord's row (and accept's link and minter account) stay free to
/// another transaction, so the teardown could take them. Released, both
/// complete.
async fn scenario_the_scope_lock_comes_first(pool: &Pool) {
    let host = seed_actor(pool, "scope_host").await;
    let target = seed_actor(pool, "scope_target").await;
    let joiner = seed_actor(pool, "scope_joiner").await;
    let cord = create_cord(pool, "the scope lock", host).await;
    add_member(pool, cord.id, target, CordRole::Member).await;
    let (token, invite_id) = mint(pool, cord.id, host, None, None, false).await;
    let host_account: Uuid = {
        let client = pool.get().await.expect("pool.get");
        client
            .query_one("SELECT account_id FROM actor WHERE id = $1", &[&host])
            .await
            .expect("the actor")
            .get(0)
    };
    // the teardown's first statement, held open
    let mut teardown_client = pool.get().await.expect("pool.get");
    let teardown = teardown_client.transaction().await.expect("begin");
    query_scope_lock_exclusive(&teardown, cord.id)
        .await
        .expect("the scope lock, exclusive");

    let setting = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_role_set(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                host,
                target,
                CordRole::Steward
            ))
        }
    });
    let accepting = tokio::spawn({
        let pool = pool.clone();
        let token_hash = hash_cord_invite_token(&token);
        async move {
            in_tx!(pool, |tx| query_cord_invite_accept(
                &tx,
                &token_hash,
                joiner
            ))
        }
    });
    // both wait on the teardown, so two waiters in the test's database
    until_lock_waiters(
        pool,
        2,
        "the role set and the accept wait on the scope lock",
    )
    .await;
    assert!(!setting.is_finished() && !accepting.is_finished());

    // neither holds a row while it waits
    let cord_row = try_row_lock(pool, CORD_ROW_PROBE, cord.id).await;
    let link_row = try_row_lock(pool, LINK_ROW_PROBE, invite_id).await;
    let account_row = try_row_lock(pool, ACCOUNT_ROW_PROBE, host_account).await;

    teardown.commit().await.expect("release the scope lock");
    let set = setting.await.expect("the role set task");
    let accepted = accepting.await.expect("the accept task");
    assert!(
        cord_row.is_ok(),
        "the cord's row is free while they wait: {cord_row:?}"
    );
    assert!(
        link_row.is_ok(),
        "the link's row is free while accept waits: {link_row:?}"
    );
    assert!(
        account_row.is_ok(),
        "the minter's account is free while accept waits: {account_row:?}"
    );
    assert!(set.is_ok(), "the role set completes: {set:?}");
    assert!(
        accepted.as_ref().is_ok_and(|a| a.role_grant_id.is_some()),
        "the accept joins: {accepted:?}"
    );
    let mut members = roster(pool, cord.id).await;
    members.sort();
    let mut expected = vec![
        (host, CordRole::Owner),
        (target, CordRole::Steward),
        (joiner, CordRole::Member),
    ];
    expected.sort();
    assert_eq!(members, expected);
}

/// A ban of an account with several actors removes every one of them, and
/// refuses each at accept; remove's tiers hold against each actor and a
/// former member's last role; and nobody bans another actor of their own
/// account.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bans_reach_every_actor_and_keep_the_tiers() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "tier_owner").await;
    let (steward_account, steward) = fuz_testing::seed_account_actor(&pool, "tier_steward").await;
    let steward_alt =
        fuz_testing::seed_extra_actor(&pool, steward_account, "tier steward alt").await;
    let (two_account, first) = fuz_testing::seed_account_actor(&pool, "tier_two").await;
    let second = fuz_testing::seed_extra_actor(&pool, two_account, "tier two second").await;
    let (mixed_account, plain) = fuz_testing::seed_account_actor(&pool, "tier_mixed").await;
    let mixed_steward =
        fuz_testing::seed_extra_actor(&pool, mixed_account, "tier mixed steward").await;
    let former_steward = seed_actor(&pool, "tier_former_steward").await;
    let former_member = seed_actor(&pool, "tier_former_member").await;
    let cord = create_cord(&pool, "the field", owner).await;
    add_member(&pool, cord.id, steward, CordRole::Steward).await;
    add_member(&pool, cord.id, steward_alt, CordRole::Member).await;
    add_member(&pool, cord.id, first, CordRole::Member).await;
    add_member(&pool, cord.id, second, CordRole::Member).await;
    add_member(&pool, cord.id, plain, CordRole::Member).await;
    add_member(&pool, cord.id, mixed_steward, CordRole::Steward).await;
    add_member(&pool, cord.id, former_steward, CordRole::Steward).await;
    add_member(&pool, cord.id, former_member, CordRole::Member).await;
    for leaving in [former_steward, former_member] {
        in_tx!(pool, |tx| query_cord_leave(
            &tx,
            &cord_offer_check(&ActionDb::Tx(&tx)),
            cord.id,
            leaving
        ))
        .expect("leave");
    }
    let (link, _) = mint(&pool, cord.id, owner, None, None, false).await;
    let ban = |caller: Uuid, target: Uuid| {
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_ban(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                caller,
                target
            ))
        }
    };

    // every actor of the account goes, and each is refused at accept
    let banned = ban(steward, first).await.expect("ban");
    let mut removed: Vec<Uuid> = banned.removed.iter().map(|c| c.member.actor_id).collect();
    removed.sort();
    let mut both = vec![first, second];
    both.sort();
    assert_eq!(removed, both);
    assert_eq!(banned.ban.banned_as, CordRole::Steward);
    for actor in [first, second] {
        assert_refused!(
            in_tx!(pool, |tx| query_cord_invite_accept(
                &tx,
                &hash_cord_invite_token(&link),
                actor
            )),
            CordInviteError::Banned
        );
    }
    // a steward bans no account with a steward among its actors
    assert_refused!(ban(steward, plain).await, CordMemberError::Forbidden);
    // nor a former steward, judged by the role they last held; a former
    // plain member is theirs to ban
    assert_refused!(
        ban(steward, former_steward).await,
        CordMemberError::Forbidden
    );
    let banned = ban(steward, former_member)
        .await
        .expect("ban a former member");
    assert!(banned.created && banned.removed.is_empty());
    // nobody bans another actor of their own account
    assert_refused!(ban(steward, steward_alt).await, CordMemberError::SelfBan);
    // an owner bans the former steward, and lifts the steward's ban; the steward
    // lifts only steward bans
    ban(owner, former_steward)
        .await
        .expect("an owner bans a former steward");
    assert_refused!(
        in_tx!(pool, |tx| query_cord_ban_lift(
            &tx,
            cord.id,
            steward,
            former_steward
        )),
        CordMemberError::Forbidden
    );
    assert!(
        in_tx!(pool, |tx| query_cord_ban_lift(
            &tx,
            cord.id,
            steward,
            former_member
        ))
        .expect("lift")
    );
    // lifting by the second actor's id lifts the account's ban
    assert!(in_tx!(pool, |tx| query_cord_ban_lift(&tx, cord.id, owner, second)).expect("lift"));

    // tiers account-wide: a plain actor whose sibling last held steward (and
    // left) is no steward's to ban
    let (sib_account, sib_plain) = fuz_testing::seed_account_actor(&pool, "tier_sib").await;
    let sib_steward = fuz_testing::seed_extra_actor(&pool, sib_account, "tier sib steward").await;
    add_member(&pool, cord.id, sib_plain, CordRole::Member).await;
    add_member(&pool, cord.id, sib_steward, CordRole::Steward).await;
    in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        sib_steward
    ))
    .expect("leave");
    assert_refused!(ban(steward, sib_plain).await, CordMemberError::Forbidden);

    // an owner stepped down to member who then left is judged by the
    // member role they last held
    let stepped = seed_actor(&pool, "tier_stepped").await;
    add_member(&pool, cord.id, stepped, CordRole::Owner).await;
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        stepped,
        CordRole::Member
    ))
    .expect("step down");
    in_tx!(pool, |tx| query_cord_leave(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        stepped
    ))
    .expect("leave");
    let banned = ban(steward, stepped)
        .await
        .expect("a steward bans a former member");
    assert_eq!(banned.ban.banned_as, CordRole::Steward);
}

/// The former members: everyone whose account held a cord role and holds
/// none now, by their newest grant's role, the most recent leaver first; not
/// an account still in the cord by another actor, a banned one (until the
/// ban lifts), one back in, a soft-deleted one, or a stranger.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_former_members_are_who_left() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "former_owner").await;
    let left = seed_actor(&pool, "former_left").await;
    let removed = seed_actor(&pool, "former_removed").await;
    let stepped = seed_actor(&pool, "former_stepped").await;
    let stays = seed_actor(&pool, "former_stays").await;
    let (two_account, gone_actor) = fuz_testing::seed_account_actor(&pool, "former_two").await;
    let kept_actor = fuz_testing::seed_extra_actor(&pool, two_account, "former two kept").await;
    let banned = seed_actor(&pool, "former_banned").await;
    let back = seed_actor(&pool, "former_back").await;
    let (deleted_account, deleted) = fuz_testing::seed_account_actor(&pool, "former_deleted").await;
    let _stranger = seed_actor(&pool, "former_stranger").await;
    let cord = create_cord(&pool, "the landing", owner).await;
    for (actor, role) in [
        (left, CordRole::Member),
        (removed, CordRole::Steward),
        (stepped, CordRole::Owner),
        (stays, CordRole::Member),
        (gone_actor, CordRole::Member),
        (kept_actor, CordRole::Member),
        (banned, CordRole::Member),
        (back, CordRole::Member),
        (deleted, CordRole::Member),
    ] {
        add_member(&pool, cord.id, actor, role).await;
    }
    let leave = |actor: Uuid| {
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_leave(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                actor
            ))
            .expect("leave");
        }
    };
    in_tx!(pool, |tx| query_cord_member_role_set(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        stepped,
        CordRole::Member
    ))
    .expect("step down");
    for actor in [left, stepped, gone_actor, banned, back, deleted] {
        leave(actor).await;
    }
    in_tx!(pool, |tx| query_cord_member_remove(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        removed
    ))
    .expect("remove");
    in_tx!(pool, |tx| query_cord_member_ban(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        banned
    ))
    .expect("ban a former member");
    add_member(&pool, cord.id, back, CordRole::Member).await;
    pool.get()
        .await
        .expect("pool.get")
        .execute(
            "UPDATE account SET deleted_at = NOW() WHERE id = $1",
            &[&deleted_account],
        )
        .await
        .expect("soft-delete");

    let former = |limit: u32| {
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            let client = pool.get().await.expect("pool.get");
            query_cord_former_members(&client, cord_id, limit)
                .await
                .expect("former members")
                .iter()
                .map(|f| (f.actor_id, f.role))
                .collect::<Vec<_>>()
        }
    };
    // the removal came last, so it leads; a stepped-down owner who left is
    // a former plain member
    let listed = former(100).await;
    assert_eq!(listed.first(), Some(&(removed, CordRole::Steward)));
    let mut rest = listed[1..].to_vec();
    rest.sort();
    let mut expected = vec![(left, CordRole::Member), (stepped, CordRole::Member)];
    expected.sort();
    assert_eq!(rest, expected);
    assert_eq!(former(1).await, [(removed, CordRole::Steward)]);
    // lifting the ban lists them again
    assert!(in_tx!(pool, |tx| query_cord_ban_lift(&tx, cord.id, owner, banned)).expect("lift"));
    assert!(former(100).await.contains(&(banned, CordRole::Member)));
}

/// A soft-deleted account's live cord grants are revoked by a ban too, so
/// an undelete brings nobody back into the cord.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_ban_reaches_a_soft_deleted_account() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "dormant_owner").await;
    let (account, target) = fuz_testing::seed_account_actor(&pool, "dormant_target").await;
    let cord = create_cord(&pool, "the cellar", owner).await;
    add_member(&pool, cord.id, target, CordRole::Steward).await;
    let soft_delete = |deleted: bool| {
        let pool = pool.clone();
        async move {
            let client = pool.get().await.expect("pool.get");
            client
                .execute(
                    if deleted {
                        "UPDATE account SET deleted_at = NOW() WHERE id = $1"
                    } else {
                        "UPDATE account SET deleted_at = NULL WHERE id = $1"
                    },
                    &[&account],
                )
                .await
                .expect("soft-delete");
        }
    };
    soft_delete(true).await;
    assert!(
        !roster(&pool, cord.id)
            .await
            .iter()
            .any(|(a, _)| *a == target)
    );
    let banned = in_tx!(pool, |tx| query_cord_member_ban(
        &tx,
        &cord_offer_check(&ActionDb::Tx(&tx)),
        cord.id,
        owner,
        target
    ))
    .expect("ban the soft-deleted steward");
    assert!(banned.removed.is_empty(), "not a live member");
    assert_eq!(banned.dormant.len(), 1);
    assert_eq!(banned.dormant[0].revoked.role, CordRole::Steward);
    soft_delete(false).await;
    assert!(
        !roster(&pool, cord.id)
            .await
            .iter()
            .any(|(a, _)| *a == target),
        "the undelete brings them back into nothing"
    );
    assert_eq!(
        revoke_reasons(&pool, cord.id, target).await,
        [CORD_REVOKE_REASON_BAN]
    );
}

/// A ban of a current member racing a purge of their account, on real row
/// locks: the ban resolves the account, then key-share-locks it before any
/// revoke, so it waits on the purge's `FOR UPDATE` holding only the cord and
/// then finds the account gone, rather than meeting the purge's cascade
/// over the grants it would revoke.
async fn scenario_a_ban_waits_out_a_purge_of_its_target(pool: &Pool) {
    let owner = seed_actor(pool, "purge_race_owner").await;
    let (account, target) = fuz_testing::seed_account_actor(pool, "purge_race_target").await;
    let cord = create_cord(pool, "purge race", owner).await;
    add_member(pool, cord.id, target, CordRole::Member).await;

    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    query_account_purge_advisory_lock(&purge)
        .await
        .expect("the purge lock");
    assert!(
        query_account_lock_for_purge(&purge, &account)
            .await
            .expect("lock for purge")
    );
    let banning = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_ban(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                owner,
                target
            ))
        }
    });
    until_blocked_by(pool, purge_pid, "the ban waits on the target's account").await;
    let purged = match purge_account_steps(&purge, target, account).await {
        Ok(()) => purge.commit().await,
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let banned = banning.await.expect("the ban task");
    assert_refused!(banned, CordMemberError::MemberNotFound);
}

/// A purge of a ban's target racing the ban the other way round: the ban
/// holds the target's account (its key share, then its grant revoke's
/// `FOR NO KEY UPDATE`) and waits on a held link while ending the target's
/// links, and the purge's `FOR UPDATE` waits on the ban, so the ban commits
/// and then the purge does, with no deadlock.
async fn scenario_a_purge_waits_out_a_ban_of_its_target(pool: &Pool) {
    let owner = seed_actor(pool, "ban_then_purge_owner").await;
    let (account, target) = fuz_testing::seed_account_actor(pool, "ban_then_purge_target").await;
    let cord = create_cord(pool, "ban then purge", owner).await;
    add_member(pool, cord.id, target, CordRole::Steward).await;
    let (_, link_id) = mint(pool, cord.id, target, None, None, false).await;

    let mut stall_client = pool.get().await.expect("pool.get");
    let stall = stall_client.transaction().await.expect("begin");
    let stall_pid = backend_pid(&stall).await;
    stall
        .execute(
            "SELECT 1 FROM cord_invite WHERE id = $1 FOR NO KEY UPDATE",
            &[&link_id],
        )
        .await
        .expect("hold the target's link");
    let banning = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move {
            in_tx!(pool, |tx| query_cord_member_ban(
                &tx,
                &cord_offer_check(&ActionDb::Tx(&tx)),
                cord_id,
                owner,
                target
            ))
        }
    });
    until_blocked_by(
        pool,
        stall_pid,
        "the ban waits at the link, holding the account",
    )
    .await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move {
            let mut client = pool.get().await.expect("pool.get");
            let tx = client.transaction().await?;
            query_account_purge_advisory_lock(&tx).await?;
            purge_account_steps(&tx, target, account).await?;
            tx.commit().await
        }
    });
    until_lock_waiters(pool, 2, "the purge waits on the ban").await;
    stall.rollback().await.expect("release the stall");
    let banned = banning.await.expect("the ban task");
    let purged = purging.await.expect("the purge task");
    let banned = banned.unwrap_or_else(|e| panic!("the ban commits first: {e:?}"));
    assert!(banned.created);
    assert!(purged.is_ok(), "the purge then commits: {purged:?}");
    let client = pool.get().await.expect("pool.get");
    assert!(
        !query_cord_banned(&client, cord.id, target)
            .await
            .expect("read"),
        "the purge took the ban with the account"
    );
}

/// A [`fuz_auth::NotificationSender`] that records every frame it sends.
#[derive(Default)]
struct RecordingSender(std::sync::Mutex<Vec<(Uuid, serde_json::Value)>>);

impl fuz_auth::NotificationSender for RecordingSender {
    fn send_to_account(&self, account_id: Uuid, message: &str) -> usize {
        let frame = serde_json::from_str(message).expect("a notification frame is JSON");
        self.0.lock().unwrap().push((account_id, frame));
        1
    }
}

/// A removal's grant revoke ends the pending offers it stood behind — one made
/// to the member of the revoked role at the cord, and one the member made that
/// its remaining grants don't authorize — and the verb reports each as the
/// spine's revokes do: a `role_grant_offer_supersede` row with the revoked
/// grant as `cause_id`, and both parties told.
#[tokio::test]
async fn a_removal_reports_the_offers_its_revoke_superseded() {
    use std::sync::Arc;

    use fuz_auth::role_grant_offer_queries::{
        CreateRoleGrantOfferInput, default_expiry_from_now, query_role_grant_offer_create,
    };
    use fuz_testing::{assert_rpc_ok, dispatch_options, perform_as, seed_account_actor};
    use serde_json::json;

    let pool = DB.open().await;
    let (owner_account, owner) = seed_account_actor(&pool, "offers_owner").await;
    let (member_account, member) = seed_account_actor(&pool, "offers_member").await;
    let (recipient_account, _) = seed_account_actor(&pool, "offers_recipient").await;
    let cord = create_cord(&pool, "the offers", owner).await;
    add_member(&pool, cord.id, member, CordRole::Member).await;
    let grant: Uuid = {
        let client = pool.get().await.expect("pool.get");
        client
            .query_one(
                "SELECT id FROM role_grant WHERE actor_id = $1 AND scope_id = $2",
                &[&member, &cord.id],
            )
            .await
            .expect("the member's grant")
            .get(0)
    };
    let offer = |from: Uuid, to: Uuid| {
        let pool = &pool;
        let cord_id = cord.id;
        async move {
            let client = pool.get().await.expect("pool.get");
            query_role_grant_offer_create(
                &client,
                CreateRoleGrantOfferInput {
                    from_actor_id: from,
                    to_account_id: to,
                    to_actor_id: None,
                    role: CORD_MEMBER.to_owned(),
                    scope_kind: Some(CORD_SCOPE_KIND.to_owned()),
                    scope_id: Some(cord_id),
                    message: None,
                    expires_at: default_expiry_from_now(),
                },
            )
            .await
            .expect("a direct offer")
            .id
        }
    };
    // to the member, of the role it holds at the cord; and by the member
    let incoming = offer(owner, member_account).await;
    let outgoing = offer(member, recipient_account).await;

    let sender = Arc::new(RecordingSender::default());
    let audit = Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default()));
    let options = fuz_actions::perform_action::PerformActionOptions {
        notification_sender: Arc::<RecordingSender>::clone(&sender),
        ..dispatch_options(
            &pool,
            cord_server::router::cord_server_action_specs(
                Arc::clone(&audit),
                Arc::new(fuz_auth::NoopConnectionCloser),
                None,
            ),
        )
    };
    assert_rpc_ok(
        perform_as(
            &options,
            "cord_member_remove",
            json!({ "cord_id": cord.id, "actor_id": member }),
            owner_account,
            fuz_auth::CredentialType::Session,
        )
        .await,
    );
    options.audit.drain_inflight().await;
    audit.drain_inflight().await;

    let client = pool.get().await.expect("pool.get");
    for offer_id in [incoming, outgoing] {
        let superseded: bool = client
            .query_one(
                "SELECT superseded_at IS NOT NULL FROM role_grant_offer WHERE id = $1",
                &[&offer_id],
            )
            .await
            .expect("the offer")
            .get(0);
        assert!(superseded, "{offer_id} is superseded");
        let metadata: serde_json::Value = serde_json::from_str(
            client
                .query_one(
                    "SELECT metadata::text FROM audit_log \
                     WHERE event_type = 'role_grant_offer_supersede' AND metadata->>'offer_id' = $1",
                    &[&offer_id.to_string()],
                )
                .await
                .expect("one supersede row")
                .get::<_, &str>(0),
        )
        .expect("metadata is JSON");
        assert_eq!(metadata["reason"], json!("role_grant_revoked"));
        assert_eq!(metadata["cause_id"], json!(grant.to_string()));
    }
    let mut told: Vec<(Uuid, String)> = sender
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, frame)| frame["method"] == json!("role_grant_offer_supersede"))
        .map(|(account, frame)| {
            assert_eq!(frame["params"]["reason"], json!("role_grant_revoked"));
            assert_eq!(frame["params"]["cause_id"], json!(grant));
            (
                *account,
                frame["params"]["offer"]["id"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    told.sort();
    let mut expected = vec![
        (owner_account, incoming.to_string()),
        (member_account, incoming.to_string()),
        (member_account, outgoing.to_string()),
        (recipient_account, outgoing.to_string()),
    ];
    expected.sort();
    assert_eq!(told, expected, "both parties of each offer are told");
}
