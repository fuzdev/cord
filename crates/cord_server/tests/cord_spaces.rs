//! Database tests for a cord's spaces (`cord_server::cord_space_queries`).
//!
//! What only the database can show: a space is a private child cell of its
//! cord with no `created_by` and the cord's role-shaped grants stamped on it,
//! which the spine's own visibility query agrees with; the list is the cord's
//! live spaces, oldest first; owners and stewards manage spaces and plain
//! members don't, by the role as the database has it, not a stale snapshot,
//! and a create queued behind a demotion on the cord lock honors it;
//! anyone outside the cord (an instance steward included) gets
//! `CordNotFound` before any space is looked up, and a space under another
//! cord reads as missing; a deleted space is gone from the list and from
//! every verb; and the cap on live spaces holds, under concurrent creates
//! too. A restricted space is its list's and its managers' alone, through
//! every read and verb; its list's writes are audited; someone added, or
//! promoted past it, starts read through its newest message; removals drop
//! the list rows; a demoted steward keeps only the spaces they're listed on;
//! and, on PostgreSQL, a listing and a purge of the listed wait each other
//! out, and opening a space waits out a purge of someone it opens it to,
//! leaving them out.
//!
//! The scenarios run in order from one test function, over a database of
//! their own (`common::DB`). The ones that observe a lock wait, which
//! only PostgreSQL shows, are a test of their own.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use axum::http::StatusCode;
use common::{DB, Remover, account_of, add_member, assert_refused, create_cord, seed_actor};
use cord_server::cord_authz::CordRole;
use cord_server::cord_member_queries::cord_offer_check;
use cord_server::cord_queries::{CORD_STAMPED_GRANTS, CordRow};
use cord_server::cord_space_queries::{
    CORD_SPACE_CELL_KIND, CORD_SPACE_COUNT_MAX, CordKindMounts, CordSpaceAudience, CordSpaceError,
    CordSpaceKind, CordSpaceRow, query_cord_space_create, query_cord_space_delete,
    query_cord_space_lock_for_visibility, query_cord_space_members_add, query_cord_space_rename,
    query_cord_spaces,
};
use fuz_auth::ROLE_ADMIN;
use fuz_auth::actor_queries::query_role_grant_find_active_for_actor;
use fuz_cell::cell_grant_queries::query_cell_grant_list_for_cell;
use fuz_cell::cell_queries::{CellListParams, query_cell_get, query_cell_list};
use fuz_cell::cell_view_sql::CellViewer;
use fuz_cell::{CellGrantLevel, CellVisibility};
use fuz_db::{ActionDb, Pool};
use fuz_testing::{backend_pid, grant_role, in_tx, until_blocked_by, until_lock_waiters_or};
use serde_json::{Value, json};
use uuid::Uuid;

async fn create(
    pool: &Pool,
    cord_id: Uuid,
    caller: Uuid,
    name: &str,
) -> Result<CordSpaceRow, CordSpaceError> {
    in_tx!(pool, |tx| query_cord_space_create(
        &tx,
        cord_id,
        caller,
        CordSpaceKind::Line,
        name,
        &CordSpaceAudience::Everyone
    ))
}

async fn rename(
    pool: &Pool,
    cord_id: Uuid,
    space_id: Uuid,
    caller: Uuid,
    name: &str,
) -> Result<CordSpaceRow, CordSpaceError> {
    in_tx!(pool, |tx| query_cord_space_rename(
        &tx,
        cord_id,
        space_id,
        caller,
        name,
        CordKindMounts::ALL
    ))
}

async fn delete(
    pool: &Pool,
    cord_id: Uuid,
    space_id: Uuid,
    caller: Uuid,
) -> Result<CordSpaceRow, CordSpaceError> {
    in_tx!(pool, |tx| query_cord_space_delete(
        &tx,
        cord_id,
        space_id,
        caller,
        CordKindMounts::ALL
    ))
}

async fn list(pool: &Pool, cord_id: Uuid) -> Vec<CordSpaceRow> {
    let client = pool.get().await.expect("pool.get");
    // every space these scenarios list is open, which the visibility
    // predicate admits for any reader; membership is the scenarios' own
    query_cord_spaces(&client, cord_id, Uuid::nil(), CordKindMounts::ALL)
        .await
        .expect("list")
}

async fn names(pool: &Pool, cord_id: Uuid) -> Vec<String> {
    list(pool, cord_id)
        .await
        .into_iter()
        .map(|s| s.name)
        .collect()
}

/// Whether the spine's visibility-filtered `cell_list` shows `cell_id` to an
/// actor holding their active role grants.
async fn cell_list_shows(pool: &Pool, actor_id: Uuid, cell_id: Uuid) -> bool {
    let client = pool.get().await.expect("pool.get");
    let grants = query_role_grant_find_active_for_actor(&client, &actor_id)
        .await
        .expect("grants");
    let ids = [cell_id];
    let params = CellListParams {
        ids: Some(&ids),
        viewer: CellViewer::for_actor(
            actor_id,
            grants.iter().map(|g| (g.role.as_str(), g.scope_id)),
        ),
        limit: 10,
        ..CellListParams::default()
    };
    !query_cell_list(&client, &params)
        .await
        .expect("cell_list")
        .is_empty()
}

/// The cord and the people in and around it.
#[derive(Debug, Clone)]
struct Den {
    cord: CordRow,
    owner: Uuid,
    steward: Uuid,
    member: Uuid,
    stranger: Uuid,
    instance_admin: Uuid,
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spaces_are_cord_cells_its_managers_shape() {
    let pool = DB.open().await;
    let den = seed_den(&pool).await;

    scenario_a_space_is_a_child_cell(&pool, &den).await;
    scenario_list_order(&pool, &den).await;
    scenario_roles(&pool, &den).await;
    scenario_outside_the_cord(&pool, &den).await;
    scenario_rename_keeps_the_rest(&pool, &den).await;
    scenario_delete(&pool, &den).await;
    scenario_the_role_is_read_afresh(&pool, &den).await;
    scenario_the_cap(&pool).await;
    scenario_concurrent_creates_at_the_cap(&pool).await;
}

/// The writes that queue on a lock, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity` and `pg_blocking_pids`"]
async fn space_writes_queue_on_their_locks() {
    let pool = DB.postgres_only().open().await;
    let den = seed_den(&pool).await;
    scenario_a_demotion_holding_the_lock(&pool).await;
    for write in [SpaceWrite::Rename, SpaceWrite::Delete] {
        scenario_a_purge_of_the_writer_mid_write(&pool, &den, write).await;
    }
    scenario_a_listing_waits_out_a_purge_of_the_listed(&pool, &den).await;
    scenario_a_purge_waits_out_a_listing(&pool, &den).await;
}

/// Lock and list `actor` on `space` in `tx`, as `cord_space_member_add`
/// does before its kind's step.
async fn list_on(
    tx: &deadpool_postgres::Transaction<'_>,
    den: &Den,
    space: Uuid,
    actor: Uuid,
) -> Result<(), CordSpaceError> {
    let locked = query_cord_space_lock_for_visibility(
        tx,
        den.cord.id,
        space,
        den.owner,
        &[actor],
        CordKindMounts::ALL,
    )
    .await?;
    query_cord_space_members_add(tx, &locked, &[actor]).await?;
    Ok(())
}

/// A purge of a member holding their account: the listing waits at the
/// account, after the cord's row and before the space's, then finds them
/// gone (`MemberNotFound`), writing nothing.
async fn scenario_a_listing_waits_out_a_purge_of_the_listed(pool: &Pool, den: &Den) {
    let victim = seed_actor(pool, "listed_then_purged").await;
    add_member(pool, den.cord.id, victim, CordRole::Member).await;
    let space = create(pool, den.cord.id, den.owner, "the snug")
        .await
        .expect("create")
        .id;
    let account = account_of(pool, victim).await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's lock");
    remover.cascade(&purge, account).await.expect("the cascade");
    let listing = tokio::spawn({
        let pool = pool.clone();
        let den = den.clone();
        async move { in_tx!(pool, |tx| list_on(&tx, &den, space, victim)) }
    });
    until_blocked_by(pool, purge_pid, "the listing waits at the purged account").await;
    purge.commit().await.expect("the purge commits");
    let listed = listing.await.expect("the listing task");
    assert_refused!(listed, CordSpaceError::MemberNotFound);
    delete(pool, den.cord.id, space, den.owner)
        .await
        .expect("clean up");
}

/// A listing holding the listed member's account: the purge waits there,
/// then its cascade takes the row the listing wrote.
async fn scenario_a_purge_waits_out_a_listing(pool: &Pool, den: &Den) {
    let victim = seed_actor(pool, "purged_after_listing").await;
    add_member(pool, den.cord.id, victim, CordRole::Member).await;
    let space = create(pool, den.cord.id, den.owner, "the alcove")
        .await
        .expect("create")
        .id;
    let account = account_of(pool, victim).await;
    let mut list_client = pool.get().await.expect("pool.get");
    let listing = list_client.transaction().await.expect("begin");
    let listing_pid = backend_pid(&listing).await;
    list_on(&listing, den, space, victim)
        .await
        .expect("the listing");
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, listing_pid, "the purge waits at the listed account").await;
    listing.commit().await.expect("the listing commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let client = pool.get().await.expect("pool.get");
    let rows: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM cord_space_member WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(rows, 0, "the cascade took the listed row");
    delete(pool, den.cord.id, space, den.owner)
        .await
        .expect("clean up");
}

/// The den every scenario starts from: a cord with an owner, a steward, and a
/// member, plus a stranger and an instance steward outside it.
async fn seed_den(pool: &Pool) -> Den {
    let owner = seed_actor(pool, "owner").await;
    let steward = seed_actor(pool, "steward").await;
    let member = seed_actor(pool, "member").await;
    let stranger = seed_actor(pool, "stranger").await;
    let instance_admin = seed_actor(pool, "operator").await;
    grant_role(pool, instance_admin, ROLE_ADMIN).await;
    let cord = create_cord(pool, "the den", owner).await;
    add_member(pool, cord.id, steward, CordRole::Steward).await;
    add_member(pool, cord.id, member, CordRole::Member).await;
    Den {
        cord,
        owner,
        steward,
        member,
        stranger,
        instance_admin,
    }
}

/// The cell: private, a child of the cord, no owner column, the cord's
/// grants stamped, and the spine's own view query agreeing.
async fn scenario_a_space_is_a_child_cell(pool: &Pool, den: &Den) {
    let space = create(pool, den.cord.id, den.owner, "the hearth")
        .await
        .expect("create");
    assert_eq!(space.name, "the hearth");
    assert_eq!(space.cord_id, den.cord.id);
    assert_eq!(space.kind, CordSpaceKind::Line);
    assert!(space.created_at.ends_with('Z'), "{}", space.created_at);

    let client = pool.get().await.expect("pool.get");
    let cell = query_cell_get(&client, space.id)
        .await
        .expect("cell_get")
        .expect("the space cell exists");
    assert_eq!(cell.kind.as_deref(), Some(CORD_SPACE_CELL_KIND));
    assert_eq!(cell.visibility, CellVisibility::Private);
    assert_eq!(cell.parent_id, Some(den.cord.id));
    assert_eq!(cell.root_id, Some(den.cord.id));
    assert_eq!(cell.created_by, None, "role grants are the only authority");
    assert_eq!(
        cell.data,
        serde_json::json!({ "kind": "line", "name": "the hearth", "restricted": false })
    );

    let mut stamped: Vec<(String, CellGrantLevel)> =
        query_cell_grant_list_for_cell(&client, space.id)
            .await
            .expect("cell grants")
            .into_iter()
            .map(|g| {
                assert_eq!(g.actor_id, None, "no per-member grants");
                assert_eq!(g.scope_id, Some(den.cord.id), "scoped to the cord");
                (g.role.expect("role-shaped"), g.level)
            })
            .collect();
    stamped.sort_by(|a, b| a.0.cmp(&b.0));
    let mut expected: Vec<(String, CellGrantLevel)> = CORD_STAMPED_GRANTS
        .iter()
        .map(|(role, level)| ((*role).to_owned(), *level))
        .collect();
    expected.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(stamped, expected);

    for (actor, sees) in [
        (den.owner, true),
        (den.steward, true),
        (den.member, true),
        (den.stranger, false),
    ] {
        assert_eq!(
            cell_list_shows(pool, actor, space.id).await,
            sees,
            "{actor}"
        );
    }

    assert_eq!(list(pool, den.cord.id).await, vec![space.clone()]);
    delete(pool, den.cord.id, space.id, den.owner)
        .await
        .expect("clean up");
}

/// Oldest first, only this cord's spaces.
async fn scenario_list_order(pool: &Pool, den: &Den) {
    let other_cord = create_cord(pool, "next door", den.stranger).await;
    let mut made = Vec::new();
    for name in ["c", "a", "b"] {
        made.push(
            create(pool, den.cord.id, den.steward, name)
                .await
                .expect("create"),
        );
        create(pool, other_cord.id, den.stranger, name)
            .await
            .expect("create next door");
    }
    assert_eq!(list(pool, den.cord.id).await, made);
    assert_eq!(names(pool, other_cord.id).await, ["c", "a", "b"]);
    // two spaces born in one transaction share `created_at`; the id breaks the tie
    let (first, second) = in_tx!(pool, |tx| async {
        let first = query_cord_space_create(
            &tx,
            den.cord.id,
            den.owner,
            CordSpaceKind::Line,
            "x",
            &CordSpaceAudience::Everyone,
        )
        .await?;
        let second = query_cord_space_create(
            &tx,
            den.cord.id,
            den.owner,
            CordSpaceKind::Line,
            "y",
            &CordSpaceAudience::Everyone,
        )
        .await?;
        Ok::<_, CordSpaceError>((first, second))
    })
    .expect("two at once");
    assert_eq!(first.created_at, second.created_at);
    let tail: Vec<Uuid> = list(pool, den.cord.id)
        .await
        .iter()
        .skip(made.len())
        .map(|s| s.id)
        .collect();
    let mut by_id = vec![first.id, second.id];
    by_id.sort();
    assert_eq!(tail, by_id);
    for space in made.iter().chain([&first, &second]) {
        delete(pool, den.cord.id, space.id, den.owner)
            .await
            .expect("clean up");
    }
    assert!(list(pool, den.cord.id).await.is_empty());
}

/// Owners and stewards manage spaces; plain members only see them.
async fn scenario_roles(pool: &Pool, den: &Den) {
    let by_steward = create(pool, den.cord.id, den.steward, "steward's")
        .await
        .expect("a steward creates");
    rename(pool, den.cord.id, by_steward.id, den.owner, "owner renamed")
        .await
        .expect("an owner renames a steward's space");
    assert_refused!(
        create(pool, den.cord.id, den.member, "mine").await,
        CordSpaceError::Forbidden,
    );
    assert_refused!(
        rename(pool, den.cord.id, by_steward.id, den.member, "mine").await,
        CordSpaceError::Forbidden,
    );
    assert_refused!(
        delete(pool, den.cord.id, by_steward.id, den.member).await,
        CordSpaceError::Forbidden,
    );
    // a member asking about a space that isn't there still learns only that
    // they can't manage spaces
    assert_refused!(
        delete(pool, den.cord.id, Uuid::nil(), den.member).await,
        CordSpaceError::Forbidden,
    );
    assert_eq!(names(pool, den.cord.id).await, ["owner renamed"]);
    delete(pool, den.cord.id, by_steward.id, den.steward)
        .await
        .expect("a steward deletes");
}

/// Outside the cord, every verb answers `CordNotFound` first, whatever the
/// space id; inside it, a space of another cord is missing.
async fn scenario_outside_the_cord(pool: &Pool, den: &Den) {
    let space = create(pool, den.cord.id, den.owner, "the hearth")
        .await
        .expect("create");
    let elsewhere = create_cord(pool, "elsewhere", den.stranger).await;
    let foreign = create(pool, elsewhere.id, den.stranger, "theirs")
        .await
        .expect("create elsewhere");

    for outsider in [den.stranger, den.instance_admin] {
        assert_refused!(
            create(pool, den.cord.id, outsider, "taken over").await,
            CordSpaceError::CordNotFound,
        );
        for space_id in [space.id, foreign.id, Uuid::nil()] {
            assert_refused!(
                rename(pool, den.cord.id, space_id, outsider, "taken over").await,
                CordSpaceError::CordNotFound,
            );
            assert_refused!(
                delete(pool, den.cord.id, space_id, outsider).await,
                CordSpaceError::CordNotFound,
            );
        }
    }
    // no such cord at all reads the same
    assert_refused!(
        create(pool, Uuid::nil(), den.owner, "nowhere").await,
        CordSpaceError::CordNotFound,
    );
    assert_refused!(
        create(pool, space.id, den.owner, "a space is no cord").await,
        CordSpaceError::CordNotFound,
    );
    // the den's owner isn't in `elsewhere`
    assert_refused!(
        rename(pool, elsewhere.id, foreign.id, den.owner, "taken over").await,
        CordSpaceError::CordNotFound,
    );
    // naming another cord's space under the den, or the den itself as a space
    for space_id in [foreign.id, den.cord.id, elsewhere.id, Uuid::nil()] {
        assert_refused!(
            rename(pool, den.cord.id, space_id, den.owner, "taken over").await,
            CordSpaceError::SpaceNotFound,
        );
        assert_refused!(
            delete(pool, den.cord.id, space_id, den.owner).await,
            CordSpaceError::SpaceNotFound,
        );
    }
    assert_eq!(names(pool, elsewhere.id).await, ["theirs"]);
    assert_eq!(names(pool, den.cord.id).await, ["the hearth"]);
    delete(pool, den.cord.id, space.id, den.owner)
        .await
        .expect("clean up");
}

/// A rename changes the name and keeps the rest of `data`.
async fn scenario_rename_keeps_the_rest(pool: &Pool, den: &Den) {
    let space = create(pool, den.cord.id, den.owner, "the hearth")
        .await
        .expect("create");
    let client = pool.get().await.expect("pool.get");
    client
        .execute(
            "UPDATE cell SET data = data || '{\"topic\": \"kept\"}'::jsonb WHERE id = $1",
            &[&space.id],
        )
        .await
        .expect("seed an extra data field");
    let renamed = rename(pool, den.cord.id, space.id, den.steward, "the stove")
        .await
        .expect("rename");
    assert_eq!(
        renamed,
        CordSpaceRow {
            name: "the stove".to_owned(),
            ..space.clone()
        }
    );
    let cell = query_cell_get(&client, space.id)
        .await
        .expect("cell_get")
        .expect("exists");
    assert_eq!(
        cell.data,
        serde_json::json!({ "kind": "line", "name": "the stove", "restricted": false, "topic": "kept" })
    );
    assert_eq!(cell.created_by, None);
    assert_eq!(cell.updated_by, None, "a space cell names no actor");
    delete(pool, den.cord.id, space.id, den.owner)
        .await
        .expect("clean up");
}

/// A deleted space is gone from the list and from every verb, but its cell
/// stays, tombstoned.
async fn scenario_delete(pool: &Pool, den: &Den) {
    let keep = create(pool, den.cord.id, den.owner, "kept")
        .await
        .expect("create");
    let gone = create(pool, den.cord.id, den.owner, "gone")
        .await
        .expect("create");
    let deleted = delete(pool, den.cord.id, gone.id, den.steward)
        .await
        .expect("delete");
    assert_eq!(deleted, gone);
    assert_eq!(list(pool, den.cord.id).await, vec![keep.clone()]);
    assert_refused!(
        delete(pool, den.cord.id, gone.id, den.owner).await,
        CordSpaceError::SpaceNotFound,
    );
    assert_refused!(
        rename(pool, den.cord.id, gone.id, den.owner, "back").await,
        CordSpaceError::SpaceNotFound,
    );
    let client = pool.get().await.expect("pool.get");
    let row = client
        .query_one(
            "SELECT deleted_at IS NOT NULL, updated_by FROM cell WHERE id = $1",
            &[&gone.id],
        )
        .await
        .expect("the tombstone");
    assert!(row.get::<_, bool>(0), "soft-deleted");
    assert_eq!(
        row.get::<_, Option<Uuid>>(1),
        None,
        "a space cell names no actor"
    );
    delete(pool, den.cord.id, keep.id, den.owner)
        .await
        .expect("clean up");
}

/// A demotion or removal that committed is honored by every managing verb,
/// whatever the request's snapshot said.
async fn scenario_the_role_is_read_afresh(pool: &Pool, den: &Den) {
    let deputy = seed_actor(pool, "deputy").await;
    add_member(pool, den.cord.id, deputy, CordRole::Steward).await;
    let space = create(pool, den.cord.id, deputy, "deputy's")
        .await
        .expect("a steward creates");
    in_tx!(pool, |tx| async {
        let db = ActionDb::Tx(&tx);
        cord_server::cord_member_queries::query_cord_member_role_set(
            &tx,
            &cord_offer_check(&db),
            den.cord.id,
            den.owner,
            deputy,
            CordRole::Member,
        )
        .await
    })
    .expect("demote");
    assert_refused!(
        create(pool, den.cord.id, deputy, "again").await,
        CordSpaceError::Forbidden,
    );
    assert_refused!(
        rename(pool, den.cord.id, space.id, deputy, "again").await,
        CordSpaceError::Forbidden,
    );
    assert_refused!(
        delete(pool, den.cord.id, space.id, deputy).await,
        CordSpaceError::Forbidden,
    );
    in_tx!(pool, |tx| async {
        let db = ActionDb::Tx(&tx);
        cord_server::cord_member_queries::query_cord_member_remove(
            &tx,
            &cord_offer_check(&db),
            den.cord.id,
            den.owner,
            deputy,
        )
        .await
    })
    .expect("remove");
    assert_refused!(
        rename(pool, den.cord.id, space.id, deputy, "again").await,
        CordSpaceError::CordNotFound,
    );
    delete(pool, den.cord.id, space.id, den.owner)
        .await
        .expect("clean up");
}

/// A cord holds at most `CORD_SPACE_COUNT_MAX` live spaces; a deleted one
/// frees its place.
async fn scenario_the_cap(pool: &Pool) {
    let owner = seed_actor(pool, "cap_owner").await;
    let cord = create_cord(pool, "the full house", owner).await;
    let mut spaces = Vec::new();
    for i in 0..CORD_SPACE_COUNT_MAX {
        spaces.push(
            create(pool, cord.id, owner, &format!("room {i}"))
                .await
                .expect("under the cap"),
        );
    }
    assert_refused!(
        create(pool, cord.id, owner, "one more").await,
        CordSpaceError::LimitReached,
    );
    assert_eq!(list(pool, cord.id).await.len(), CORD_SPACE_COUNT_MAX);
    let freed = spaces.pop().expect("a space");
    delete(pool, cord.id, freed.id, owner)
        .await
        .expect("delete");
    create(pool, cord.id, owner, "one more")
        .await
        .expect("a deleted space frees its place");
    assert_refused!(
        create(pool, cord.id, owner, "and another").await,
        CordSpaceError::LimitReached,
    );
}

/// Creates racing for the last place: the cord lock lets exactly one in.
async fn scenario_concurrent_creates_at_the_cap(pool: &Pool) {
    let owner = seed_actor(pool, "race_owner").await;
    let steward = seed_actor(pool, "race_steward").await;
    let cord = create_cord(pool, "the last seat", owner).await;
    add_member(pool, cord.id, steward, CordRole::Steward).await;
    for i in 0..CORD_SPACE_COUNT_MAX - 1 {
        create(pool, cord.id, owner, &format!("room {i}"))
            .await
            .expect("under the cap");
    }
    for round in 0..4_usize {
        let racers = 4_usize;
        let run = |slot: usize| {
            let pool = pool.clone();
            let caller = if slot.is_multiple_of(2) {
                owner
            } else {
                steward
            };
            let cord_id = cord.id;
            tokio::spawn(async move {
                let mut client = pool.get().await.expect("pool.get");
                let tx = client.transaction().await.expect("begin");
                let result = query_cord_space_create(
                    &tx,
                    cord_id,
                    caller,
                    CordSpaceKind::Line,
                    &format!("last {round}.{slot}"),
                    &CordSpaceAudience::Everyone,
                )
                .await;
                // hold the lock a moment so the others queue on it
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                if result.is_ok() {
                    tx.commit().await.expect("commit");
                } else {
                    tx.rollback().await.expect("rollback");
                }
                result.map(|_| ())
            })
        };
        let handles: Vec<_> = (0..racers).map(run).collect();
        let all = async {
            let mut results = Vec::new();
            for handle in handles {
                results.push(handle.await.expect("join"));
            }
            results
        };
        let results = tokio::time::timeout(std::time::Duration::from_secs(10), all)
            .await
            .expect("no hang: every create finishes");
        let created = results.iter().filter(|r| r.is_ok()).count();
        assert_eq!(created, 1, "round {round}: {results:?}");
        for result in results.into_iter().filter(Result::is_err) {
            assert_refused!(result, CordSpaceError::LimitReached);
        }
        let spaces = list(pool, cord.id).await;
        assert_eq!(spaces.len(), CORD_SPACE_COUNT_MAX, "round {round}");
        // free the last place for the next round
        let last = spaces.last().expect("a space");
        delete(pool, cord.id, last.id, owner).await.expect("delete");
    }
}

/// A create that queues behind a demotion holding the cord lock reads the
/// role after the lock, so the demotion wins.
async fn scenario_a_demotion_holding_the_lock(pool: &Pool) {
    let owner = seed_actor(pool, "queue_owner").await;
    let deputy = seed_actor(pool, "queue_deputy").await;
    let cord = create_cord(pool, "the queue", owner).await;
    add_member(pool, cord.id, deputy, CordRole::Steward).await;
    let mut client = pool.get().await.expect("pool.get");
    let demotion = client.transaction().await.expect("begin");
    let demotion_pid = backend_pid(&demotion).await;
    cord_server::cord_member_queries::query_cord_member_role_set(
        &demotion,
        &cord_offer_check(&ActionDb::Tx(&demotion)),
        cord.id,
        owner,
        deputy,
        CordRole::Member,
    )
    .await
    .expect("demote, holding the cord lock");
    let create = tokio::spawn({
        let pool = pool.clone();
        let cord_id = cord.id;
        async move { create(&pool, cord_id, deputy, "slipped in").await }
    });
    until_blocked_by(
        pool,
        demotion_pid,
        "the create queues on the cord lock the demotion holds",
    )
    .await;
    assert!(!create.is_finished(), "the create waits on the cord lock");
    demotion.commit().await.expect("commit the demotion");
    let result = tokio::time::timeout(std::time::Duration::from_secs(10), create)
        .await
        .expect("no hang")
        .expect("join");
    assert_refused!(result, CordSpaceError::Forbidden);
    assert!(list(pool, cord.id).await.is_empty());
}

/// The space write [`scenario_a_purge_of_the_writer_mid_write`] races.
#[derive(Debug, Clone, Copy)]
enum SpaceWrite {
    Rename,
    Delete,
}

/// A rename or delete racing a purge of the steward making it, on real row
/// locks. A third connection holds the steward's grant, so the purge stops
/// mid-cascade with their actor row already deleted; the write then runs. A
/// space names no actor, so the write never checks a key against that row
/// and commits while the purge waits; the purge commits once the hold lifts.
async fn scenario_a_purge_of_the_writer_mid_write(pool: &Pool, den: &Den, write: SpaceWrite) {
    let suffix = format!("{write:?}").to_lowercase();
    let writer = seed_actor(pool, &format!("purged_{suffix}r")).await;
    add_member(pool, den.cord.id, writer, CordRole::Steward).await;
    let space = create(pool, den.cord.id, den.owner, &format!("to {suffix}"))
        .await
        .expect("create");
    let writer_account = account_of(pool, writer).await;

    // the hold: the writer's grant, which the purge's cascade deletes after
    // their actor row
    let mut hold_client = pool.get().await.expect("pool.get");
    let hold = hold_client.transaction().await.expect("begin");
    let hold_pid = backend_pid(&hold).await;
    hold.execute(
        "SELECT 1 FROM role_grant WHERE actor_id = $1 FOR UPDATE",
        &[&writer],
    )
    .await
    .expect("hold the writer's grant");

    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, writer_account).await }
    });
    until_blocked_by(
        pool,
        hold_pid,
        &format!("{suffix}: the purge waits on the held grant"),
    )
    .await;

    let writing = tokio::spawn({
        let pool = pool.clone();
        let cord_id = den.cord.id;
        let space_id = space.id;
        async move {
            match write {
                SpaceWrite::Rename => rename(&pool, cord_id, space_id, writer, "renamed")
                    .await
                    .map(|_| ()),
                SpaceWrite::Delete => delete(&pool, cord_id, space_id, writer).await.map(|_| ()),
            }
        }
    });
    // the purge is one waiter; a write that waits (on the purge) is the second
    until_lock_waiters_or(
        pool,
        2,
        || writing.is_finished(),
        &format!("{suffix}: the write waits or commits"),
    )
    .await;

    assert!(
        writing.is_finished(),
        "{suffix}: the write commits while the purge waits"
    );
    hold.commit().await.expect("release the hold");
    let purged = purging.await.expect("the purge task");
    let written = writing.await.expect("the write task");
    assert!(purged.is_ok(), "{suffix}: the purge commits: {purged:?}");
    assert!(written.is_ok(), "{suffix}: the write commits: {written:?}");
    let row = {
        let client = pool.get().await.expect("pool.get");
        client
            .query_one(
                "SELECT data->>'name', deleted_at IS NOT NULL, updated_by FROM cell WHERE id = $1",
                &[&space.id],
            )
            .await
            .expect("the space's cell")
    };
    assert_eq!(
        row.get::<_, Option<Uuid>>(2),
        None,
        "{suffix}: the space names no actor"
    );
    match write {
        SpaceWrite::Rename => {
            assert_eq!(row.get::<_, String>(0), "renamed");
            delete(pool, den.cord.id, space.id, den.owner)
                .await
                .expect("clean up");
        }
        SpaceWrite::Delete => assert!(row.get::<_, bool>(1), "{suffix}: soft-deleted"),
    }
}

// -- Who sees a space ---------------------------------------------------------

/// The dispatcher over `cordd`'s specs, every kind mounted, on a database
/// over the full chain, for the visibility scenarios: they read through the
/// verbs, chat's included.
struct Verbs {
    pool: Pool,
    options: fuz_actions::perform_action::PerformActionOptions,
}

impl Verbs {
    fn new(pool: Pool) -> Self {
        let (kinds, rooms) = common::detached();
        let specs = cord_server::router::cord_server_action_specs(
            std::sync::Arc::new(fuz_auth::AuditEmitter::new(
                pool.clone(),
                std::sync::Arc::default(),
            )),
            std::sync::Arc::new(fuz_auth::NoopConnectionCloser),
            None,
            &kinds,
            &rooms,
        )
        .expect("the specs build");
        Self {
            options: fuz_testing::dispatch_options(&pool, specs),
            pool,
        }
    }

    /// Dispatch `method` as `actor`'s account, on a session.
    async fn call(
        &self,
        actor: Uuid,
        method: &str,
        params: Value,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        let account = account_of(&self.pool, actor).await;
        fuz_testing::perform_as(
            &self.options,
            method,
            params,
            account,
            fuz_auth::CredentialType::Session,
        )
        .await
    }

    async fn ok(&self, actor: Uuid, method: &str, params: Value) -> Value {
        fuz_testing::assert_rpc_ok(self.call(actor, method, params).await)
    }

    /// Create a space as `owner`, returning its id.
    async fn space(&self, owner: Uuid, cord: Uuid, kind: &str, extra: Value) -> Uuid {
        let mut params = json!({ "cord_id": cord, "kind": kind, "name": "a space" });
        if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
            params.extend(extra.clone());
        }
        let created = self.ok(owner, "cord_space_create", params).await;
        serde_json::from_value(created["space"]["id"].clone()).expect("a space id")
    }

    /// The ids of the spaces `actor` lists in `cord`.
    async fn listed(&self, actor: Uuid, cord: Uuid) -> Vec<Uuid> {
        let listed = self
            .ok(actor, "cord_space_list", json!({ "cord_id": cord }))
            .await;
        listed["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|space| serde_json::from_value(space["id"].clone()).expect("an id"))
            .collect()
    }

    /// `cord_space_member_list` of `space` as `actor`.
    async fn members(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
    ) -> Result<fuz_actions::ActionOutput, fuz_http::JsonrpcError> {
        self.call(
            actor,
            "cord_space_member_list",
            json!({ "cord_id": cord, "space_id": space }),
        )
        .await
    }

    async fn send(&self, actor: Uuid, cord: Uuid, space: Uuid, body: &str) -> Value {
        self.ok(
            actor,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": space, "body": body, "nonce": Uuid::new_v4() }),
        )
        .await["message"]
            .clone()
    }

    /// `actor`'s unread entry for `space`, if the list names it.
    async fn unread_in(&self, actor: Uuid, cord: Uuid, space: Uuid) -> Option<(i64, i64)> {
        let listed = self
            .ok(actor, "cord_chat_unread_list", json!({ "cord_id": cord }))
            .await;
        listed["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .find(|entry| entry["space_id"] == json!(space))
            .map(|entry| {
                (
                    entry["read_seq"].as_i64().expect("read_seq"),
                    entry["unread"].as_i64().expect("unread"),
                )
            })
    }

    /// Whether `actor` may be on the line `space` now, as its authorizer reads.
    async fn on_line(&self, actor: Uuid, space: Uuid) -> bool {
        let client = self.pool.get().await.expect("pool.get");
        cord_server::cord_space_queries::query_cord_line_cord_for_member(&client, space, actor)
            .await
            .expect("the authorizer's read")
            .is_some()
    }

    /// Whether the space `space` carries its member viewer grant.
    async fn has_member_grant(&self, space: Uuid) -> bool {
        let client = self.pool.get().await.expect("pool.get");
        query_cell_grant_list_for_cell(&client, space)
            .await
            .expect("cell grants")
            .iter()
            .any(|g| g.role.as_deref() == Some(cord_server::roles::CORD_MEMBER))
    }

    /// How many list rows name `actor` anywhere.
    async fn list_rows(&self, actor: Uuid) -> i64 {
        let client = self.pool.get().await.expect("pool.get");
        client
            .query_one(
                "SELECT COUNT(*) FROM cord_space_member WHERE actor_id = $1",
                &[&actor],
            )
            .await
            .expect("count")
            .get(0)
    }
}

/// The people around one cord with restricted spaces: an owner, a steward, a
/// listed member, an unlisted member, and a stranger outside it.
struct Nook {
    cord: Uuid,
    owner: Uuid,
    steward: Uuid,
    listed: Uuid,
    unlisted: Uuid,
    stranger: Uuid,
}

async fn seed_nook(verbs: &Verbs, prefix: &str) -> Nook {
    let pool = &verbs.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let steward = seed_actor(pool, &format!("{prefix}_steward")).await;
    let listed = seed_actor(pool, &format!("{prefix}_listed")).await;
    let unlisted = seed_actor(pool, &format!("{prefix}_unlisted")).await;
    let stranger = seed_actor(pool, &format!("{prefix}_stranger")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, listed, CordRole::Member).await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    Nook {
        cord,
        owner,
        steward,
        listed,
        unlisted,
        stranger,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restricted_space_is_its_lists_and_managers_alone() {
    let db = common::full_chain_db().await;
    let verbs = Verbs::new(db.pool().clone());
    scenario_every_read_follows_the_list(&verbs).await;
    scenario_the_list_verbs(&verbs).await;
    scenario_someone_added_starts_read_through(&verbs).await;
    scenario_restricting_and_opening(&verbs).await;
    scenario_removals_drop_the_list_rows(&verbs).await;
    scenario_a_demoted_steward_keeps_only_their_listed_spaces(&verbs).await;
    scenario_a_promotion_starts_read_through(&verbs).await;
}

/// Opening a restricted chat space starts each member it opens it to read
/// through its newest message. One of them is mid-purge (their account held
/// `FOR UPDATE`, their actor row deleted, uncommitted), which takes no cord
/// lock: the opening waits at their account, then leaves them out, and both
/// commit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn opening_waits_out_a_purge_of_a_gainer() {
    let db = common::postgres_full_chain_db().await;
    let verbs = std::sync::Arc::new(Verbs::new(db.pool().clone()));
    let pool = &verbs.pool;
    let n = seed_nook(&verbs, "gainer").await;
    let space = verbs
        .space(n.owner, n.cord, "chat", json!({ "restricted": true }))
        .await;
    verbs.send(n.owner, n.cord, space, "hi").await;
    let account = account_of(pool, n.unlisted).await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's lock");
    remover.cascade(&purge, account).await.expect("the cascade");
    let opening = tokio::spawn({
        let verbs = std::sync::Arc::clone(&verbs);
        let cord = n.cord;
        let owner = n.owner;
        async move {
            verbs
                .call(
                    owner,
                    "cord_space_update",
                    json!({ "cord_id": cord, "space_id": space, "restricted": false }),
                )
                .await
        }
    });
    until_blocked_by(pool, purge_pid, "the opening waits at the purged account").await;
    purge.commit().await.expect("the purge commits");
    let opened = fuz_testing::assert_rpc_ok(opening.await.expect("the opening task"));
    assert_eq!(opened["space"]["restricted"], false);
    let markers: Vec<Uuid> = pool
        .get()
        .await
        .expect("pool.get")
        .query(
            "SELECT actor_id FROM cord_read_marker WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("the markers")
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert!(markers.contains(&n.listed), "{markers:?}");
    assert!(!markers.contains(&n.unlisted), "{markers:?}");
}

/// A member promoted to steward starts read through the newest message of
/// each restricted chat space the promotion opened to them, as someone added
/// to its list does; a space they were listed on, or an open one, keeps
/// their place.
async fn scenario_a_promotion_starts_read_through(verbs: &Verbs) {
    let n = seed_nook(verbs, "promoted").await;
    let closed = verbs
        .space(
            n.owner,
            n.cord,
            "chat",
            json!({ "restricted": true, "actor_ids": [n.listed] }),
        )
        .await;
    let open = verbs.space(n.owner, n.cord, "chat", json!({})).await;
    for body in ["one", "two", "three"] {
        verbs.send(n.owner, n.cord, closed, body).await;
        verbs.send(n.owner, n.cord, open, body).await;
    }
    assert_eq!(verbs.unread_in(n.unlisted, n.cord, closed).await, None);
    for member in [n.unlisted, n.listed] {
        verbs
            .ok(
                n.owner,
                "cord_member_role_set",
                json!({ "cord_id": n.cord, "actor_id": member, "role": "cord_steward" }),
            )
            .await;
    }
    assert_eq!(
        verbs.unread_in(n.unlisted, n.cord, closed).await,
        Some((3, 0))
    );
    assert_eq!(
        verbs.unread_in(n.unlisted, n.cord, open).await,
        Some((0, 3))
    );
    assert_eq!(
        verbs.unread_in(n.listed, n.cord, closed).await,
        Some((0, 3))
    );
}

/// The list, one space, the chat gates, the unread list, and a line's
/// authorizer all read the one predicate: a non-viewer gets
/// `cord_space_not_found` after the cord's mask, and a line refuses them.
async fn scenario_every_read_follows_the_list(verbs: &Verbs) {
    let n = seed_nook(verbs, "reads").await;
    let open = verbs.space(n.owner, n.cord, "chat", json!({})).await;
    let closed = verbs
        .space(
            n.owner,
            n.cord,
            "chat",
            json!({ "restricted": true, "actor_ids": [n.listed] }),
        )
        .await;
    let line = verbs
        .space(
            n.owner,
            n.cord,
            "line",
            json!({ "restricted": true, "actor_ids": [n.listed] }),
        )
        .await;
    let created = verbs
        .ok(n.owner, "cord_space_list", json!({ "cord_id": n.cord }))
        .await;
    let flags: Vec<bool> = created["spaces"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|space| space["restricted"].as_bool().expect("restricted"))
        .collect();
    assert_eq!(flags, [false, true, true]);
    for viewer in [n.owner, n.steward, n.listed] {
        assert_eq!(verbs.listed(viewer, n.cord).await, [open, closed, line]);
        assert!(verbs.on_line(viewer, line).await);
    }
    assert_eq!(verbs.listed(n.unlisted, n.cord).await, [open]);
    assert!(!verbs.on_line(n.unlisted, line).await);
    assert!(!verbs.on_line(n.stranger, line).await);
    // a restricted space carries no member viewer grant
    assert!(verbs.has_member_grant(open).await);
    assert!(!verbs.has_member_grant(closed).await);

    let message = verbs.send(n.listed, n.cord, closed, "for the few").await;
    for (method, params) in [
        (
            "cord_chat_message_create",
            json!({ "body": "let me in", "nonce": "knock" }),
        ),
        ("cord_chat_message_list", json!({})),
        ("cord_chat_read_set", json!({ "seq": 1 })),
        (
            "cord_chat_message_update",
            json!({ "message_id": message["id"], "body": "x" }),
        ),
        (
            "cord_chat_message_delete",
            json!({ "message_id": message["id"] }),
        ),
        (
            "cord_chat_reaction_add",
            json!({ "message_id": message["id"], "emoji": "\u{1F44D}" }),
        ),
        ("cord_space_member_list", json!({})),
    ] {
        let mut params = params;
        params["cord_id"] = json!(n.cord);
        params["space_id"] = json!(closed);
        let unlisted = verbs.call(n.unlisted, method, params.clone()).await;
        fuz_testing::assert_rpc_err(
            &unlisted,
            StatusCode::NOT_FOUND,
            cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND,
        );
        let stranger = verbs.call(n.stranger, method, params).await;
        fuz_testing::assert_rpc_err(
            &stranger,
            StatusCode::NOT_FOUND,
            cord_server::cord_actions::ERROR_CORD_NOT_FOUND,
        );
    }
    assert_eq!(verbs.unread_in(n.unlisted, n.cord, closed).await, None);
    assert_eq!(
        verbs.unread_in(n.unlisted, n.cord, open).await,
        Some((0, 0))
    );
    assert_eq!(
        verbs.unread_in(n.steward, n.cord, closed).await,
        Some((0, 1))
    );
}

/// Managers add and remove over a session, answering the list as it stands;
/// a repeat changes nothing and isn't audited; a stranger, a former member,
/// or a missing actor is `cord_member_not_found`; a plain member is
/// refused; an open space's list is the managers' draft.
async fn scenario_the_list_verbs(verbs: &Verbs) {
    let n = seed_nook(verbs, "lists").await;
    let space = verbs
        .space(n.owner, n.cord, "chat", json!({ "restricted": true }))
        .await;
    let params =
        |actor_ids: Value| json!({ "cord_id": n.cord, "space_id": space, "actor_ids": actor_ids });
    let added = verbs
        .ok(
            n.steward,
            "cord_space_member_add",
            params(json!([n.listed, n.steward, n.listed])),
        )
        .await;
    let mut both = vec![n.listed, n.steward];
    both.sort_unstable();
    assert_eq!(added, json!({ "restricted": true, "actor_ids": both }));
    let again = verbs
        .ok(n.owner, "cord_space_member_add", params(json!([n.listed])))
        .await;
    assert_eq!(again, added);
    assert_eq!(
        member_audits(&verbs.pool, "cord_space_member_add", space).await,
        [json!([n.listed, n.steward])]
    );
    for refused in [
        json!([n.stranger]),
        json!([Uuid::new_v4()]),
        json!([n.listed, n.stranger]),
    ] {
        let result = verbs
            .call(n.owner, "cord_space_member_add", params(refused))
            .await;
        fuz_testing::assert_rpc_err(
            &result,
            StatusCode::NOT_FOUND,
            cord_server::cord_member_actions::ERROR_CORD_MEMBER_NOT_FOUND,
        );
    }
    // nothing half-written by a refused batch
    assert_eq!(
        fuz_testing::assert_rpc_ok(verbs.members(n.owner, n.cord, space).await),
        added
    );
    let forbidden = verbs
        .call(
            n.listed,
            "cord_space_member_add",
            params(json!([n.unlisted])),
        )
        .await;
    fuz_testing::assert_rpc_err(
        &forbidden,
        StatusCode::FORBIDDEN,
        cord_server::cord_space_actions::ERROR_CORD_SPACE_FORBIDDEN,
    );
    let elsewhere = create_cord(&verbs.pool, "lists elsewhere", n.owner)
        .await
        .id;
    let theirs = verbs.space(n.owner, elsewhere, "chat", json!({})).await;
    let foreign = verbs
        .call(
            n.owner,
            "cord_space_member_add",
            json!({ "cord_id": n.cord, "space_id": theirs, "actor_ids": [n.listed] }),
        )
        .await;
    fuz_testing::assert_rpc_err(
        &foreign,
        StatusCode::NOT_FOUND,
        cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND,
    );
    // a listed member reads the list
    assert_eq!(
        fuz_testing::assert_rpc_ok(verbs.members(n.listed, n.cord, space).await),
        added
    );
    let removed = verbs
        .ok(
            n.owner,
            "cord_space_member_remove",
            params(json!([n.steward, n.unlisted])),
        )
        .await;
    assert_eq!(
        removed,
        json!({ "restricted": true, "actor_ids": [n.listed] })
    );
    assert_eq!(
        member_audits(&verbs.pool, "cord_space_member_remove", space).await,
        [json!([n.steward])]
    );
    // the steward still sees it, as a manager
    assert!(verbs.listed(n.steward, n.cord).await.contains(&space));

    // an open space: its list is the managers' draft
    let open = verbs.space(n.owner, n.cord, "chat", json!({})).await;
    verbs
        .ok(
            n.owner,
            "cord_space_member_add",
            json!({ "cord_id": n.cord, "space_id": open, "actor_ids": [n.listed] }),
        )
        .await;
    assert_eq!(
        fuz_testing::assert_rpc_ok(verbs.members(n.steward, n.cord, open).await),
        json!({ "restricted": false, "actor_ids": [n.listed] })
    );
    assert_eq!(
        fuz_testing::assert_rpc_ok(verbs.members(n.unlisted, n.cord, open).await),
        json!({ "restricted": false, "actor_ids": [] })
    );
}

/// The `actor_ids` of each `event` audit on `space`, oldest first.
async fn member_audits(pool: &Pool, event: &str, space: Uuid) -> Vec<Value> {
    let client = pool.get().await.expect("pool.get");
    client
        .query(
            "SELECT metadata::text FROM audit_log
             WHERE event_type = $1 AND metadata->>'space_id' = $2
             ORDER BY created_at, id",
            &[&event, &space.to_string()],
        )
        .await
        .expect("audit rows")
        .iter()
        .map(|row| {
            serde_json::from_str::<Value>(row.get(0)).expect("metadata")["actor_ids"].clone()
        })
        .collect()
}

/// Someone added to a chat space, or let in by opening it, starts read
/// through its newest message; a listed manager's own place stays.
async fn scenario_someone_added_starts_read_through(verbs: &Verbs) {
    let n = seed_nook(verbs, "added").await;
    let space = verbs
        .space(n.owner, n.cord, "chat", json!({ "restricted": true }))
        .await;
    for body in ["one", "two", "three"] {
        verbs.send(n.owner, n.cord, space, body).await;
    }
    assert_eq!(
        verbs.unread_in(n.steward, n.cord, space).await,
        Some((0, 3))
    );
    verbs
        .ok(
            n.owner,
            "cord_space_member_add",
            json!({ "cord_id": n.cord, "space_id": space, "actor_ids": [n.listed, n.steward] }),
        )
        .await;
    assert_eq!(verbs.unread_in(n.listed, n.cord, space).await, Some((3, 0)));
    // the steward saw it all along: their place is theirs
    assert_eq!(
        verbs.unread_in(n.steward, n.cord, space).await,
        Some((0, 3))
    );
    verbs.send(n.owner, n.cord, space, "four").await;
    assert_eq!(verbs.unread_in(n.listed, n.cord, space).await, Some((3, 1)));
    verbs
        .ok(
            n.owner,
            "cord_space_update",
            json!({ "cord_id": n.cord, "space_id": space, "restricted": false }),
        )
        .await;
    assert_eq!(
        verbs.unread_in(n.unlisted, n.cord, space).await,
        Some((4, 0))
    );
    assert_eq!(verbs.unread_in(n.listed, n.cord, space).await, Some((3, 1)));
}

/// Restricting drops the member viewer grant and opening stamps it again,
/// keeping the list; a rename alone touches neither; the audit names the
/// flag.
async fn scenario_restricting_and_opening(verbs: &Verbs) {
    let n = seed_nook(verbs, "flags").await;
    let space = verbs.space(n.owner, n.cord, "line", json!({})).await;
    verbs
        .ok(
            n.owner,
            "cord_space_member_add",
            json!({ "cord_id": n.cord, "space_id": space, "actor_ids": [n.listed] }),
        )
        .await;
    let update = |extra: Value| {
        let mut params = json!({ "cord_id": n.cord, "space_id": space });
        if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
            params.extend(extra.clone());
        }
        params
    };
    let restricted = verbs
        .ok(
            n.steward,
            "cord_space_update",
            update(json!({ "restricted": true, "name": "the booth" })),
        )
        .await;
    assert_eq!(restricted["space"]["restricted"], json!(true));
    assert_eq!(restricted["space"]["name"], json!("the booth"));
    assert!(!verbs.has_member_grant(space).await);
    assert!(!verbs.on_line(n.unlisted, space).await);
    assert!(verbs.on_line(n.listed, space).await);
    let renamed = verbs
        .ok(
            n.owner,
            "cord_space_update",
            update(json!({ "name": "the nook" })),
        )
        .await;
    assert_eq!(renamed["space"]["restricted"], json!(true));
    assert!(!verbs.has_member_grant(space).await);
    let forbidden = verbs
        .call(
            n.listed,
            "cord_space_update",
            update(json!({ "restricted": false })),
        )
        .await;
    fuz_testing::assert_rpc_err(
        &forbidden,
        StatusCode::FORBIDDEN,
        cord_server::cord_space_actions::ERROR_CORD_SPACE_FORBIDDEN,
    );
    let opened = verbs
        .ok(
            n.owner,
            "cord_space_update",
            update(json!({ "restricted": false })),
        )
        .await;
    assert_eq!(opened["space"]["restricted"], json!(false));
    assert!(verbs.has_member_grant(space).await);
    assert!(verbs.on_line(n.unlisted, space).await);
    // the list stays, the managers' draft
    assert_eq!(
        fuz_testing::assert_rpc_ok(verbs.members(n.owner, n.cord, space).await),
        json!({ "restricted": false, "actor_ids": [n.listed] })
    );
    // the flag set to what it is changes no grant
    verbs
        .ok(
            n.owner,
            "cord_space_update",
            update(json!({ "restricted": false })),
        )
        .await;
    assert!(verbs.has_member_grant(space).await);
    let client = verbs.pool.get().await.expect("pool.get");
    let audited: Vec<Value> = client
        .query(
            "SELECT metadata::text FROM audit_log
             WHERE event_type = 'cord_space_update' AND metadata->>'space_id' = $1
             ORDER BY created_at, id",
            &[&space.to_string()],
        )
        .await
        .expect("audits")
        .iter()
        .map(|row| {
            serde_json::from_str::<Value>(row.get(0)).expect("metadata")["restricted"].clone()
        })
        .collect();
    assert_eq!(
        audited,
        [json!(true), json!(true), json!(false), json!(false)]
    );
}

/// Remove, leave, and ban drop the actor's list rows (every actor of a
/// banned account), so someone who comes back sees no restricted space
/// they were on; a purge cascades.
async fn scenario_removals_drop_the_list_rows(verbs: &Verbs) {
    let n = seed_nook(verbs, "drops").await;
    let leaver = seed_actor(&verbs.pool, "drops_leaver").await;
    let banned = seed_actor(&verbs.pool, "drops_banned").await;
    let purged = seed_actor(&verbs.pool, "drops_purged").await;
    for actor in [leaver, banned, purged] {
        add_member(&verbs.pool, n.cord, actor, CordRole::Member).await;
    }
    let space = verbs
        .space(
            n.owner,
            n.cord,
            "chat",
            json!({ "restricted": true, "actor_ids": [n.listed, leaver, banned, purged] }),
        )
        .await;
    for actor in [n.listed, leaver, banned, purged] {
        assert_eq!(verbs.list_rows(actor).await, 1);
    }
    verbs
        .ok(
            n.owner,
            "cord_member_remove",
            json!({ "cord_id": n.cord, "actor_id": n.listed }),
        )
        .await;
    verbs
        .ok(leaver, "cord_leave", json!({ "cord_id": n.cord }))
        .await;
    verbs
        .ok(
            n.owner,
            "cord_member_ban",
            json!({ "cord_id": n.cord, "actor_id": banned }),
        )
        .await;
    Remover::seed(&verbs.pool)
        .await
        .purge(&verbs.pool, account_of(&verbs.pool, purged).await)
        .await
        .expect("the purge");
    for actor in [n.listed, leaver, banned] {
        assert_eq!(verbs.list_rows(actor).await, 0, "{actor}");
    }
    let client = verbs.pool.get().await.expect("pool.get");
    let left: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM cord_space_member WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(left, 0, "the purge's cascade took the last");
    // back in, the removed member sees only what's open
    add_member(&verbs.pool, n.cord, n.listed, CordRole::Member).await;
    assert!(!verbs.listed(n.listed, n.cord).await.contains(&space));
}

/// A steward sees every restricted space; demoted, only the ones they're
/// listed on.
async fn scenario_a_demoted_steward_keeps_only_their_listed_spaces(verbs: &Verbs) {
    let n = seed_nook(verbs, "demoted").await;
    let theirs = verbs
        .space(
            n.owner,
            n.cord,
            "line",
            json!({ "restricted": true, "actor_ids": [n.steward] }),
        )
        .await;
    let others = verbs
        .space(n.owner, n.cord, "line", json!({ "restricted": true }))
        .await;
    assert_eq!(verbs.listed(n.steward, n.cord).await, [theirs, others]);
    verbs
        .ok(
            n.owner,
            "cord_member_role_set",
            json!({ "cord_id": n.cord, "actor_id": n.steward, "role": "cord_member" }),
        )
        .await;
    assert_eq!(verbs.listed(n.steward, n.cord).await, [theirs]);
    assert!(verbs.on_line(n.steward, theirs).await);
    assert!(!verbs.on_line(n.steward, others).await);
}
