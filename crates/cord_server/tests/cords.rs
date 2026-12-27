//! Database tests for cord creation and reads (`cord_server::cord_queries`).
//!
//! What only the database can show: a created cord is a private root cell with
//! no `created_by`, its creator holds `cord_owner` scoped to it (with the
//! paired `scope_kind`), the three role-shaped `cell_grant` rows are stamped
//! on it, and the spine's own visibility query (`query_cell_find`) admits
//! exactly the cord's members through those grants.
//!
//! Its scenarios run in order from one test function, over a database of
//! its own (`crate::common::DB`).
//!
//! On PostgreSQL, a rename racing a flip of the cord's approval switch, both
//! written in the one `data`.

use crate::common::{
    CordDispatcher, DB, account_of, cell_find_shows, commit_once_waited_on, held_tx,
};
use cord_server::cord_approval::query_cord_approval_set;
use cord_server::cord_queries::{
    CORD_CELL_KIND, CORD_STAMPED_GRANTS, query_cord_admin_find, query_cord_create, query_cord_get,
    query_cord_rename, query_cords_by_ids,
};
use cord_server::roles::{CORD_MEMBER, CORD_OWNER, CORD_SCOPE_KIND};
use fuz_auth::{CreateRoleGrantInput, query_create_role_grant};
use fuz_cell::cell_grant_queries::query_cell_grant_find_for_cell;
use fuz_cell::cell_queries::query_cell_get;
use fuz_cell::{CellGrantLevel, CellVisibility};
use fuz_testing::{assert_rpc_ok, execute_sql, query_scalar, seed_actor};
use serde_json::json;
use uuid::Uuid;

#[tokio::test]
async fn cords_are_structural_cells_governed_by_role_grants() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "owner").await;
    let member = seed_actor(&pool, "member").await;
    let stranger = seed_actor(&pool, "stranger").await;

    // create, in one transaction as the action does
    let created = {
        let mut client = pool.get().await.expect("pool.get");
        let tx = client.transaction().await.expect("begin");
        let created = query_cord_create(&tx, "the porch", owner)
            .await
            .expect("create cord");
        tx.commit().await.expect("commit");
        created
    };
    let cord = created.cord.clone();
    assert_eq!(cord.name, "the porch");
    assert!(cord.created_at.ends_with('Z'), "{}", cord.created_at);

    let client = pool.get().await.expect("pool.get");

    // the cell: a private root cord with no owner column
    let cell = query_cell_get(&client, cord.id)
        .await
        .expect("cell_get")
        .expect("the cord cell exists");
    assert_eq!(cell.kind.as_deref(), Some(CORD_CELL_KIND));
    assert_eq!(cell.visibility, CellVisibility::Private);
    assert_eq!(cell.parent_id, None);
    assert_eq!(cell.root_id, None);
    assert_eq!(cell.created_by, None, "role grants are the only authority");
    assert_eq!(
        cell.data,
        serde_json::json!({ "name": "the porch", "approval_required": true })
    );

    // the creator's grant: cord_owner, scoped exactly to the cord
    let owner_grants: Vec<(Uuid, String, Option<String>, Option<Uuid>)> = client
        .query(
            "SELECT id, role, scope_kind, scope_id FROM role_grant
             WHERE actor_id = $1 AND revoked_at IS NULL",
            &[&owner],
        )
        .await
        .expect("owner grants")
        .iter()
        .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
        .collect();
    assert_eq!(
        owner_grants,
        vec![(
            created.owner_role_grant_id,
            CORD_OWNER.to_owned(),
            Some(CORD_SCOPE_KIND.to_owned()),
            Some(cord.id)
        )]
    );

    // the stamped grants: one per cord role, role-shaped, scoped to the cord
    let mut stamped: Vec<(String, CellGrantLevel)> =
        query_cell_grant_find_for_cell(&client, cord.id, None, None)
            .await
            .expect("cell grants")
            .into_iter()
            .map(|(g, _)| g)
            .map(|g| {
                assert_eq!(g.actor_id, None, "no per-member grants");
                assert_eq!(g.scope_id, Some(cord.id));
                assert_eq!(g.granted_by, None);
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
    assert!(
        stamped
            .iter()
            .all(|(_, level)| *level == CellGrantLevel::Viewer),
        "a system cell takes no editor grant"
    );

    // reads
    assert_eq!(
        query_cord_get(&client, cord.id).await.expect("get"),
        Some(cord.clone())
    );
    assert_eq!(
        query_cord_get(&client, Uuid::nil()).await.expect("get"),
        None
    );
    assert_eq!(
        query_cords_by_ids(&client, &[cord.id, Uuid::nil()])
            .await
            .expect("by ids"),
        vec![cord.clone()]
    );

    // add a member the way a cord verb will, then check the spine's own
    // visibility query agrees with the stamped grants
    query_create_role_grant(
        &client,
        CreateRoleGrantInput {
            scope_kind: Some(CORD_SCOPE_KIND),
            scope_id: Some(cord.id),
            ..CreateRoleGrantInput::new(member, CORD_MEMBER, Some(owner))
        },
    )
    .await
    .expect("member grant");
    assert!(
        cell_find_shows(&pool, owner, cord.id).await,
        "owner sees it"
    );
    assert!(
        cell_find_shows(&pool, member, cord.id).await,
        "member sees it"
    );
    assert!(
        !cell_find_shows(&pool, stranger, cord.id).await,
        "a stranger doesn't"
    );

    // a second cord: owning it confers nothing in the first
    let other = query_cord_create(&client, "elsewhere", stranger)
        .await
        .expect("create second cord")
        .cord;
    assert!(
        !cell_find_shows(&pool, stranger, cord.id).await,
        "owning one cord doesn't reveal another"
    );
    assert!(cell_find_shows(&pool, stranger, other.id).await);

    // the ops list: every cord, newest first, with member counts
    let admin_rows = query_cord_admin_find(&client).await.expect("admin find");
    let summary: Vec<(Uuid, i64)> = admin_rows
        .iter()
        .map(|r| (r.cord.id, r.member_count))
        .collect();
    assert_eq!(summary, vec![(other.id, 1), (cord.id, 2)]);

    // a soft-deleted member, or a member on a soft-deleted account, drops out
    // of the count while their grant stays
    client
        .execute(
            "UPDATE actor SET deleted_at = NOW() WHERE id = $1",
            &[&member],
        )
        .await
        .expect("soft-delete the member's actor");
    let counts = |rows: Vec<cord_server::cord_queries::CordAdminRow>| -> Vec<i64> {
        rows.iter().map(|r| r.member_count).collect()
    };
    assert_eq!(
        counts(query_cord_admin_find(&client).await.expect("admin find")),
        vec![1, 1]
    );
    client
        .execute(
            "UPDATE account SET deleted_at = NOW()
             WHERE id = (SELECT account_id FROM actor WHERE id = $1)",
            &[&stranger],
        )
        .await
        .expect("soft-delete the stranger's account");
    assert_eq!(
        counts(query_cord_admin_find(&client).await.expect("admin find")),
        vec![0, 1],
        "a cord whose only member is gone counts zero"
    );

    // rename keeps the rest of `data` and still has no owner column
    client
        .execute(
            "UPDATE cell SET data = data || '{\"topic\": \"kept\"}'::jsonb WHERE id = $1",
            &[&cord.id],
        )
        .await
        .expect("seed an extra data field");
    let renamed = query_cord_rename(&client, cord.id, "the stoop")
        .await
        .expect("rename")
        .expect("the cord exists");
    assert_eq!(renamed.name, "the stoop");
    let cell = query_cell_get(&client, cord.id)
        .await
        .expect("cell_get")
        .expect("exists");
    assert_eq!(
        cell.data,
        serde_json::json!({ "name": "the stoop", "topic": "kept", "approval_required": true })
    );
    assert_eq!(cell.created_by, None);
    assert_eq!(cell.updated_by, None, "a cord cell names no actor");
    assert_eq!(
        query_cord_rename(&client, Uuid::nil(), "x")
            .await
            .expect("rename a missing cord"),
        None
    );
}

/// A rename racing a flip of the cord's approval switch: the flip holds the
/// cord's row first, the rename waits on it, then keeps what it set.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: waits on row locks"]
async fn a_rename_keeps_an_approval_flip_it_waited_on() {
    let pool = DB.postgres_only().open().await;
    let owner = seed_actor(&pool, "flip_owner").await;
    let cord = crate::common::create_cord(&pool, "the porch", owner).await;
    assert!(!cord.approval_required);
    let d = CordDispatcher::new(pool.clone());

    held_tx!(pool, flip);
    query_cord_approval_set(&flip, cord.id, owner, true)
        .await
        .expect("the flip");
    let renaming = d.spawn_call(
        owner,
        "cord_update",
        json!({ "cord_id": cord.id, "name": "the stoop" }),
    );
    let renamed =
        commit_once_waited_on(&pool, flip, renaming, "the rename waits on the flip").await;
    assert_rpc_ok(renamed);

    let client = pool.get().await.expect("pool.get");
    let after = query_cord_get(&client, cord.id)
        .await
        .expect("cord_get")
        .expect("the cord exists");
    assert_eq!(
        (after.name.as_str(), after.approval_required),
        ("the stoop", true)
    );
}

/// The `cord_steward_role_rename` migration rewrites the stored role
/// strings: the cord-scoped role grants, the role-shaped cell grants, and a
/// ban's `banned_as`, whose CHECK then names `cord_steward` and refuses the
/// old string. Replayed over rows set back to `cord_admin`, the way a
/// database migrated before the rename held them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_steward_rename_rewrites_stored_roles() {
    let pool = DB.open().await;
    let owner = seed_actor(&pool, "rename_owner").await;
    let steward = seed_actor(&pool, "rename_steward").await;
    let cord = crate::common::create_cord(&pool, "the renamed", owner).await;
    crate::common::add_member(
        &pool,
        cord.id,
        steward,
        cord_server::cord_authz::CordRole::Steward,
    )
    .await;
    let account = account_of(&pool, steward).await;
    // the rows as a database migrated before the rename held them
    execute_sql(
        &pool,
        "ALTER TABLE cord_ban DROP CONSTRAINT cord_ban_banned_as_manager;
             UPDATE role_grant SET role = 'cord_admin' WHERE role = 'cord_steward';
             UPDATE cell_grant SET role = 'cord_admin' WHERE role = 'cord_steward';",
        &[],
    )
    .await;
    execute_sql(
        &pool,
        "INSERT INTO cord_ban (cord_id, account_id, actor_id, created_by, banned_as)
             VALUES ($1, $2, $3, $4, 'cord_admin')",
        &[&cord.id, &account, &steward, &owner],
    )
    .await;
    // twice: a partly applied migration reruns, so it must converge
    for _ in 0..2 {
        execute_sql(&pool, cord_server::migrations::CORD_STEWARD_RENAME, &[]).await;
    }
    for table in [
        "SELECT COUNT(*) FROM role_grant WHERE role = 'cord_admin'",
        "SELECT COUNT(*) FROM cell_grant WHERE role = 'cord_admin'",
        "SELECT COUNT(*) FROM cord_ban WHERE banned_as = 'cord_admin'",
    ] {
        assert_eq!(query_scalar::<i64>(&pool, table, &[]).await, 0, "{table}");
    }
    assert_eq!(
        query_scalar::<i64>(
            &pool,
            "SELECT COUNT(*) FROM role_grant WHERE role = 'cord_steward' AND revoked_at IS NULL",
            &[]
        )
        .await,
        1
    );
    assert!(
        query_scalar::<i64>(
            &pool,
            "SELECT COUNT(*) FROM cell_grant WHERE role = 'cord_steward'",
            &[]
        )
        .await
            > 0,
        "the cord's stamped cell grant"
    );
    assert_eq!(
        query_scalar::<i64>(
            &pool,
            "SELECT COUNT(*) FROM cord_ban WHERE banned_as = 'cord_steward'",
            &[]
        )
        .await,
        1
    );
    let client = pool.get().await.expect("pool.get");
    assert!(
        client
            .execute(
                "UPDATE cord_ban SET banned_as = 'cord_admin' WHERE cord_id = $1",
                &[&cord.id],
            )
            .await
            .is_err(),
        "the CHECK refuses the old string"
    );
}
