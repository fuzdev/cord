//! Database tests for forum spaces, their threads, and their posts
//! (`cord_server::cord_forum_queries`, `cord_forum_actions`).
//!
//! What only the database can show: a thread comes back as written with its
//! opening post, the two sharing one number from the space's counter; replies
//! form a tree, each one deeper than its parent, listed oldest first with a
//! parent before its replies, and each reply moves its thread's activity and
//! count; threads list by activity, pinned ones first, in one keyset, or
//! newest first, each paging with `has_more`; a thread's posts page after a
//! cursor; the title and body rules hold at the verb; a nonce makes a thread
//! create and a reply idempotent per author and space, while one used for the
//! other shape is refused; anyone outside the cord gets `cord_not_found`, a
//! member naming a space that isn't a live forum space of the cord gets
//! `cord_space_not_found`, and a thread or post the space doesn't hold gets
//! its own not-found, by membership as the database has it; a restricted
//! space is its viewers' alone; a purge of an author keeps their thread and
//! posts with the author nulled; and the tables' own constraints hold a post
//! in its thread and space, one opening post per thread, and cascade a
//! thread's tree, on whichever engine runs them. On PostgreSQL only, two
//! writes to one space, a repeated nonce, a write and a delete of its space,
//! and a write and a change closing the space to its author wait each other
//! out at the counter; two replies to one thread both count; and a write and
//! a purge of its author wait each other out at the author's account, a
//! reply and a purge of its parent's author at the parent's row.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, on a database over the full chain
//! (`common::full_chain_db`).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use axum::http::StatusCode;
use common::{
    Remover, account_of, add_member, create_cord, full_chain_db, postgres_full_chain_db, seed_actor,
};
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_forum_actions::{
    ERROR_CORD_FORUM_POST_BODY_INVALID, ERROR_CORD_FORUM_POST_NOT_FOUND,
    ERROR_CORD_FORUM_THREAD_NOT_FOUND, ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
};
use cord_server::cord_forum_queries::{
    CORD_FORUM_POST_MAX, CORD_FORUM_THREAD_TITLE_LENGTH_MAX, CordForumError, CordForumReplyDraft,
    CordForumReplyWritten, CordForumThreadDraft, query_cord_forum_reply_create,
    query_cord_forum_thread_create,
};
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_counter_queries::{
    CordCountedKind, query_cord_space_counter_audience_lock, query_cord_space_counter_delete,
};
use cord_server::cord_space_queries::{
    CordKindMounts, query_cord_space_delete, query_cord_space_lock_for_visibility,
    query_cord_space_members_remove,
};
use cord_server::cord_space_write::CordSpaceWriter;
use cord_server::router::cord_server_action_specs;
use fuz_actions::perform_action::PerformActionOptions;
use fuz_auth::CredentialType;
use fuz_db::Pool;
use fuz_testing::{
    assert_rpc_err, assert_rpc_ok, backend_pid, dispatch_options, in_tx, perform_as, rpc_refusal,
    until_blocked_by,
};
use serde_json::{Value, json};
use uuid::Uuid;

/// The dispatcher over `cordd`'s specs, every kind mounted, on `pool`.
struct World {
    pool: Pool,
    options: Arc<PerformActionOptions>,
}

impl World {
    fn new(pool: Pool) -> Self {
        let (kinds, sets) = common::detached();
        let specs = cord_server_action_specs(
            Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
            Arc::new(fuz_auth::NoopConnectionCloser),
            None,
            &kinds,
            &sets,
        )
        .expect("the specs build");
        Self {
            options: Arc::new(dispatch_options(&pool, specs)),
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
        perform_as(
            &self.options,
            method,
            params,
            account,
            CredentialType::Session,
        )
        .await
    }

    /// Create a space of `kind` in `cord` as `owner`, with `extra` params,
    /// returning its id.
    async fn space_with(
        &self,
        owner: Uuid,
        cord: Uuid,
        kind: &str,
        name: &str,
        extra: Value,
    ) -> Uuid {
        let mut params = json!({ "cord_id": cord, "kind": kind, "name": name });
        if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
            params.extend(extra.clone());
        }
        let created = assert_rpc_ok(self.call(owner, "cord_space_create", params).await);
        serde_json::from_value(created["space"]["id"].clone()).expect("a space id")
    }

    /// Create a space of `kind` in `cord` as `owner`, returning its id.
    async fn space(&self, owner: Uuid, cord: Uuid, kind: &str, name: &str) -> Uuid {
        self.space_with(owner, cord, kind, name, json!({})).await
    }

    /// Start a thread in `space` as `actor`, returning `{thread, post}`.
    async fn thread(&self, actor: Uuid, cord: Uuid, space: Uuid, title: &str) -> Value {
        assert_rpc_ok(
            self.call(
                actor,
                "cord_forum_thread_create",
                json!({
                    "cord_id": cord,
                    "space_id": space,
                    "title": title,
                    "body": format!("about {title}"),
                    "nonce": Uuid::new_v4(),
                }),
            )
            .await,
        )
    }

    /// Reply to `parent` in `space` as `actor`, returning the post.
    async fn reply(&self, actor: Uuid, cord: Uuid, space: Uuid, parent: &Value) -> Value {
        assert_rpc_ok(
            self.call(
                actor,
                "cord_forum_post_create",
                json!({
                    "cord_id": cord,
                    "space_id": space,
                    "parent_id": parent["id"],
                    "body": "a reply",
                    "nonce": Uuid::new_v4(),
                }),
            )
            .await,
        )["post"]
            .clone()
    }

    /// A page of `space`'s threads as `actor` reads it, with `page`'s
    /// fields: each thread's title, and `has_more`.
    async fn threads(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        page: Value,
    ) -> (Vec<Value>, bool) {
        let mut params = json!({ "cord_id": cord, "space_id": space });
        if let (Some(params), Some(page)) = (params.as_object_mut(), page.as_object()) {
            params.extend(page.clone());
        }
        let listed = assert_rpc_ok(self.call(actor, "cord_forum_thread_list", params).await);
        (
            listed["threads"].as_array().expect("a list").clone(),
            listed["has_more"].as_bool().expect("has_more"),
        )
    }

    /// `thread`'s posts as `actor` reads them, with `page`'s fields: the
    /// whole answer.
    async fn posts(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        thread: &Value,
        page: Value,
    ) -> Value {
        let mut params = json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"] });
        if let (Some(params), Some(page)) = (params.as_object_mut(), page.as_object()) {
            params.extend(page.clone());
        }
        assert_rpc_ok(self.call(actor, "cord_forum_post_list", params).await)
    }
}

/// The titles of `threads`, in order.
fn titles(threads: &[Value]) -> Vec<&str> {
    threads
        .iter()
        .map(|t| t["title"].as_str().expect("a title"))
        .collect()
}

/// The `seq`s of `posts`, in order.
fn seqs(posts: &Value) -> Vec<i64> {
    posts
        .as_array()
        .expect("a list")
        .iter()
        .map(|p| p["seq"].as_i64().expect("a seq"))
        .collect()
}

/// How many posts `space` holds.
async fn post_count(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_forum_post WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("count the posts")
        .get(0)
}

/// `space`'s counter, `None` once it's gone.
async fn last_seq(pool: &Pool, space: Uuid) -> Option<i64> {
    pool.get()
        .await
        .expect("pool.get")
        .query_opt(
            "SELECT last_seq FROM cord_forum_space WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("read the counter")
        .map(|row| row.get(0))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forum_spaces_keep_their_threads() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "forum_owner").await;
    let member = seed_actor(pool, "forum_member").await;
    let cord = create_cord(pool, "the meeting hall", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_a_thread_round_trips(&world, cord, owner, member).await;
    scenario_replies_make_a_tree(&world, cord, owner, member).await;
    scenario_threads_list_by_activity_and_new(&world, cord, owner, member).await;
    scenario_posts_page_oldest_first(&world, cord, owner).await;
    scenario_the_title_and_body_rules_hold(&world, cord, owner, member).await;
    scenario_a_nonce_makes_a_write_idempotent(&world, cord, owner, member).await;
    scenario_the_masks(&world, cord, owner, member).await;
    scenario_a_removed_member_is_refused(&world, cord, owner).await;
    scenario_a_restricted_space_is_its_viewers(&world, cord, owner, member).await;
    scenario_a_purge_keeps_the_posts(&world, cord, owner).await;
}

/// A thread comes back with its opening post, both numbered from the space's
/// counter and sharing the number, the author the opening post's; the post
/// list answers the thread and that post.
async fn scenario_a_thread_round_trips(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let board = world.space(owner, cord, "forum", "the board").await;
    let created = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_thread_create",
                json!({
                    "cord_id": cord,
                    "space_id": board,
                    "title": "  the picnic  ",
                    "body": " who brings what?\n",
                    "nonce": "the-picnic",
                }),
            )
            .await,
    );
    let (thread, post) = (&created["thread"], &created["post"]);
    assert_eq!(thread["title"], "the picnic");
    assert_eq!(thread["seq"], 1);
    assert_eq!(thread["activity_seq"], 1);
    assert_eq!(thread["activity_at"], thread["created_at"]);
    assert_eq!(thread["reply_count"], 0);
    assert_eq!(thread["pinned"], false);
    assert_eq!(thread["locked"], false);
    assert_eq!(thread["author_id"], json!(member));
    assert_eq!(thread["space_id"], json!(board));
    assert_eq!(post["body"], "who brings what?");
    assert_eq!(post["seq"], 1);
    assert_eq!(post["thread_id"], thread["id"]);
    assert_eq!(post["parent_id"], Value::Null);
    assert_eq!(post["depth"], 0);
    assert_eq!(post["author_id"], json!(member));
    assert_eq!(post["nonce"], "the-picnic");
    assert_eq!(post["revision"], 0);
    for key in ["edited_at", "deleted_at", "deleted_by_author"] {
        assert_eq!(post[key], Value::Null, "{key}");
    }
    assert_eq!(last_seq(&world.pool, board).await, Some(1));
    let listed = world.posts(owner, cord, board, thread, json!({})).await;
    assert_eq!(listed["thread"], *thread);
    assert_eq!(listed["posts"], json!([post]));
    assert_eq!(listed["has_more"], false);
}

/// Replies form a tree: each names its parent, sits one deeper, and takes
/// the next number in the space, which another thread's posts share; each
/// moves its thread's activity and count.
async fn scenario_replies_make_a_tree(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let board = world.space(owner, cord, "forum", "the tree").await;
    let first = world.thread(owner, cord, board, "first").await;
    let second = world.thread(member, cord, board, "second").await;
    let opening = &first["post"];
    let a = world.reply(member, cord, board, opening).await;
    let b = world.reply(owner, cord, board, &a).await;
    let elsewhere = world.reply(owner, cord, board, &second["post"]).await;
    let c = world.reply(member, cord, board, opening).await;
    let d = world.reply(member, cord, board, &b).await;
    for (post, parent, depth) in [(&a, opening, 1), (&b, &a, 2), (&c, opening, 1), (&d, &b, 3)] {
        assert_eq!(post["parent_id"], parent["id"]);
        assert_eq!(post["thread_id"], first["thread"]["id"]);
        assert_eq!(post["depth"], depth);
    }
    assert_eq!(elsewhere["thread_id"], second["thread"]["id"]);
    // one counter numbers both threads' posts
    assert_eq!(
        [&a, &b, &elsewhere, &c, &d].map(|p| p["seq"].as_i64().expect("a seq")),
        [3, 4, 5, 6, 7]
    );
    let listed = world
        .posts(owner, cord, board, &first["thread"], json!({}))
        .await;
    assert_eq!(seqs(&listed["posts"]), [1, 3, 4, 6, 7]);
    // a parent always before its replies
    let posts = listed["posts"].as_array().expect("a list");
    for (i, post) in posts.iter().enumerate() {
        if post["parent_id"].is_null() {
            continue;
        }
        let parent_at = posts
            .iter()
            .position(|p| p["id"] == post["parent_id"])
            .expect("the parent is listed");
        assert!(parent_at < i);
    }
    let thread = &listed["thread"];
    assert_eq!(thread["reply_count"], 4);
    assert_eq!(thread["activity_seq"], 7);
    assert_eq!(thread["author_id"], json!(owner));
    let other = world
        .posts(owner, cord, board, &second["thread"], json!({}))
        .await;
    assert_eq!(other["thread"]["reply_count"], 1);
    assert_eq!(other["thread"]["activity_seq"], 5);
}

/// The activity order is one keyset, pinned threads first, then the most
/// recently replied to; the new order is newest first; both page with
/// `has_more`, past their own cursors.
async fn scenario_threads_list_by_activity_and_new(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let board = world.space(owner, cord, "forum", "the notices").await;
    let mut threads = Vec::new();
    for title in ["a", "b", "c", "d", "e"] {
        threads.push(world.thread(owner, cord, board, title).await);
    }
    // replies move "b" then "a" up
    world.reply(member, cord, board, &threads[1]["post"]).await;
    world.reply(member, cord, board, &threads[0]["post"]).await;
    // pinned by hand: nothing sets a pin yet
    for title in ["c", "e"] {
        world
            .pool
            .get()
            .await
            .expect("pool.get")
            .execute(
                "UPDATE cord_forum_thread SET pinned = true WHERE space_id = $1 AND title = $2",
                &[&board, &title],
            )
            .await
            .expect("pin");
    }
    let (all, more) = world
        .threads(member, cord, board, json!({ "order": "activity" }))
        .await;
    assert_eq!(titles(&all), ["e", "c", "a", "b", "d"]);
    assert!(!more);
    // two at a time, across the pins' edge
    let mut paged = Vec::new();
    let mut page = json!({ "order": "activity", "limit": 2 });
    loop {
        let (threads, more) = world.threads(member, cord, board, page.clone()).await;
        let last = threads.last().expect("a page").clone();
        paged.extend(threads);
        if !more {
            break;
        }
        page["before_pinned"] = last["pinned"].clone();
        page["before_activity_seq"] = last["activity_seq"].clone();
    }
    assert_eq!(titles(&paged), ["e", "c", "a", "b", "d"]);
    let (newest, more) = world
        .threads(member, cord, board, json!({ "order": "new", "limit": 3 }))
        .await;
    assert_eq!(titles(&newest), ["e", "d", "c"]);
    assert!(more);
    let before_seq = newest[2]["seq"].clone();
    let (rest, more) = world
        .threads(
            member,
            cord,
            board,
            json!({ "order": "new", "before_seq": before_seq }),
        )
        .await;
    assert_eq!(titles(&rest), ["b", "a"]);
    assert!(!more);
    // a page past everything is empty
    let (none, more) = world
        .threads(
            member,
            cord,
            board,
            json!({ "order": "activity", "before_pinned": false, "before_activity_seq": 1 }),
        )
        .await;
    assert!(none.is_empty() && !more);
}

/// A thread's posts page oldest first after a cursor, saying whether
/// there's more.
async fn scenario_posts_page_oldest_first(world: &World, cord: Uuid, owner: Uuid) {
    let board = world.space(owner, cord, "forum", "the long one").await;
    let thread = world.thread(owner, cord, board, "long").await;
    let mut parent = thread["post"].clone();
    for _ in 0..4 {
        parent = world.reply(owner, cord, board, &parent).await;
    }
    let first = world
        .posts(owner, cord, board, &thread["thread"], json!({ "limit": 2 }))
        .await;
    assert_eq!(seqs(&first["posts"]), [1, 2]);
    assert_eq!(first["has_more"], true);
    let next = world
        .posts(
            owner,
            cord,
            board,
            &thread["thread"],
            json!({ "after_seq": 2, "limit": 2 }),
        )
        .await;
    assert_eq!(seqs(&next["posts"]), [3, 4]);
    assert_eq!(next["has_more"], true);
    let last = world
        .posts(
            owner,
            cord,
            board,
            &thread["thread"],
            json!({ "after_seq": 4 }),
        )
        .await;
    assert_eq!(seqs(&last["posts"]), [5]);
    assert_eq!(last["has_more"], false);
    // a page past the last post is empty, and still answers the thread
    let past = world
        .posts(
            owner,
            cord,
            board,
            &thread["thread"],
            json!({ "after_seq": 5 }),
        )
        .await;
    assert_eq!(seqs(&past["posts"]), Vec::<i64>::new());
    assert_eq!(past["has_more"], false);
    assert_eq!(past["thread"]["id"], thread["thread"]["id"]);
    assert_eq!(past["thread"]["reply_count"], 4);
    assert_eq!(past["thread"]["author_id"], json!(owner));
}

/// The title follows the cord name rules and the body `cord_text`'s, each
/// refusal with its reason, at the verb.
async fn scenario_the_title_and_body_rules_hold(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let board = world.space(owner, cord, "forum", "the rules").await;
    let create = |title: Value, body: Value| json!({ "cord_id": cord, "space_id": board, "title": title, "body": body, "nonce": Uuid::new_v4() });
    for title in [
        json!(""),
        json!("\u{200B}"),
        json!("a\nb"),
        json!("x".repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX + 1)),
    ] {
        let refused = world
            .call(
                member,
                "cord_forum_thread_create",
                create(title, json!("x")),
            )
            .await;
        assert_eq!(
            rpc_refusal(&refused),
            (
                StatusCode::BAD_REQUEST,
                Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID)
            )
        );
    }
    let opening = world.thread(owner, cord, board, "ok").await;
    for body in [
        json!(" \u{200B} "),
        json!("x".repeat(CORD_FORUM_POST_MAX + 1)),
    ] {
        let refused = world
            .call(
                member,
                "cord_forum_thread_create",
                create(json!("t"), body.clone()),
            )
            .await;
        assert_eq!(
            rpc_refusal(&refused),
            (
                StatusCode::BAD_REQUEST,
                Some(ERROR_CORD_FORUM_POST_BODY_INVALID)
            )
        );
        let refused = world
            .call(
                member,
                "cord_forum_post_create",
                json!({
                    "cord_id": cord,
                    "space_id": board,
                    "parent_id": opening["post"]["id"],
                    "body": body,
                    "nonce": Uuid::new_v4(),
                }),
            )
            .await;
        assert_eq!(
            rpc_refusal(&refused),
            (
                StatusCode::BAD_REQUEST,
                Some(ERROR_CORD_FORUM_POST_BODY_INVALID)
            )
        );
    }
    let longest = world
        .call(
            member,
            "cord_forum_thread_create",
            create(
                json!("🌙".repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX)),
                json!("🌊".repeat(CORD_FORUM_POST_MAX)),
            ),
        )
        .await;
    assert_rpc_ok(longest);
    // nothing refused took a number
    assert_eq!(last_seq(&world.pool, board).await, Some(2));
}

/// A thread create repeating its author's nonce answers the thread and
/// opening post it first wrote, and a reply's repeat the reply, whatever
/// else they name, writing nothing and taking no number; a nonce used for
/// the other shape is refused as invalid params with no reason; another
/// author's same nonce is a post of their own.
async fn scenario_a_nonce_makes_a_write_idempotent(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let board = world.space(owner, cord, "forum", "the retries").await;
    let thread_create = |title: &str, nonce: &str| json!({ "cord_id": cord, "space_id": board, "title": title, "body": title, "nonce": nonce });
    let first = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_thread_create",
                thread_create("first", "t-1"),
            )
            .await,
    );
    let again = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_thread_create",
                thread_create("again", "t-1"),
            )
            .await,
    );
    assert_eq!(again, first);
    let reply = |parent: &Value, nonce: &str| json!({ "cord_id": cord, "space_id": board, "parent_id": parent["id"], "body": "r", "nonce": nonce });
    let replied = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_post_create",
                reply(&first["post"], "r-1"),
            )
            .await,
    );
    // a repeat naming another parent answers the first reply
    let replied_again = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_post_create",
                reply(&replied["post"], "r-1"),
            )
            .await,
    );
    assert_eq!(replied_again, replied);
    assert_eq!(last_seq(&world.pool, board).await, Some(2));
    // the other shape's nonce
    for (method, params) in [
        ("cord_forum_post_create", reply(&first["post"], "t-1")),
        ("cord_forum_thread_create", thread_create("third", "r-1")),
    ] {
        assert_eq!(
            rpc_refusal(&world.call(member, method, params).await),
            (StatusCode::BAD_REQUEST, None),
            "{method}"
        );
    }
    // another author's own
    let theirs = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_forum_thread_create",
                thread_create("theirs", "t-1"),
            )
            .await,
    );
    assert_ne!(theirs["thread"]["id"], first["thread"]["id"]);
    assert_eq!(theirs["post"]["seq"], 3);
    // the refused writes left the thread as it was
    let listed = world
        .posts(owner, cord, board, &first["thread"], json!({}))
        .await;
    assert_eq!(listed["thread"]["reply_count"], 1);
    assert_eq!(post_count(&world.pool, board).await, 3);
}

/// Anyone outside the cord gets the cord's mask; a member naming a space
/// that isn't a live forum space of the cord gets the space's; a thread or
/// post the space doesn't hold (missing, another space's, another cord's)
/// gets its own.
async fn scenario_the_masks(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let outsider = seed_actor(pool, "forum_outsider").await;
    let elsewhere_owner = seed_actor(pool, "forum_elsewhere").await;
    let elsewhere = create_cord(pool, "elsewhere", elsewhere_owner).await.id;
    add_member(pool, elsewhere, member, CordRole::Member).await;
    let board = world.space(owner, cord, "forum", "the masked board").await;
    let sibling = world.space(owner, cord, "forum", "a sibling board").await;
    let foreign = world
        .space(elsewhere_owner, elsewhere, "forum", "their board")
        .await;
    let chat = world.space(owner, cord, "chat", "the table").await;
    let line = world.space(owner, cord, "line", "the den").await;
    let deleted = world.space(owner, cord, "forum", "the old board").await;
    let ours = world.thread(owner, cord, board, "ours").await;
    let siblings = world.thread(owner, cord, sibling, "the sibling's").await;
    let theirs = world
        .thread(elsewhere_owner, elsewhere, foreign, "theirs")
        .await;
    world.thread(owner, cord, deleted, "kept").await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": deleted }),
            )
            .await,
    );
    // the delete took the counter; the posts stay
    assert_eq!(last_seq(pool, deleted).await, None);
    assert_eq!(post_count(pool, deleted).await, 1);

    let every = |space: Uuid, thread: &Value, post: &Value| {
        [
            (
                "cord_forum_thread_create",
                json!({ "cord_id": cord, "space_id": space, "title": "t", "body": "b", "nonce": "a-mask" }),
            ),
            (
                "cord_forum_thread_list",
                json!({ "cord_id": cord, "space_id": space, "order": "new" }),
            ),
            (
                "cord_forum_post_create",
                json!({ "cord_id": cord, "space_id": space, "parent_id": post["id"], "body": "b", "nonce": "a-mask" }),
            ),
            (
                "cord_forum_post_list",
                json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"] }),
            ),
        ]
    };
    // outside the cord: the cord's mask, whatever is named
    for space in [board, foreign, chat, Uuid::nil()] {
        for (method, params) in every(space, &ours["thread"], &ours["post"]) {
            assert_rpc_err(
                &world.call(outsider, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_NOT_FOUND,
            );
        }
    }
    // in the cord: no such forum space, a member of the other cord included
    for space in [foreign, chat, line, deleted, Uuid::nil()] {
        for (method, params) in every(space, &ours["thread"], &ours["post"]) {
            assert_rpc_err(
                &world.call(member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_SPACE_NOT_FOUND,
            );
        }
    }
    // in the space: no such thread or post, wherever else it lives
    let nil = json!({ "id": Uuid::nil() });
    for other in [&siblings, &theirs, &json!({ "thread": nil, "post": nil })] {
        let [_, _, (post_method, post_params), (list_method, list_params)] =
            every(board, &other["thread"], &other["post"]);
        assert_rpc_err(
            &world.call(member, post_method, post_params).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_FORUM_POST_NOT_FOUND,
        );
        assert_rpc_err(
            &world.call(member, list_method, list_params).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_FORUM_THREAD_NOT_FOUND,
        );
    }
    // an opening post's id names no thread
    assert_rpc_err(
        &world
            .call(
                member,
                "cord_forum_post_list",
                json!({ "cord_id": cord, "space_id": board, "thread_id": ours["post"]["id"] }),
            )
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_FORUM_THREAD_NOT_FOUND,
    );
    assert_eq!(post_count(pool, board).await, 1);
}

/// A removed member is refused by the gate's own read, past any snapshot of
/// the grant.
async fn scenario_a_removed_member_is_refused(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the farewell").await;
    let leaving = seed_actor(pool, "forum_leaving").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    let thread = world.thread(leaving, cord, board, "bye").await;
    let account = account_of(pool, leaving).await;
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_member_remove",
                json!({ "cord_id": cord, "actor_id": leaving }),
            )
            .await,
    );
    let author = CordSpaceWriter {
        cord_id: cord,
        space_id: board,
        actor_id: leaving,
        account_id: account,
    };
    let refused = in_tx!(pool, |tx| query_cord_forum_reply_create(
        &tx,
        &CordForumReplyDraft {
            writer: author,
            parent_id: serde_json::from_value(thread["post"]["id"].clone()).expect("an id"),
            body: "one more",
            nonce: "one-more",
        }
    ));
    assert!(
        matches!(refused, Err(CordForumError::CordNotFound)),
        "{refused:?}"
    );
}

/// A restricted forum space is seen by its listed members and the cord's
/// managers alone; anyone else reads it as missing, for every verb.
async fn scenario_a_restricted_space_is_its_viewers(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let unlisted = seed_actor(pool, "forum_unlisted").await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    let board = world
        .space_with(
            owner,
            cord,
            "forum",
            "the inner board",
            json!({ "restricted": true, "actor_ids": [member] }),
        )
        .await;
    let thread = world.thread(member, cord, board, "inside").await;
    world.reply(owner, cord, board, &thread["post"]).await;
    for (method, params) in [
        (
            "cord_forum_thread_create",
            json!({ "cord_id": cord, "space_id": board, "title": "t", "body": "b", "nonce": "peek" }),
        ),
        (
            "cord_forum_thread_list",
            json!({ "cord_id": cord, "space_id": board, "order": "activity" }),
        ),
        (
            "cord_forum_post_create",
            json!({ "cord_id": cord, "space_id": board, "parent_id": thread["post"]["id"], "body": "b", "nonce": "peek" }),
        ),
        (
            "cord_forum_post_list",
            json!({ "cord_id": cord, "space_id": board, "thread_id": thread["thread"]["id"] }),
        ),
    ] {
        assert_rpc_err(
            &world.call(unlisted, method, params).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_SPACE_NOT_FOUND,
        );
    }
    let (listed, _) = world
        .threads(member, cord, board, json!({ "order": "new" }))
        .await;
    assert_eq!(titles(&listed), ["inside"]);
}

/// A purge of an author keeps their thread and posts, the author nulled on
/// the posts and so on the thread, and the tree under them.
async fn scenario_a_purge_keeps_the_posts(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the guestbook").await;
    let guest = seed_actor(pool, "forum_guest").await;
    add_member(pool, cord, guest, CordRole::Member).await;
    let thread = world.thread(guest, cord, board, "thanks").await;
    let reply = world.reply(owner, cord, board, &thread["post"]).await;
    let theirs = world.reply(guest, cord, board, &reply).await;
    let account = account_of(pool, guest).await;
    Remover::seed(pool)
        .await
        .purge(pool, account)
        .await
        .expect("the purge commits");
    let listed = world
        .posts(owner, cord, board, &thread["thread"], json!({}))
        .await;
    assert_eq!(listed["thread"]["author_id"], Value::Null);
    let mut opening = thread["post"].clone();
    opening["author_id"] = Value::Null;
    let mut kept = theirs;
    kept["author_id"] = Value::Null;
    assert_eq!(listed["posts"], json!([opening, reply, kept]));
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "new" }))
        .await;
    assert_eq!(threads[0]["author_id"], Value::Null);
    assert_eq!(threads[0]["reply_count"], 2);
}

/// The tables' own constraints, on whichever engine runs them: a post's
/// parent must be in its thread and its thread in its space, a thread has one
/// opening post, a post is at depth 0 exactly when it has no parent (the
/// stored depth's agreement with its parent's is the create's, not the
/// tables'), and a deleted post's, thread's, or space's cell's rows go with
/// it, the tree under them included.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_tree_holds_by_its_constraints() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "tree_owner").await;
    let cord = create_cord(pool, "the grove", owner).await.id;
    let board = world.space(owner, cord, "forum", "the grove board").await;
    let other_board = world.space(owner, cord, "forum", "the other board").await;
    let one = world.thread(owner, cord, board, "one").await;
    let two = world.thread(owner, cord, board, "two").await;
    let elsewhere = world.thread(owner, cord, other_board, "elsewhere").await;
    let a = world.reply(owner, cord, board, &one["post"]).await;
    let b = world.reply(owner, cord, board, &a).await;
    world.reply(owner, cord, board, &two["post"]).await;
    let id = |v: &Value| -> Uuid { serde_json::from_value(v["id"].clone()).expect("an id") };

    let client = pool.get().await.expect("pool.get");
    let insert = "INSERT INTO cord_forum_post (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce)
                  VALUES ($1, $2, $3, $4, $5, $6, 'x', $7)";
    // each refused by the constraint it breaks, by its SQLSTATE
    let refused = |what: &'static str, code: &'static str| {
        move |r: Result<u64, fuz_db::tokio_postgres::Error>| {
            let e = r.expect_err(what);
            assert_eq!(
                e.code().map(fuz_db::tokio_postgres::error::SqlState::code),
                Some(code),
                "{what}: {e}"
            );
        }
    };
    let (foreign_key, unique, check) = ("23503", "23505", "23514");
    // a parent in another thread
    refused("a parent in another thread", foreign_key)(
        client
            .execute(
                insert,
                &[
                    &board,
                    &id(&two["thread"]),
                    &Some(id(&a)),
                    &2_i32,
                    &100_i64,
                    &owner,
                    &"n1",
                ],
            )
            .await,
    );
    // a thread in another space, replying in it
    refused("a thread in another space", foreign_key)(
        client
            .execute(
                insert,
                &[
                    &board,
                    &id(&elsewhere["thread"]),
                    &Some(id(&elsewhere["post"])),
                    &1_i32,
                    &101_i64,
                    &owner,
                    &"n2",
                ],
            )
            .await,
    );
    // a second opening post
    refused("a second opening post", unique)(
        client
            .execute(
                insert,
                &[
                    &board,
                    &id(&one["thread"]),
                    &None::<Uuid>,
                    &0_i32,
                    &102_i64,
                    &owner,
                    &"n3",
                ],
            )
            .await,
    );
    // a reply at depth 0, and an opening post below it
    refused("a reply at depth 0", check)(
        client
            .execute(
                insert,
                &[
                    &board,
                    &id(&one["thread"]),
                    &Some(id(&a)),
                    &0_i32,
                    &103_i64,
                    &owner,
                    &"n4",
                ],
            )
            .await,
    );
    // a number the space gave out already
    refused("a repeated number", unique)(
        client
            .execute(
                insert,
                &[
                    &board,
                    &id(&one["thread"]),
                    &Some(id(&a)),
                    &2_i32,
                    &1_i64,
                    &owner,
                    &"n5",
                ],
            )
            .await,
    );
    // a well-placed one is taken
    client
        .execute(
            insert,
            &[
                &board,
                &id(&one["thread"]),
                &Some(id(&b)),
                &3_i32,
                &104_i64,
                &owner,
                &"n6",
            ],
        )
        .await
        .expect("a post in its place");

    let count = |sql: &'static str, space: Uuid| {
        let pool = pool.clone();
        async move {
            pool.get()
                .await
                .expect("pool.get")
                .query_one(sql, &[&space])
                .await
                .expect("count")
                .get::<_, i64>(0)
        }
    };
    let posts = "SELECT count(*) FROM cord_forum_post WHERE space_id = $1";
    let threads = "SELECT count(*) FROM cord_forum_thread WHERE space_id = $1";
    assert_eq!(count(posts, board).await, 6);
    // a reply's delete takes the tree under it
    client
        .execute("DELETE FROM cord_forum_post WHERE id = $1", &[&id(&a)])
        .await
        .expect("delete a reply");
    assert_eq!(count(posts, board).await, 3);
    // a thread's delete takes its posts
    client
        .execute(
            "DELETE FROM cord_forum_thread WHERE id = $1",
            &[&id(&two["thread"])],
        )
        .await
        .expect("delete a thread");
    assert_eq!(count(posts, board).await, 1);
    assert_eq!(count(threads, board).await, 1);
    // the space's cell's delete takes its counter, threads, and posts
    client
        .execute("DELETE FROM cell WHERE id = $1", &[&board])
        .await
        .expect("delete the space's cell");
    assert_eq!(count(posts, board).await, 0);
    assert_eq!(count(threads, board).await, 0);
    assert_eq!(last_seq(pool, board).await, None);
    assert_eq!(count(posts, other_board).await, 1);
}

/// A forum write and a delete of its space meet at the counter, on real row
/// locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_and_a_delete_of_its_space_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_delete_waits_out_a_write_at_the_counter(&world).await;
    scenario_a_write_after_the_delete_finds_no_space(&world).await;
}

/// A board owned by a fresh owner, and the author's handle on it.
async fn board_of(world: &World, prefix: &str) -> (Uuid, Uuid, Uuid, CordSpaceWriter) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let account = account_of(pool, owner).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    let board = world.space(owner, cord, "forum", "the board").await;
    (
        owner,
        cord,
        board,
        CordSpaceWriter {
            cord_id: cord,
            space_id: board,
            actor_id: owner,
            account_id: account,
        },
    )
}

/// The write holds the counter first: the delete, through the verb, waits
/// on it, and the thread lands before the delete commits.
async fn scenario_a_delete_waits_out_a_write_at_the_counter(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, author) = board_of(world, "forum_write_then_delete").await;
    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    query_cord_forum_thread_create(
        &write,
        &CordForumThreadDraft {
            writer: author,
            title: "last word",
            body: "last word",
            nonce: "last-word",
        },
    )
    .await
    .expect("the write");
    let deleting = tokio::spawn({
        let pool = pool.clone();
        let options = Arc::clone(&world.options);
        async move {
            let account = account_of(&pool, owner).await;
            perform_as(
                &options,
                "cord_space_delete",
                json!({ "cord_id": cord, "space_id": board }),
                account,
                CredentialType::Session,
            )
            .await
        }
    });
    until_blocked_by(pool, write_pid, "the delete waits at the counter").await;
    write.commit().await.expect("the write commits");
    assert_rpc_ok(deleting.await.expect("the delete task"));
    assert_eq!(post_count(pool, board).await, 1);
}

/// The delete holds the counter first (the verb's steps, held open: the
/// space's cell, then its kind's rows): a reply passes the gate, which still
/// sees the space, waits at the counter, and then finds none, so it writes
/// nothing.
async fn scenario_a_write_after_the_delete_finds_no_space(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, author) = board_of(world, "forum_delete_then_write").await;
    let thread = world.thread(owner, cord, board, "first").await;
    let parent: Uuid = serde_json::from_value(thread["post"]["id"].clone()).expect("an id");
    let mut delete_client = pool.get().await.expect("pool.get");
    let delete = delete_client.transaction().await.expect("begin");
    let delete_pid = backend_pid(&delete).await;
    query_cord_space_delete(&delete, cord, board, owner, CordKindMounts::ALL)
        .await
        .expect("the space's delete");
    query_cord_space_counter_delete(&delete, CordCountedKind::Forum, board)
        .await
        .expect("the counter's delete");
    let writing = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_forum_reply_create(
                &tx,
                &CordForumReplyDraft {
                    writer: author,
                    parent_id: parent,
                    body: "too late",
                    nonce: "too-late",
                }
            ))
        }
    });
    until_blocked_by(pool, delete_pid, "the write waits at the counter").await;
    delete.commit().await.expect("the delete commits");
    let written = writing.await.expect("the write task");
    assert!(
        matches!(written, Err(CordForumError::SpaceNotFound)),
        "{written:?}"
    );
    assert_eq!(post_count(pool, board).await, 1);
}

/// A forum write and a change to who sees its space meet at the space's
/// counter (`CordKinds::lock_space_audience`'s forum arm), on real row
/// locks, which only PostgreSQL shows waiting: a listed member's thread or
/// reply whose gate read came before they were taken off the list waits at
/// the counter, then re-checks them against the audience it reads there and
/// is refused, as the gate would have after the change, so nothing lands in
/// the space by someone who can't see it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_and_a_visibility_change_meet_at_the_counter() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    for reply in [false, true] {
        scenario_a_write_by_someone_taken_off_meanwhile_is_refused(&world, reply).await;
    }
    scenario_a_change_after_the_write_waits_for_it(&world).await;
}

/// The write holds the counter first: the change, through the verb (its
/// lock on the space's audience, the forum's arm), waits on it, and the
/// thread lands before the change commits.
async fn scenario_a_change_after_the_write_waits_for_it(world: &World) {
    let pool = &world.pool;
    let owner = seed_actor(pool, "write_then_change_owner").await;
    let listed = seed_actor(pool, "write_then_change_listed").await;
    let account = account_of(pool, listed).await;
    let cord = create_cord(pool, "write then change", owner).await.id;
    add_member(pool, cord, listed, CordRole::Member).await;
    let board = world
        .space_with(
            owner,
            cord,
            "forum",
            "a closed board",
            json!({ "restricted": true, "actor_ids": [listed] }),
        )
        .await;
    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    query_cord_forum_thread_create(
        &write,
        &CordForumThreadDraft {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: board,
                actor_id: listed,
                account_id: account,
            },
            title: "in time",
            body: "in time",
            nonce: "in-time",
        },
    )
    .await
    .expect("the write");
    let changing = tokio::spawn({
        let pool = pool.clone();
        let options = Arc::clone(&world.options);
        async move {
            let account = account_of(&pool, owner).await;
            perform_as(
                &options,
                "cord_space_member_remove",
                json!({ "cord_id": cord, "space_id": board, "actor_ids": [listed] }),
                account,
                CredentialType::Session,
            )
            .await
        }
    });
    until_blocked_by(pool, write_pid, "the change waits at the counter").await;
    write.commit().await.expect("the write commits");
    assert_rpc_ok(changing.await.expect("the change task"));
    assert_eq!(post_count(pool, board).await, 1);
}

async fn scenario_a_write_by_someone_taken_off_meanwhile_is_refused(world: &World, reply: bool) {
    let pool = &world.pool;
    let prefix = if reply {
        "taken_off_reply"
    } else {
        "taken_off_thread"
    };
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let listed = seed_actor(pool, &format!("{prefix}_listed")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, listed, CordRole::Member).await;
    let board = world
        .space_with(
            owner,
            cord,
            "forum",
            "a closed board",
            json!({ "restricted": true, "actor_ids": [listed] }),
        )
        .await;
    let thread = world.thread(owner, cord, board, "inside").await;
    let mut change_client = pool.get().await.expect("pool.get");
    let change = change_client.transaction().await.expect("begin");
    let change_pid = backend_pid(&change).await;
    let locked = query_cord_space_lock_for_visibility(
        &change,
        cord,
        board,
        owner,
        &[listed],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(&change, CordCountedKind::Forum, board)
        .await
        .expect("the audience lock");
    query_cord_space_members_remove(&change, &locked, &[listed])
        .await
        .expect("off the list");
    let (method, params) = if reply {
        (
            "cord_forum_post_create",
            json!({ "cord_id": cord, "space_id": board, "parent_id": thread["post"]["id"], "body": "sneaky", "nonce": "sneaky" }),
        )
    } else {
        (
            "cord_forum_thread_create",
            json!({ "cord_id": cord, "space_id": board, "title": "sneaky", "body": "sneaky", "nonce": "sneaky" }),
        )
    };
    let writing = tokio::spawn({
        let pool = pool.clone();
        let options = Arc::clone(&world.options);
        async move {
            let account = account_of(&pool, listed).await;
            perform_as(&options, method, params, account, CredentialType::Session).await
        }
    });
    until_blocked_by(pool, change_pid, "the write waits at the counter").await;
    change.commit().await.expect("the change commits");
    let written = writing.await.expect("the write task");
    assert_eq!(
        rpc_refusal(&written),
        (StatusCode::NOT_FOUND, Some(ERROR_CORD_SPACE_NOT_FOUND))
    );
    assert_eq!(post_count(pool, board).await, 1);
    assert_eq!(last_seq(pool, board).await, Some(1));
}

/// Start a thread in `author`'s space under `nonce`, in `client`'s
/// transaction.
async fn write_thread<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    author: CordSpaceWriter,
    title: &str,
    nonce: &str,
) -> Result<cord_server::cord_forum_queries::CordForumThreadCreated, CordForumError> {
    query_cord_forum_thread_create(
        client,
        &CordForumThreadDraft {
            writer: author,
            title,
            body: title,
            nonce,
        },
    )
    .await
}

/// Reply to `parent` in `author`'s space under `nonce`, in `client`'s
/// transaction.
async fn write_reply<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    author: CordSpaceWriter,
    parent: Uuid,
    nonce: &str,
) -> Result<cord_server::cord_forum_queries::CordForumReplyCreated, CordForumError> {
    query_cord_forum_reply_create(
        client,
        &CordForumReplyDraft {
            writer: author,
            parent_id: parent,
            body: "a reply",
            nonce,
        },
    )
    .await
}

/// `author` on another space of theirs.
const fn in_space(author: CordSpaceWriter, space_id: Uuid) -> CordSpaceWriter {
    CordSpaceWriter { space_id, ..author }
}

/// Two writes to one forum space meet at its counter: the second waits for
/// the first to commit and takes the next number; a write to another space
/// doesn't wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn forum_writes_to_one_space_wait_at_its_counter() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (owner, cord, board, author) = board_of(&world, "forum_counter").await;
    let elsewhere = world.space(owner, cord, "forum", "the side").await;

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = write_thread(&first, author, "first", "first")
        .await
        .expect("the first write");
    // another space's counter is its own
    let aside = in_tx!(pool, |tx| write_thread(
        &tx,
        in_space(author, elsewhere),
        "aside",
        "aside"
    ))
    .expect("a write elsewhere doesn't wait");
    assert_eq!(aside.thread.seq, 1);
    let second = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_thread(&tx, author, "second", "second")) }
    });
    until_blocked_by(pool, first_pid, "the second write waits at the counter").await;
    first.commit().await.expect("the first commits");
    let second = second.await.expect("the task").expect("the second commits");
    assert_eq!((held.thread.seq, second.thread.seq), (1, 2));
    assert_eq!(last_seq(pool, board).await, Some(2));
}

/// Two writes with one nonce from one author meet at the counter: the
/// second waits for the first to commit, then answers its post, writing
/// nothing; a thread's and a reply's alike.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_repeated_forum_nonce_waits_at_the_counter_and_finds_the_first() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (_, _, board, author) = board_of(&world, "forum_repeat").await;

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = write_thread(&first, author, "first", "echo")
        .await
        .expect("the first write");
    assert!(held.written.is_some());
    let repeat = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_thread(&tx, author, "again", "echo")) }
    });
    until_blocked_by(pool, first_pid, "the repeat waits at the counter").await;
    first.commit().await.expect("the first commits");
    let repeated = repeat.await.expect("the task").expect("the repeat commits");
    assert!(repeated.written.is_none());
    assert_eq!(repeated.post, held.post);
    assert_eq!(repeated.thread.id, held.thread.id);

    let parent = held.post.id;
    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = write_reply(&first, author, parent, "echo-reply")
        .await
        .expect("the first reply");
    assert!(held.written.is_some());
    let repeat = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_reply(&tx, author, parent, "echo-reply")) }
    });
    until_blocked_by(pool, first_pid, "the repeated reply waits at the counter").await;
    first.commit().await.expect("the first commits");
    let repeated = repeat.await.expect("the task").expect("the repeat commits");
    assert_eq!(repeated.written, None);
    assert_eq!(repeated.post, held.post);
    assert_eq!(post_count(pool, board).await, 2);
    assert_eq!(last_seq(pool, board).await, Some(2));
}

/// Two replies to one thread: the second waits for the first, and the
/// thread's activity ends at the later one's number with both counted.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn two_replies_to_one_thread_both_count() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (owner, cord, board, author) = board_of(&world, "forum_two_replies").await;
    let thread = world.thread(owner, cord, board, "the topic").await;
    let opening: Uuid = serde_json::from_value(thread["post"]["id"].clone()).expect("an id");

    let mut first_client = pool.get().await.expect("pool.get");
    let first = first_client.transaction().await.expect("begin");
    let first_pid = backend_pid(&first).await;
    let held = write_reply(&first, author, opening, "one")
        .await
        .expect("the first reply");
    let second = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_reply(&tx, author, opening, "two")) }
    });
    until_blocked_by(pool, first_pid, "the second reply waits on the first").await;
    first.commit().await.expect("the first commits");
    let second = second.await.expect("the task").expect("the second commits");
    assert!(second.post.seq > held.post.seq);
    // each answers its thread as it left it, the second counting the first
    let counts = |written: Option<CordForumReplyWritten>| {
        let thread = written.expect("a new reply").thread;
        (thread.reply_count, thread.activity_seq)
    };
    assert_eq!(counts(held.written), (1, held.post.seq));
    assert_eq!(counts(second.written), (2, second.post.seq));
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "new" }))
        .await;
    assert_eq!(threads[0]["reply_count"], 2);
    assert_eq!(threads[0]["activity_seq"], second.post.seq);
}

/// The races between a forum write and a purge of its author, on real row
/// locks, which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_forum_write_and_a_purge_of_its_author_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_forum_write_waits_out_a_purge_of_its_author(&world).await;
    scenario_a_purge_waits_out_a_forum_write_of_its_author(&world).await;
    scenario_a_purge_of_the_parents_author_waits_out_a_reply(&world).await;
}

/// A member of a fresh board with an account of their own, and their
/// handle on it.
async fn member_of_board(world: &World, prefix: &str) -> (Uuid, Uuid, Uuid, Uuid, CordSpaceWriter) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let (account, member) =
        fuz_testing::seed_account_actor(pool, &format!("{prefix}_member")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let board = world.space(owner, cord, "forum", "the board").await;
    (
        owner,
        cord,
        board,
        account,
        CordSpaceWriter {
            cord_id: cord,
            space_id: board,
            actor_id: member,
            account_id: account,
        },
    )
}

/// The purge holds the author's account first: the write waits on it
/// holding nothing, then finds no member and writes nothing.
async fn scenario_a_forum_write_waits_out_a_purge_of_its_author(world: &World) {
    let pool = &world.pool;
    let (_, _, board, account, author) = member_of_board(world, "forum_purge_first").await;
    let remover = Remover::seed(pool).await;
    let mut purge_client = pool.get().await.expect("pool.get");
    let purge = purge_client.transaction().await.expect("begin");
    let purge_pid = backend_pid(&purge).await;
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let writing = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_thread(&tx, author, "am I here?", "here")) }
    });
    until_blocked_by(pool, purge_pid, "the write waits on the author's account").await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    let written = writing.await.expect("the write task");
    assert!(
        matches!(written, Err(CordForumError::CordNotFound)),
        "{written:?}"
    );
    assert_eq!(post_count(pool, board).await, 0);
    assert_eq!(last_seq(pool, board).await, Some(0));
}

/// The write holds the author's account first: the purge waits on it, then
/// commits after it, nulling the new thread's author.
async fn scenario_a_purge_waits_out_a_forum_write_of_its_author(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, account, author) = member_of_board(world, "forum_write_first").await;
    let mut write_client = pool.get().await.expect("pool.get");
    let write = write_client.transaction().await.expect("begin");
    let write_pid = backend_pid(&write).await;
    let written = write_thread(&write, author, "just in time", "in-time")
        .await
        .expect("the write");
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, write_pid, "the purge waits on the write").await;
    write.commit().await.expect("the write commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "new" }))
        .await;
    assert_eq!(threads[0]["id"], json!(written.thread.id));
    assert_eq!(threads[0]["author_id"], Value::Null);
    assert_eq!(threads[0]["title"], "just in time");
}

/// A reply holds its parent's row `KEY SHARE` through its foreign key, and
/// the parent's author is in the nonce's unique index, so a purge of that
/// author, whose null is a key update, waits for the reply to commit, then
/// nulls the parent's author under it.
async fn scenario_a_purge_of_the_parents_author_waits_out_a_reply(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, account, author) = member_of_board(world, "forum_parent_purge").await;
    let opened =
        in_tx!(pool, |tx| write_thread(&tx, author, "the parent", "parent")).expect("the parent");
    let owner_author = CordSpaceWriter {
        actor_id: owner,
        account_id: account_of(pool, owner).await,
        ..author
    };
    let mut reply_client = pool.get().await.expect("pool.get");
    let reply = reply_client.transaction().await.expect("begin");
    let reply_pid = backend_pid(&reply).await;
    let replied = write_reply(&reply, owner_author, opened.post.id, "below")
        .await
        .expect("the reply");
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    until_blocked_by(pool, reply_pid, "the purge waits at the parent's row").await;
    reply.commit().await.expect("the reply commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    let posts = world
        .posts(
            owner,
            cord,
            board,
            &json!({ "id": opened.thread.id }),
            json!({}),
        )
        .await;
    assert_eq!(posts["posts"][0]["author_id"], Value::Null);
    assert_eq!(posts["posts"][1]["id"], json!(replied.post.id));
    assert_eq!(posts["posts"][1]["author_id"], json!(owner));
}
