//! Database tests for the space kinds a binary mounts
//! (`cord_server::cord_kinds`), with a kind left out.
//!
//! What a lines-unmounted binary shows, over the same database a binary
//! with every kind mounted wrote: its specs are every-kind's minus the room
//! verbs, which answer as any unknown method does; a line reads as no space
//! (left out of `cord_space_list`, `cord_space_not_found` to rename and
//! delete, still behind the cord's mask for anyone outside it); creating a
//! line is refused as an unknown kind is; and remove, leave, and ban still
//! commit, with no line to evict from. With every kind mounted, the line is
//! back, untouched.
//!
//! With lines unmounted and chat mounted, a chat space is created and
//! deleted as any space is, and the hidden lines still count toward the
//! cord's cap, so a chat create is refused at it.
//!
//! A forum space keeps a counter row in `cord_forum_space` from its create
//! to its delete, through a restrict and an open, which lock it; with the
//! forum unmounted, it reads as no space and creating one is refused as an
//! unknown kind is.
//!
//! With chat unmounted, an invite accept commits and sets the joiner no
//! read marker, so the history they joined over reads unread once chat is
//! mounted again.
//!
//! The scenarios run in order from one test function each, over a database
//! of their own (`crate::common::DB`, or `crate::common::full_chain_db` for the chat and
//! forum tables).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use crate::common::{
    CordDispatcher, DB, add_member, create_cord, full_chain_db, kinds_over, mint, specs_over,
};
use axum::http::StatusCode;
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_space_actions::{ERROR_CORD_SPACE_LIMIT_REACHED, ERROR_CORD_SPACE_NOT_FOUND};
use cord_server::cord_space_queries::{
    CORD_SPACE_COUNT_MAX, CordKindMounts, CordSpaceAudience, CordSpaceKind, query_cord_space_create,
};
use fuz_actions::ActionSpec;
use fuz_db::Pool;
use fuz_realtime::ConnectionRegistry;
use fuz_testing::{assert_rpc_err, assert_rpc_ok, in_tx, rpc_refusal, seed_account_actor};
use serde_json::{Value, json};
use uuid::Uuid;

const LINES_UNMOUNTED: CordKindMounts = CordKindMounts {
    line: false,
    ..CordKindMounts::ALL
};

const FORUM_UNMOUNTED: CordKindMounts = CordKindMounts {
    forum: false,
    ..CordKindMounts::ALL
};

/// `cordd`'s specs with the kinds in `mounts`.
fn specs(pool: &Pool, mounts: CordKindMounts) -> Vec<ActionSpec> {
    let (kinds, sets) = kinds_over(mounts, Arc::new(ConnectionRegistry::new()));
    specs_over(pool, &kinds, &sets)
}

fn methods(specs: &[ActionSpec]) -> Vec<&'static str> {
    specs.iter().map(|spec| spec.method).collect()
}

/// Two dispatchers over one database: every kind mounted, and lines left
/// out.
struct World {
    pool: Pool,
    all: CordDispatcher,
    unmounted: CordDispatcher,
}

impl World {
    fn new(pool: Pool) -> Self {
        Self {
            all: CordDispatcher::new(pool.clone()),
            unmounted: CordDispatcher::mounting(pool.clone(), LINES_UNMOUNTED),
            pool,
        }
    }
}

/// The names of the spaces `dispatcher` lists to `actor`.
async fn space_names(dispatcher: &CordDispatcher, actor: Uuid, cord: Uuid) -> Vec<String> {
    let listed = dispatcher
        .ok(actor, "cord_space_list", json!({ "cord_id": cord }))
        .await;
    listed["spaces"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|space| space["name"].as_str().expect("a name").to_owned())
        .collect()
}

#[test]
fn the_room_verbs_mount_only_with_lines() {
    let pool = fuz_testing::unreachable_pool();
    let all = specs(&pool, CordKindMounts::ALL);
    let unmounted = specs(&pool, LINES_UNMOUNTED);
    assert!(methods(&all).contains(&"room_join"));
    // every other verb stays, in its place
    let without_rooms: Vec<&str> = methods(&all)
        .into_iter()
        .filter(|method| !method.starts_with("room_"))
        .collect();
    assert_eq!(methods(&unmounted), without_rooms);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unmounted_kind_reads_as_no_space() {
    let db = DB.open().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_account_actor(pool, "hearth_owner").await.1;
    let cord = create_cord(pool, "hearth", owner).await.id;
    let outsider = seed_account_actor(pool, "hearth_outsider").await.1;

    // a line, created where lines are mounted
    let created = assert_rpc_ok(
        world
            .all
            .call(
                owner,
                "cord_space_create",
                json!({ "cord_id": cord, "kind": "line", "name": "the den" }),
            )
            .await,
    );
    let den = created["space"]["id"].clone();
    assert_eq!(space_names(&world.all, owner, cord).await, ["the den"]);

    // the room verbs answer as an unknown method does
    let unknown = world.unmounted.call(owner, "room_nope", json!({})).await;
    let join = world
        .unmounted
        .call(owner, "room_join", json!({ "room_id": den }))
        .await;
    assert_eq!(rpc_refusal(&join), rpc_refusal(&unknown));
    assert_eq!(rpc_refusal(&join).0, StatusCode::NOT_FOUND);

    // left out of the list, and no space to the verbs that name it
    assert!(space_names(&world.unmounted, owner, cord).await.is_empty());
    let rename = json!({ "cord_id": cord, "space_id": den, "name": "the nook" });
    let delete = json!({ "cord_id": cord, "space_id": den });
    for (method, params) in [
        ("cord_space_update", &rename),
        ("cord_space_delete", &delete),
    ] {
        assert_rpc_err(
            &world.unmounted.call(owner, method, params.clone()).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_SPACE_NOT_FOUND,
        );
        // behind the cord's mask
        assert_rpc_err(
            &world.unmounted.call(outsider, method, params.clone()).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
    }

    // creating one is refused as an unknown kind is
    let refused = world
        .unmounted
        .call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "line", "name": "x" }),
        )
        .await
        .expect_err("refused");
    let unknown = world
        .all
        .call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "nope", "name": "x" }),
        )
        .await
        .expect_err("refused");
    assert_eq!(
        (refused.code, refused.message, refused.data),
        (unknown.code, unknown.message, unknown.data)
    );

    // remove, leave, and ban commit with no line to evict from: each one
    // taken out is outside the cord after
    let removed = seed_account_actor(pool, "hearth_removed").await.1;
    let leaver = seed_account_actor(pool, "hearth_leaver").await.1;
    let banned = seed_account_actor(pool, "hearth_banned").await.1;
    for actor in [removed, leaver, banned] {
        add_member(pool, cord, actor, CordRole::Member).await;
    }
    assert_rpc_ok(
        world
            .unmounted
            .call(
                owner,
                "cord_member_remove",
                json!({ "cord_id": cord, "actor_id": removed }),
            )
            .await,
    );
    assert_rpc_ok(
        world
            .unmounted
            .call(leaver, "cord_leave", json!({ "cord_id": cord }))
            .await,
    );
    assert_rpc_ok(
        world
            .unmounted
            .call(
                owner,
                "cord_member_ban",
                json!({ "cord_id": cord, "actor_id": banned }),
            )
            .await,
    );
    for actor in [removed, leaver, banned] {
        assert_rpc_err(
            &world
                .all
                .call(actor, "cord_space_list", json!({ "cord_id": cord }))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
    }

    // the line is untouched where lines are mounted, and its verbs reach it
    assert_eq!(space_names(&world.all, owner, cord).await, ["the den"]);
    assert_rpc_ok(world.all.call(owner, "cord_space_update", rename).await);
    assert_rpc_ok(world.all.call(owner, "cord_space_delete", delete).await);
    assert!(space_names(&world.all, owner, cord).await.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_space_stands_alone_with_lines_unmounted() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_account_actor(pool, "pantry_owner").await.1;
    let cord = create_cord(pool, "pantry", owner).await.id;
    // lines up to one short of the cap, which lines-unmounted can't see
    for i in 1..CORD_SPACE_COUNT_MAX {
        in_tx!(pool, |tx| query_cord_space_create(
            &tx,
            cord,
            owner,
            CordSpaceKind::Line,
            &format!("line {i}"),
            &CordSpaceAudience::Everyone
        ))
        .expect("a line");
    }
    assert!(space_names(&world.unmounted, owner, cord).await.is_empty());

    // the cap's last place takes a chat space; the next is refused at the cap
    let created = assert_rpc_ok(
        world
            .unmounted
            .call(
                owner,
                "cord_space_create",
                json!({ "cord_id": cord, "kind": "chat", "name": "the shelf" }),
            )
            .await,
    );
    let shelf = created["space"]["id"].clone();
    assert_eq!(
        space_names(&world.unmounted, owner, cord).await,
        ["the shelf"]
    );
    assert_rpc_err(
        &world
            .unmounted
            .call(
                owner,
                "cord_space_create",
                json!({ "cord_id": cord, "kind": "chat", "name": "one more" }),
            )
            .await,
        StatusCode::CONFLICT,
        ERROR_CORD_SPACE_LIMIT_REACHED,
    );

    // its messages work, and its delete commits, with no line to close
    assert_rpc_ok(
        world
            .unmounted
            .call(
                owner,
                "cord_chat_message_create",
                json!({ "cord_id": cord, "space_id": shelf, "body": "jam", "nonce": "jam" }),
            )
            .await,
    );
    assert_rpc_ok(
        world
            .unmounted
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": shelf }),
            )
            .await,
    );
    assert!(space_names(&world.unmounted, owner, cord).await.is_empty());
    assert_rpc_err(
        &world
            .unmounted
            .call(
                owner,
                "cord_chat_message_list",
                json!({ "cord_id": cord, "space_id": shelf }),
            )
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_SPACE_NOT_FOUND,
    );
    assert_eq!(
        space_names(&world.all, owner, cord).await.len(),
        CORD_SPACE_COUNT_MAX - 1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_accept_commits_with_chat_unmounted() {
    let db = full_chain_db().await;
    let pool = db.pool().clone();
    let all = CordDispatcher::new(pool.clone());
    let chat_unmounted = CordDispatcher::mounting(
        pool.clone(),
        CordKindMounts {
            chat: false,
            ..CordKindMounts::ALL
        },
    );

    let owner = seed_account_actor(&pool, "attic_owner").await.1;
    let cord = create_cord(&pool, "attic", owner).await.id;
    let created = assert_rpc_ok(
        all.call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "chat", "name": "the trunk" }),
        )
        .await,
    );
    let trunk = created["space"]["id"].clone();
    assert_rpc_ok(
        all.call(owner,
            "cord_chat_message_create",
            json!({ "cord_id": cord, "space_id": trunk, "body": "old letters", "nonce": "letters" }),
        )
        .await,
    );

    // the accept commits, setting no marker where chat isn't mounted
    let joiner = seed_account_actor(&pool, "attic_joiner").await.1;
    let (token, _) = mint(&pool, cord, owner, None, None, false).await;
    let accepted = assert_rpc_ok(
        chat_unmounted
            .call(joiner, "cord_invite_accept", json!({ "token": token }))
            .await,
    );
    assert_eq!(accepted["joined"], json!(true));
    let markers: i64 = pool
        .get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_read_marker WHERE actor_id = $1",
            &[&joiner],
        )
        .await
        .expect("count the markers")
        .get(0);
    assert_eq!(markers, 0);
    // so with chat mounted again, the history they joined over reads unread
    let unread = assert_rpc_ok(
        all.call(joiner, "cord_chat_unread_list", json!({ "cord_id": cord }))
            .await,
    );
    assert_eq!(unread["spaces"][0]["read_seq"], json!(0));
    assert_eq!(unread["spaces"][0]["unread"], json!(1));
}

/// A joiner is started read through a forum only where it's mounted, as
/// through a chat space.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_accept_reads_through_the_mounted_kinds_alone() {
    let db = full_chain_db().await;
    let pool = db.pool().clone();
    let all = CordDispatcher::new(pool.clone());
    let forum_unmounted = CordDispatcher::mounting(pool.clone(), FORUM_UNMOUNTED);
    let owner = seed_account_actor(&pool, "loft_owner").await.1;
    let cord = create_cord(&pool, "loft", owner).await.id;
    for (kind, method, params) in [
        (
            "chat",
            "cord_chat_message_create",
            json!({ "body": "old letters", "nonce": "n" }),
        ),
        (
            "forum",
            "cord_forum_thread_create",
            json!({ "title": "old plans", "body": "b", "nonce": "n" }),
        ),
    ] {
        let space = all
            .create_space(
                owner,
                json!({ "cord_id": cord, "kind": kind, "name": "the trunk" }),
            )
            .await;
        let named = json!({ "cord_id": cord, "space_id": space });
        all.ok(owner, method, crate::common::with_params(named, params))
            .await;
    }
    for (through, username, forum_threads) in
        [(&all, "loft_joiner", 0), (&forum_unmounted, "loft_late", 1)]
    {
        let joiner = seed_account_actor(&pool, username).await.1;
        let (token, _) = mint(&pool, cord, owner, None, None, false).await;
        through
            .ok(joiner, "cord_invite_accept", json!({ "token": token }))
            .await;
        let chats = all
            .ok(joiner, "cord_chat_unread_list", json!({ "cord_id": cord }))
            .await;
        assert_eq!(chats["spaces"][0]["unread"], json!(0), "{username}");
        let forums = all
            .ok(joiner, "cord_forum_unread_list", json!({ "cord_id": cord }))
            .await;
        assert_eq!(
            forums["spaces"][0]["threads"].as_array().map(Vec::len),
            Some(forum_threads),
            "{username}"
        );
    }
}

/// How many counter rows `cord_forum_space` holds for `space`.
async fn forum_counters(pool: &Pool, space: &Value) -> i64 {
    let space: Uuid = serde_json::from_value(space.clone()).expect("a space id");
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_forum_space WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count the counters")
        .get(0)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forum_space_keeps_its_counter_while_it_lives() {
    let db = full_chain_db().await;
    let pool = db.pool().clone();
    let all = CordDispatcher::new(pool.clone());
    let forum_unmounted = CordDispatcher::mounting(pool.clone(), FORUM_UNMOUNTED);

    let owner = seed_account_actor(&pool, "study_owner").await.1;
    let cord = create_cord(&pool, "study", owner).await.id;

    // created where the forum is mounted, with its counter
    let created = assert_rpc_ok(
        all.call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "forum", "name": "the board" }),
        )
        .await,
    );
    assert_eq!(created["space"]["kind"], json!("forum"));
    let board = created["space"]["id"].clone();
    assert_eq!(forum_counters(&pool, &board).await, 1);
    assert_eq!(space_names(&all, owner, cord).await, ["the board"]);

    // restricting and opening it lock its counter and keep it
    for restricted in [true, false] {
        assert_rpc_ok(
            all.call(
                owner,
                "cord_space_update",
                json!({ "cord_id": cord, "space_id": board, "restricted": restricted }),
            )
            .await,
        );
        assert_eq!(forum_counters(&pool, &board).await, 1);
    }

    // with the forum unmounted, it reads as no space
    assert!(space_names(&forum_unmounted, owner, cord).await.is_empty());
    assert_rpc_err(
        &forum_unmounted
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": board }),
            )
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_SPACE_NOT_FOUND,
    );
    // and creating one is refused as an unknown kind is
    let refused = forum_unmounted
        .call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "forum", "name": "x" }),
        )
        .await
        .expect_err("refused");
    let unknown = all
        .call(
            owner,
            "cord_space_create",
            json!({ "cord_id": cord, "kind": "nope", "name": "x" }),
        )
        .await
        .expect_err("refused");
    assert_eq!(
        (refused.code, refused.message, refused.data),
        (unknown.code, unknown.message, unknown.data)
    );
    assert_eq!(forum_counters(&pool, &board).await, 1);

    // deleted where the forum is mounted, its counter goes with it
    assert_rpc_ok(
        all.call(
            owner,
            "cord_space_delete",
            json!({ "cord_id": cord, "space_id": board }),
        )
        .await,
    );
    assert_eq!(forum_counters(&pool, &board).await, 0);
    assert!(space_names(&all, owner, cord).await.is_empty());
}
