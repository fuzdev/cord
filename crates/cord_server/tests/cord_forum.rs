//! Database tests for forum spaces, their threads, and their posts
//! (`cord_server::cord_forum_queries`, `cord_forum_actions`), and for the
//! migration that gave a forum its change numbers.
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
//! posts with the author nulled. An edit keeps what it replaced, title
//! included, and a delete erases it all and leaves a tombstone with the replies
//! below it; who may do either follows chat's tiers, and only what a manager
//! does to another's words, or to a thread, is audited, with ids alone. A
//! thread whose every post is deleted is gone from each list and read but the
//! change list. In a locked thread a plain member neither replies nor edits,
//! and still deletes. Every write that changes something takes the space's
//! next change number and stamps what it touched, one that changes nothing
//! takes none, and a reader who starts from a page and reads on by change ends
//! with what a fresh read answers, whatever was written meanwhile. A post's
//! body mentions the live members who see the space that it names, never its
//! title, its author's account, a stranger, or past the cap, answered by every
//! write, repeat, and list; an edit resolves them afresh, the same words
//! reaching someone new a change; a delete drops them and a purge takes the
//! purged member's. And the
//! tables' own constraints hold a post
//! in its thread and space, one opening post per thread, and cascade a
//! thread's tree, on whichever engine runs them. On PostgreSQL only, two
//! writes to one space, a repeated nonce, a write and a delete of its space,
//! and a write and a change closing the space to its author wait each other
//! out at the counter; two replies to one thread both count; every write
//! waits there for the one before it, and then numbers itself after it and
//! judges the thread by what that left; a page read beside an uncommitted
//! write neither shows it nor counts its number; and a write and a purge of
//! its author wait each other out at the author's account, a delete and a
//! purge of the post's author there too, and a reply and a purge of its
//! parent's author at the parent's row; a post mentioning a member and a purge
//! of that member wait each other out at their account, and so do a delete of
//! the post and the purge, and an edit dropping a name that mentions two actors
//! of one account, never at a mention row; and a write mentioning a
//! member taken off the space while it waits at the counter mentions only
//! who the audience read there reaches.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, on a database over the full chain
//! (`crate::common::full_chain_db`).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use crate::common::{
    CordCallResult, CordDispatcher, DB, Remover, account_of, add_member, commit_once_waited_on,
    create_cord, full_chain_db, held_tx, postgres_full_chain_db, purge_first, purge_second,
    seed_actor, with_params,
};
use axum::http::StatusCode;
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_forum_actions::{
    ERROR_CORD_FORUM_POST_BODY_INVALID, ERROR_CORD_FORUM_POST_FORBIDDEN,
    ERROR_CORD_FORUM_POST_NOT_FOUND, ERROR_CORD_FORUM_THREAD_FORBIDDEN,
    ERROR_CORD_FORUM_THREAD_LOCKED, ERROR_CORD_FORUM_THREAD_NOT_FOUND,
    ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
};
use cord_server::cord_forum_queries::{
    CORD_FORUM_POST_MAX, CORD_FORUM_THREAD_TITLE_LENGTH_MAX, CordForumError, CordForumPostTarget,
    CordForumReplyDraft, CordForumReplyWritten, CordForumThreadDraft, CordForumThreadFlags,
    query_cord_forum_post_delete, query_cord_forum_post_update, query_cord_forum_reply_create,
    query_cord_forum_thread_create, query_cord_forum_thread_update,
};
use cord_server::cord_mention_queries::CORD_MENTION_MAX;
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_counter_queries::{
    CordCountedKind, query_cord_space_counter_audience_lock, query_cord_space_counter_delete,
};
use cord_server::cord_space_queries::{
    CordKindMounts, query_cord_space_delete, query_cord_space_lock_for_visibility,
    query_cord_space_members_remove,
};
use cord_server::cord_space_write::CordSpaceWriter;
use fuz_db::Pool;
use fuz_testing::{assert_rpc_err, assert_rpc_ok, in_tx, rpc_refusal};
use serde_json::{Value, json};
use uuid::Uuid;

/// The dispatcher every kind is mounted on, and the forum's verbs through it.
struct World(CordDispatcher);

impl std::ops::Deref for World {
    type Target = CordDispatcher;

    fn deref(&self) -> &CordDispatcher {
        &self.0
    }
}

impl World {
    fn new(pool: Pool) -> Self {
        Self(CordDispatcher::new(pool))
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
        self.create_space(
            owner,
            with_params(
                json!({ "cord_id": cord, "kind": kind, "name": name }),
                extra,
            ),
        )
        .await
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
        let params = with_params(json!({ "cord_id": cord, "space_id": space }), page);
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
        let params = with_params(
            json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"] }),
            page,
        );
        assert_rpc_ok(self.call(actor, "cord_forum_post_list", params).await)
    }

    /// Edit `post` to `words` (`body`, and `title` when given) as `actor`.
    async fn edit(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        post: &Value,
        words: Value,
    ) -> CordCallResult {
        let params = with_params(
            json!({ "cord_id": cord, "space_id": space, "post_id": post["id"] }),
            words,
        );
        self.call(actor, "cord_forum_post_update", params).await
    }

    /// Delete `post` as `actor`.
    async fn delete(&self, actor: Uuid, cord: Uuid, space: Uuid, post: &Value) -> CordCallResult {
        self.call(
            actor,
            "cord_forum_post_delete",
            json!({ "cord_id": cord, "space_id": space, "post_id": post["id"] }),
        )
        .await
    }

    /// Set `flags` on `thread` as `actor`.
    async fn flag(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        thread: &Value,
        flags: Value,
    ) -> CordCallResult {
        let params = with_params(
            json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"] }),
            flags,
        );
        self.call(actor, "cord_forum_thread_update", params).await
    }

    /// Try a reply to `parent` as `actor`, under `nonce`.
    async fn try_reply(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        parent: &Value,
        nonce: &str,
    ) -> CordCallResult {
        self.call(
            actor,
            "cord_forum_post_create",
            json!({
                "cord_id": cord,
                "space_id": space,
                "parent_id": parent["id"],
                "body": "a reply",
                "nonce": nonce,
            }),
        )
        .await
    }

    /// What changed past `after` in `space`, or in `thread` when given, read
    /// `limit` at a time until there's no more: the rows in the order they
    /// came, and the change number the last page was read at.
    async fn changes(
        &self,
        actor: Uuid,
        cord: Uuid,
        space: Uuid,
        thread: Option<&Value>,
        mut after: i64,
        limit: usize,
    ) -> (Vec<Value>, i64) {
        let (method, rows) = match thread {
            Some(_) => ("cord_forum_post_change_list", "posts"),
            None => ("cord_forum_thread_change_list", "threads"),
        };
        let mut all = Vec::new();
        loop {
            let mut params = json!({ "cord_id": cord, "space_id": space, "after_changed_seq": after, "limit": limit });
            if let Some(thread) = thread {
                params["thread_id"] = thread["id"].clone();
            }
            let page = assert_rpc_ok(self.call(actor, method, params).await);
            let listed = page[rows].as_array().expect("a list");
            for row in listed {
                let changed_seq = change_of(row);
                assert!(changed_seq > after, "{method} reads in the order of change");
                after = changed_seq;
            }
            all.extend(listed.iter().cloned());
            if page["has_more"] == false {
                return (all, page["last_change"].as_i64().expect("last_change"));
            }
            assert_eq!(listed.len(), limit);
        }
    }
}

/// `row`'s change number.
fn change_of(row: &Value) -> i64 {
    row["changed_seq"].as_i64().expect("changed_seq")
}

/// The ids of `rows`, in order.
fn ids(rows: &[Value]) -> Vec<&Value> {
    rows.iter().map(|row| &row["id"]).collect()
}

fn uuid_of(row: &Value) -> Uuid {
    serde_json::from_value(row["id"].clone()).expect("an id")
}

/// The newest change number `space` has given out.
async fn last_change(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT last_change FROM cord_forum_space WHERE space_id = $1",
            &[&space],
        )
        .await
        .expect("read the counter")
        .get(0)
}

/// What the edits of `post` replaced, the oldest first: each one's number,
/// title, and body.
async fn revisions(pool: &Pool, post: &Value) -> Vec<(i32, Option<String>, String)> {
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT revision, title, body FROM cord_forum_revision
             WHERE post_id = $1 ORDER BY revision",
            &[&uuid_of(post)],
        )
        .await
        .expect("read the revisions")
        .iter()
        .map(|row| (row.get(0), row.get(1), row.get(2)))
        .collect()
}

/// The metadata of every `event` audited in `space`, the oldest first.
async fn audits(pool: &Pool, event: &str, space: Uuid) -> Vec<Value> {
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT metadata::text FROM audit_log
             WHERE event_type = $1 AND metadata->>'space_id' = $2
             ORDER BY seq",
            &[&event, &space.to_string()],
        )
        .await
        .expect("read the audit log")
        .iter()
        .map(|row| serde_json::from_str(&row.get::<_, String>(0)).expect("metadata"))
        .collect()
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

/// Editing, deleting, locking, and pinning, and reading what they changed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forum_posts_and_threads_change() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "change_owner").await;
    let member = seed_actor(pool, "change_member").await;
    let cord = create_cord(pool, "the workshop", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_an_edit_keeps_what_it_replaced(&world, cord, owner, member).await;
    scenario_only_the_author_edits(&world, cord, owner, member).await;
    scenario_a_delete_leaves_a_tombstone(&world, cord, owner, member).await;
    scenario_who_deletes_whose(&world, cord, owner).await;
    scenario_a_thread_with_no_post_left_is_gone(&world, cord, owner, member).await;
    scenario_a_locked_thread(&world, cord, owner, member).await;
    scenario_who_pins_and_locks(&world, cord, owner, member).await;
    scenario_the_change_lists(&world, cord, owner, member).await;
    scenario_a_reply_changes_its_thread(&world, cord, owner).await;
    scenario_a_thread_read_in_pages_reads_on_from_the_first(&world, cord, owner).await;
}

/// An edit replaces the body, and an opening post's title when one is given,
/// keeps both as they were as a revision, and stamps the post and its thread
/// with one change number, moving nothing else of the thread. An edit that
/// changes nothing takes no number; a reply takes no title. None is audited.
async fn scenario_an_edit_keeps_what_it_replaced(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the drafts").await;
    let started = world.thread(member, cord, board, "the plan").await;
    let opening = &started["post"];
    let reply = world.reply(member, cord, board, opening).await;
    let before = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await["thread"]
        .clone();
    assert_eq!(change_of(&before), 2);

    // the body alone leaves the title
    let edited = assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                opening,
                json!({ "body": " a better plan " }),
            )
            .await,
    );
    let (thread, post) = (&edited["thread"], &edited["post"]);
    assert_eq!(post["body"], "a better plan");
    assert_eq!(post["revision"], 1);
    assert_ne!(post["edited_at"], Value::Null);
    assert_eq!(post["deleted_at"], Value::Null);
    assert_eq!((change_of(post), change_of(thread)), (3, 3));
    let mut expected = before;
    expected["changed_seq"] = json!(3);
    assert_eq!(*thread, expected, "nothing else of the thread moves");

    // then the title with it, which the thread answers
    let edited = assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                opening,
                json!({ "body": "a better plan", "title": " the real plan " }),
            )
            .await,
    );
    assert_eq!(edited["thread"]["title"], "the real plan");
    assert_eq!(edited["post"]["revision"], 2);
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["thread"], edited["thread"]);
    assert_eq!(listed["posts"], json!([edited["post"], reply]));
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "activity" }))
        .await;
    assert_eq!(threads, [edited["thread"].clone()]);
    let kept = |revision: i32, title: Option<&str>, body: &str| {
        (revision, title.map(str::to_owned), body.to_owned())
    };
    assert_eq!(
        revisions(pool, opening).await,
        [
            kept(0, Some("the plan"), "about the plan"),
            kept(1, Some("the plan"), "a better plan"),
        ]
    );

    // the same words, trimmed, change nothing and take no number
    for words in [
        json!({ "body": " a better plan" }),
        json!({ "body": "a better plan", "title": "the real plan " }),
    ] {
        let again = assert_rpc_ok(world.edit(member, cord, board, opening, words).await);
        assert_eq!(again, edited);
    }
    assert_eq!(last_change(pool, board).await, 4);
    assert_eq!(revisions(pool, opening).await.len(), 2);

    // a reply has no title to give, and none is kept
    for title in ["t", "the real plan"] {
        assert_rpc_err(
            &world
                .edit(
                    member,
                    cord,
                    board,
                    &reply,
                    json!({ "body": "r", "title": title }),
                )
                .await,
            StatusCode::BAD_REQUEST,
            ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
        );
    }
    let edited = assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                &reply,
                json!({ "body": "a longer reply" }),
            )
            .await,
    );
    assert_eq!(edited["post"]["body"], "a longer reply");
    assert_eq!(
        (change_of(&edited["post"]), change_of(&edited["thread"])),
        (5, 5)
    );
    assert_eq!(revisions(pool, &reply).await, [kept(0, None, "a reply")]);
    // an edit numbers no post
    assert_eq!(last_seq(pool, board).await, Some(2));
    assert_eq!(world.reply(owner, cord, board, opening).await["seq"], 3);
    assert_eq!(
        audits(pool, "cord_forum_post_update", board).await,
        Vec::<Value>::new()
    );
}

/// Nobody edits another's post, whatever their role, or a purged author's,
/// and a deleted one is not found, to its author too.
async fn scenario_only_the_author_edits(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the signed").await;
    let started = world.thread(member, cord, board, "mine").await;
    let guest = seed_actor(pool, "change_guest").await;
    add_member(pool, cord, guest, CordRole::Member).await;
    let guests = world.reply(guest, cord, board, &started["post"]).await;
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, guest).await)
        .await
        .expect("the purge commits");
    for (editor, post) in [
        (owner, &started["post"]),
        (owner, &guests),
        (member, &guests),
    ] {
        assert_rpc_err(
            &world
                .edit(editor, cord, board, post, json!({ "body": "not yours" }))
                .await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_FORUM_POST_FORBIDDEN,
        );
    }
    let gone = world.reply(member, cord, board, &started["post"]).await;
    assert_rpc_ok(world.delete(member, cord, board, &gone).await);
    let numbered = last_change(pool, board).await;
    for editor in [member, owner] {
        assert_rpc_err(
            &world
                .edit(editor, cord, board, &gone, json!({ "body": "back" }))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_FORUM_POST_NOT_FOUND,
        );
    }
    assert_eq!(last_change(pool, board).await, numbered);
}

/// A delete erases the post's words, its title, and every earlier version,
/// and leaves a tombstone in its place with the replies below it; its thread
/// counts one post fewer alive and moves nothing else. Its author's repeat
/// changes nothing, and neither is audited. A reply to a deleted post is
/// taken.
async fn scenario_a_delete_leaves_a_tombstone(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the regrets").await;
    let started = world.thread(member, cord, board, "oops").await;
    let opening = &started["post"];
    let reply = world.reply(owner, cord, board, opening).await;
    assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                opening,
                json!({ "body": "oops, I said", "title": "oh no" }),
            )
            .await,
    );
    let before = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await["thread"]
        .clone();
    assert_eq!(before["live_count"], 2);

    let deleted = assert_rpc_ok(world.delete(member, cord, board, opening).await);
    let post = &deleted["post"];
    assert_eq!(post["body"], "");
    assert_ne!(post["deleted_at"], Value::Null);
    assert_eq!(post["deleted_by_author"], true);
    assert_eq!(post["revision"], 2);
    assert_eq!(post["author_id"], json!(member));
    assert_eq!(post["seq"], opening["seq"]);
    let mut expected = before;
    expected["title"] = json!("");
    expected["live_count"] = json!(1);
    expected["changed_seq"] = json!(4);
    assert_eq!(
        deleted["thread"], expected,
        "nothing else of the thread moves"
    );
    assert_eq!(change_of(post), 4);
    assert_eq!(revisions(pool, opening).await, []);

    // the thread stands while a post does, the reply still below its parent
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["posts"], json!([post, reply]));
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "activity" }))
        .await;
    assert_eq!(threads, [deleted["thread"].clone()]);

    // a repeat changes nothing
    assert_eq!(
        assert_rpc_ok(world.delete(member, cord, board, opening).await),
        deleted
    );
    assert_eq!(last_change(pool, board).await, 4);
    assert_eq!(
        audits(pool, "cord_forum_post_delete", board).await,
        Vec::<Value>::new()
    );
    // a reply to the tombstone is taken, and counted
    let late = world.reply(member, cord, board, opening).await;
    assert_eq!((&late["depth"], &late["seq"]), (&json!(1), &json!(3)));
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["thread"]["reply_count"], 2);
    assert_eq!(listed["thread"]["live_count"], 2);
}

/// Owners and stewards delete others' posts by the tiers a chat delete
/// weighs, against the author's role now, or a former author's newest grant's:
/// an owner anyone's, a steward only a plain member's, current or former, and
/// either a purged author's; a plain member no one's. Each is audited with ids
/// alone, once, and says the author didn't take it down. A repeat changes
/// nothing for those who could delete it, and anyone else is refused.
async fn scenario_who_deletes_whose(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the floor").await;
    let steward = seed_actor(pool, "change_steward").await;
    let bystander = seed_actor(pool, "change_bystander").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, bystander, CordRole::Member).await;
    let started = world.thread(owner, cord, board, "everyone").await;
    // each author writes one reply for the steward to try and one for the
    // owner, then the former ones leave and the purged one is purged
    let mut authored = Vec::new();
    for (name, role, steward_may) in [
        ("change_co_owner", CordRole::Owner, false),
        ("change_other_steward", CordRole::Steward, false),
        ("change_other_member", CordRole::Member, true),
        ("change_former_owner", CordRole::Owner, false),
        ("change_former_steward", CordRole::Steward, false),
        ("change_former_member", CordRole::Member, true),
        ("change_purged", CordRole::Member, true),
    ] {
        let author = seed_actor(pool, name).await;
        add_member(pool, cord, author, role).await;
        let for_steward = world.reply(author, cord, board, &started["post"]).await;
        let for_owner = world.reply(author, cord, board, &started["post"]).await;
        if name.starts_with("change_former") {
            assert_rpc_ok(
                world
                    .call(author, "cord_leave", json!({ "cord_id": cord }))
                    .await,
            );
            // gone, they delete nothing of their own either
            assert_rpc_err(
                &world.delete(author, cord, board, &for_owner).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_NOT_FOUND,
            );
        } else if name == "change_purged" {
            Remover::seed(pool)
                .await
                .purge(pool, account_of(pool, author).await)
                .await
                .expect("the purge commits");
        }
        authored.push((name, steward_may, for_steward, for_owner));
    }
    let refused = |result: CordCallResult, name: &str| {
        assert_eq!(
            rpc_refusal(&result),
            (StatusCode::FORBIDDEN, Some(ERROR_CORD_FORUM_POST_FORBIDDEN)),
            "{name}"
        );
    };
    let mut expected = Vec::new();
    let mut audited = |deleted: &Value| {
        assert_eq!(deleted["post"]["deleted_by_author"], false);
        assert_eq!(deleted["post"]["body"], "");
        expected.push(json!({
            "cord_id": cord,
            "space_id": board,
            "thread_id": started["thread"]["id"],
            "post_id": deleted["post"]["id"],
            "seq": deleted["post"]["seq"],
            "author_id": deleted["post"]["author_id"],
        }));
        expected.clone()
    };
    for (name, steward_may, for_steward, for_owner) in &authored {
        refused(
            world.delete(bystander, cord, board, for_steward).await,
            name,
        );
        if *steward_may {
            let deleted = assert_rpc_ok(world.delete(steward, cord, board, for_steward).await);
            let expected = audited(&deleted);
            // the repeat changes nothing, and is still no bystander's
            assert_eq!(
                assert_rpc_ok(world.delete(steward, cord, board, for_steward).await)["post"],
                deleted["post"],
                "{name}"
            );
            refused(
                world.delete(bystander, cord, board, for_steward).await,
                name,
            );
            assert_eq!(
                audits(pool, "cord_forum_post_delete", board).await,
                expected,
                "{name}"
            );
        } else {
            refused(world.delete(steward, cord, board, for_steward).await, name);
        }
        let expected = audited(&assert_rpc_ok(
            world.delete(owner, cord, board, for_owner).await,
        ));
        assert_eq!(
            audits(pool, "cord_forum_post_delete", board).await,
            expected,
            "{name}"
        );
        if !steward_may {
            refused(world.delete(steward, cord, board, for_owner).await, name);
        }
    }
    let thread = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await["thread"]
        .clone();
    assert_eq!(thread["reply_count"], json!(authored.len() * 2));
    let standing = authored.iter().filter(|(_, steward_may, ..)| !steward_may);
    assert_eq!(thread["live_count"], json!(1 + standing.count()));
}

/// Once its last post is deleted, a thread leaves the lists and the unread
/// list, and a read of it, a reply to it, and a flag on it find none. The
/// change list still names it. A repeat of what made it, or of a delete in it,
/// is answered, and marking it read isn't refused.
async fn scenario_a_thread_with_no_post_left_is_gone(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the swept").await;
    let create =
        json!({ "cord_id": cord, "space_id": board, "title": "t", "body": "b", "nonce": "swept" });
    let started = assert_rpc_ok(
        world
            .call(member, "cord_forum_thread_create", create.clone())
            .await,
    );
    let kept = world.thread(member, cord, board, "kept").await;
    let reply = assert_rpc_ok(
        world
            .try_reply(member, cord, board, &started["post"], "swept-reply")
            .await,
    )["post"]
        .clone();
    let known = last_change(pool, board).await;
    // the opening post first, the thread standing on its reply
    assert_rpc_ok(world.delete(member, cord, board, &started["post"]).await);
    let last = assert_rpc_ok(world.delete(member, cord, board, &reply).await);
    assert_eq!(last["thread"]["live_count"], 0);
    assert_eq!(last["thread"]["reply_count"], 1);

    for order in ["activity", "new"] {
        let (threads, _) = world
            .threads(owner, cord, board, json!({ "order": order }))
            .await;
        assert_eq!(threads, [kept["thread"].clone()], "{order}");
    }
    let unread = assert_rpc_ok(
        world
            .call(owner, "cord_forum_unread_list", json!({ "cord_id": cord }))
            .await,
    );
    let unread = unread["spaces"]
        .as_array()
        .expect("a list")
        .iter()
        .find(|space| space["space_id"] == json!(board))
        .expect("the space");
    assert_eq!(unread["threads"].as_array().map(Vec::len), Some(1));

    let thread =
        json!({ "cord_id": cord, "space_id": board, "thread_id": started["thread"]["id"] });
    for (method, extra) in [
        ("cord_forum_post_list", json!({})),
        (
            "cord_forum_post_change_list",
            json!({ "after_changed_seq": 0 }),
        ),
        ("cord_forum_thread_update", json!({ "pinned": true })),
    ] {
        assert_rpc_err(
            &world
                .call(owner, method, with_params(thread.clone(), extra))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_FORUM_THREAD_NOT_FOUND,
        );
    }
    for parent in [&started["post"], &reply] {
        assert_rpc_err(
            &world.try_reply(owner, cord, board, parent, "late").await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_FORUM_THREAD_NOT_FOUND,
        );
    }
    // what a reader who knew it reads to let it go
    let (changed, _) = world.changes(owner, cord, board, None, known, 10).await;
    assert_eq!(changed, [last["thread"].clone()]);

    let numbered = last_change(pool, board).await;
    let again = assert_rpc_ok(world.call(member, "cord_forum_thread_create", create).await);
    assert_eq!(again["thread"], last["thread"]);
    assert_ne!(again["post"]["deleted_at"], Value::Null);
    assert_eq!(
        assert_rpc_ok(
            world
                .try_reply(member, cord, board, &started["post"], "swept-reply")
                .await
        )["post"],
        last["post"]
    );
    assert_eq!(
        assert_rpc_ok(world.delete(member, cord, board, &reply).await),
        last
    );
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_forum_read_set",
                with_params(thread.clone(), json!({ "seqs": [1, 3] })),
            )
            .await,
    );
    assert_rpc_ok(
        world
            .call(
                owner,
                "cord_forum_thread_read_through",
                with_params(thread, json!({ "seq": 3 })),
            )
            .await,
    );
    assert_eq!(last_change(pool, board).await, numbered);
}

/// In a locked thread a plain member's reply and edit are refused, and what
/// they already sent is still answered; they still delete their own. Owners and
/// stewards reply and edit their own as ever. Unlocked, it's as it was.
async fn scenario_a_locked_thread(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the closed case").await;
    let steward = seed_actor(pool, "lock_steward").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    let started = world.thread(member, cord, board, "enough").await;
    let opening = &started["post"];
    let sent = assert_rpc_ok(
        world
            .try_reply(member, cord, board, opening, "before-the-lock")
            .await,
    )["post"]
        .clone();
    assert_rpc_ok(
        world
            .flag(
                steward,
                cord,
                board,
                &started["thread"],
                json!({ "locked": true }),
            )
            .await,
    );
    let numbered = last_change(pool, board).await;
    let locked = (StatusCode::FORBIDDEN, Some(ERROR_CORD_FORUM_THREAD_LOCKED));
    for parent in [opening, &sent] {
        assert_eq!(
            rpc_refusal(&world.try_reply(member, cord, board, parent, "after").await),
            locked
        );
    }
    for (post, words) in [
        (opening, json!({ "body": "b", "title": "t" })),
        (&sent, json!({ "body": "b" })),
        // one that would change nothing too, and one no reply could take
        (&sent, json!({ "body": "a reply" })),
        (&sent, json!({ "body": "b", "title": "t" })),
    ] {
        assert_eq!(
            rpc_refusal(&world.edit(member, cord, board, post, words).await),
            locked
        );
    }
    // someone else's is someone else's, before the thread is locked, to one
    // the lock stops too
    let guest = seed_actor(pool, "lock_guest").await;
    add_member(pool, cord, guest, CordRole::Member).await;
    for editor in [steward, guest] {
        assert_rpc_err(
            &world
                .edit(editor, cord, board, &sent, json!({ "body": "b" }))
                .await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_FORUM_POST_FORBIDDEN,
        );
    }
    assert_eq!(
        assert_rpc_ok(
            world
                .try_reply(member, cord, board, opening, "before-the-lock")
                .await
        )["post"],
        sent
    );
    assert_eq!(last_change(pool, board).await, numbered);
    // another thread's is open
    let other = world.thread(member, cord, board, "elsewhere").await;
    world.reply(member, cord, board, &other["post"]).await;

    for manager in [owner, steward] {
        let reply = world.reply(manager, cord, board, &sent).await;
        assert_rpc_ok(
            world
                .edit(manager, cord, board, &reply, json!({ "body": "settled" }))
                .await,
        );
    }
    let deleted = assert_rpc_ok(world.delete(member, cord, board, &sent).await);
    assert_eq!(deleted["post"]["deleted_by_author"], true);
    assert_eq!(deleted["thread"]["locked"], true);

    // a locked thread with no post left is gone, before it's locked
    let emptied = world.thread(member, cord, board, "nothing here").await;
    assert_rpc_ok(
        world
            .flag(
                owner,
                cord,
                board,
                &emptied["thread"],
                json!({ "locked": true }),
            )
            .await,
    );
    assert_rpc_ok(world.delete(member, cord, board, &emptied["post"]).await);
    assert_rpc_err(
        &world
            .try_reply(member, cord, board, &emptied["post"], "too-late")
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_FORUM_THREAD_NOT_FOUND,
    );

    assert_rpc_ok(
        world
            .flag(
                owner,
                cord,
                board,
                &started["thread"],
                json!({ "locked": false }),
            )
            .await,
    );
    world.reply(member, cord, board, opening).await;
    assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                opening,
                json!({ "body": "one more thing" }),
            )
            .await,
    );
}

/// Owners and stewards pin, unpin, lock, and unlock, whoever set it; a plain
/// member doesn't, the thread's author included. Each change is audited with
/// ids and the flags it changed; a flag already as asked changes nothing, alone
/// or beside one that does. None moves the thread's activity or its posts.
async fn scenario_who_pins_and_locks(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the fridge door").await;
    let steward = seed_actor(pool, "pin_steward").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    let started = world.thread(member, cord, board, "the wifi password").await;
    let thread = &started["thread"];
    for flags in [json!({ "pinned": true }), json!({ "locked": false })] {
        assert_rpc_err(
            &world.flag(member, cord, board, thread, flags).await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_FORUM_THREAD_FORBIDDEN,
        );
    }
    let mut expected = thread.clone();
    let mut recorded = Vec::new();
    for (number, (manager, flags, changed)) in [
        (
            steward,
            json!({ "pinned": true }),
            json!({ "pinned": true }),
        ),
        (
            owner,
            json!({ "pinned": true, "locked": true }),
            json!({ "locked": true }),
        ),
        (
            owner,
            json!({ "pinned": false }),
            json!({ "pinned": false }),
        ),
        (
            steward,
            json!({ "pinned": true, "locked": false }),
            json!({ "pinned": true, "locked": false }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let updated = assert_rpc_ok(
            world
                .flag(manager, cord, board, thread, flags.clone())
                .await,
        );
        expected = with_params(expected, changed.clone());
        expected["changed_seq"] = json!(number + 2);
        assert_eq!(updated, json!({ "thread": expected }));
        recorded.push(with_params(
            json!({ "cord_id": cord, "space_id": board, "thread_id": thread["id"], "seq": 1 }),
            changed,
        ));
        // asked again, nothing is left to change
        assert_eq!(
            assert_rpc_ok(world.flag(owner, cord, board, thread, flags).await),
            updated
        );
        assert_eq!(
            audits(pool, "cord_forum_thread_update", board).await,
            recorded
        );
    }
    assert_eq!(last_change(pool, board).await, 5);
    let listed = world.posts(owner, cord, board, thread, json!({})).await;
    assert_eq!(listed["posts"], json!([started["post"]]), "no post changed");
}

/// Each list answers the space's newest change number, an empty page too, and
/// the change lists read on from any: what changed past it, each row once, in
/// the order it last changed, a page at a time, with what the reader has left
/// to read in it.
async fn scenario_the_change_lists(world: &World, cord: Uuid, owner: Uuid, member: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the log").await;
    let number_of = |page: &Value| page["last_change"].as_i64().expect("last_change");
    let space = json!({ "cord_id": cord, "space_id": board });
    let first_page = |order: &str| {
        world.ok(
            owner,
            "cord_forum_thread_list",
            with_params(space.clone(), json!({ "order": order })),
        )
    };
    for order in ["activity", "new"] {
        let empty = first_page(order).await;
        assert_eq!((&empty["threads"], number_of(&empty)), (&json!([]), 0));
    }
    let one = world.thread(member, cord, board, "one").await;
    let two = world.thread(member, cord, board, "two").await;
    let three = world.thread(member, cord, board, "three").await;
    let a = world.reply(member, cord, board, &one["post"]).await;
    let b = world.reply(member, cord, board, &a).await;
    let known = number_of(&first_page("new").await);
    assert_eq!(known, 5);
    assert_eq!(
        number_of(
            &world
                .posts(
                    owner,
                    cord,
                    board,
                    &one["thread"],
                    json!({ "after_seq": 100 })
                )
                .await
        ),
        5,
        "a page with no post"
    );
    assert_eq!(
        world.changes(owner, cord, board, None, known, 10).await,
        (Vec::new(), 5)
    );

    // "two" pinned, then two changes to "one", the reply before its parent
    assert_rpc_ok(
        world
            .flag(
                owner,
                cord,
                board,
                &two["thread"],
                json!({ "pinned": true }),
            )
            .await,
    );
    assert_rpc_ok(
        world
            .edit(member, cord, board, &b, json!({ "body": "b, edited" }))
            .await,
    );
    assert_rpc_ok(world.delete(member, cord, board, &a).await);
    assert_eq!(last_change(pool, board).await, 8);
    for limit in [1, 10] {
        let (threads, now) = world.changes(owner, cord, board, None, known, limit).await;
        assert_eq!(ids(&threads), [&two["thread"]["id"], &one["thread"]["id"]]);
        assert_eq!(now, 8);
        let (posts, now) = world
            .changes(owner, cord, board, Some(&one["thread"]), known, limit)
            .await;
        assert_eq!(ids(&posts), [&b["id"], &a["id"]]);
        assert_ne!(posts[1]["deleted_at"], Value::Null);
        assert_eq!(now, 8);
        // every row, the ones that never changed at their first number
        let (threads, _) = world.changes(owner, cord, board, None, 0, limit).await;
        assert_eq!(
            ids(&threads),
            [&three, &two, &one].map(|started| &started["thread"]["id"])
        );
        let (posts, _) = world
            .changes(owner, cord, board, Some(&one["thread"]), 0, limit)
            .await;
        assert_eq!(ids(&posts), [&one["post"]["id"], &b["id"], &a["id"]]);
    }
    // a thread with no change past it still answers itself and the number
    let nothing = assert_rpc_ok(
        world
            .call(
                owner,
                "cord_forum_post_change_list",
                with_params(
                    space.clone(),
                    json!({ "thread_id": three["thread"]["id"], "after_changed_seq": 8 }),
                ),
            )
            .await,
    );
    assert_eq!(
        nothing,
        json!({ "thread": three["thread"], "posts": [], "has_more": false, "last_change": 8, "unread": [] })
    );

    // each with what its reader has left to read, as the ordinary lists say
    let changed = world
        .ok(
            owner,
            "cord_forum_thread_change_list",
            with_params(space.clone(), json!({ "after_changed_seq": known })),
        )
        .await;
    let left = |thread: &Value, seqs: Value| json!({ "thread_id": thread["thread"]["id"], "seqs": seqs, "has_more": false, "mentions": [] });
    assert_eq!(
        changed["unread"],
        json!([left(&two, json!([2])), left(&one, json!([1, 5]))])
    );
    assert_rpc_ok(
        world
            .edit(
                member,
                cord,
                board,
                &one["post"],
                json!({ "body": "the latest" }),
            )
            .await,
    );
    let changed = world
        .ok(
            owner,
            "cord_forum_post_change_list",
            with_params(
                space,
                json!({ "thread_id": one["thread"]["id"], "after_changed_seq": 0 }),
            ),
        )
        .await;
    // in the order they changed, and the unread by number
    assert_eq!(seqs(&changed["posts"]), [5, 4, 1]);
    assert_eq!(changed["unread"], json!([1, 5]));
}

/// A reply changes its thread, so the thread's change list holds it at the
/// reply's number, whatever changed it before.
async fn scenario_a_reply_changes_its_thread(world: &World, cord: Uuid, owner: Uuid) {
    let board = world.space(owner, cord, "forum", "the answered").await;
    let started = world.thread(owner, cord, board, "well?").await;
    assert_rpc_ok(
        world
            .flag(
                owner,
                cord,
                board,
                &started["thread"],
                json!({ "pinned": true }),
            )
            .await,
    );
    let reply = world.reply(owner, cord, board, &started["post"]).await;
    assert_eq!(change_of(&reply), 3);
    let (threads, now) = world.changes(owner, cord, board, None, 2, 10).await;
    assert_eq!(ids(&threads), [&started["thread"]["id"]]);
    assert_eq!((change_of(&threads[0]), now), (3, 3));
}

/// A thread read in pages is read on from its first page's number: an edit of
/// a post on that page, made before the next was read, is at or below the next
/// one's number, and past the first's.
async fn scenario_a_thread_read_in_pages_reads_on_from_the_first(
    world: &World,
    cord: Uuid,
    owner: Uuid,
) {
    let board = world.space(owner, cord, "forum", "the long read").await;
    let started = world.thread(owner, cord, board, "chapters").await;
    let early = world.reply(owner, cord, board, &started["post"]).await;
    let late = world.reply(owner, cord, board, &early).await;
    let page = |params: Value| world.posts(owner, cord, board, &started["thread"], params);
    let first = page(json!({ "limit": 2 })).await;
    assert_eq!(
        ids(first["posts"].as_array().expect("a list")),
        [&started["post"]["id"], &early["id"]]
    );
    assert_rpc_ok(
        world
            .edit(owner, cord, board, &early, json!({ "body": "revised" }))
            .await,
    );
    let second = page(json!({ "limit": 2, "after_seq": early["seq"] })).await;
    assert_eq!(
        ids(second["posts"].as_array().expect("a list")),
        [&late["id"]]
    );
    let from = |page: &Value| {
        world.changes(
            owner,
            cord,
            board,
            Some(&started["thread"]),
            page["last_change"].as_i64().expect("last_change"),
            10,
        )
    };
    let (changed, _) = from(&first).await;
    assert_eq!(ids(&changed), [&early["id"]]);
    assert_eq!(changed[0]["body"], "revised");
    assert!(from(&second).await.0.is_empty());
}

/// Writers change one forum at once while readers start from a page and read
/// on by change: each ends holding exactly what a fresh read answers, so no
/// page's number runs ahead of what the page shows, and no change commits
/// behind a number already read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn reading_on_by_change_misses_nothing() {
    let db = full_chain_db().await;
    let world = std::sync::Arc::new(World::new(db.pool().clone()));
    let owner = seed_actor(&world.pool, "sync_owner").await;
    let cord = create_cord(&world.pool, "the rush", owner).await.id;
    let board = world.space(owner, cord, "forum", "the rush").await;
    let busy = world.thread(owner, cord, board, "busy").await;
    let quiet = world.thread(owner, cord, board, "quiet").await;

    let writers: Vec<_> = (0..4)
        .map(|writer| {
            let world = std::sync::Arc::clone(&world);
            let (busy, quiet) = (busy.clone(), quiet.clone());
            tokio::spawn(async move {
                for round in 0..8 {
                    let reply = world.reply(owner, cord, board, &busy["post"]).await;
                    assert_rpc_ok(
                        world
                            .edit(
                                owner,
                                cord,
                                board,
                                &reply,
                                json!({ "body": format!("{writer} {round}") }),
                            )
                            .await,
                    );
                    assert_rpc_ok(
                        world
                            .flag(
                                owner,
                                cord,
                                board,
                                &quiet["thread"],
                                json!({ "pinned": (writer + round) % 2 == 0 }),
                            )
                            .await,
                    );
                    if round % 2 == 0 {
                        assert_rpc_ok(world.delete(owner, cord, board, &reply).await);
                    }
                    // never changed again, so no later change makes up for
                    // a reader missing it
                    world.thread(owner, cord, board, "once").await;
                }
            })
        })
        .collect();
    let by_id = |rows: &Value| -> std::collections::BTreeMap<String, Value> {
        rows.as_array()
            .expect("a list")
            .iter()
            .map(|row| (row["id"].to_string(), row.clone()))
            .collect()
    };
    // what each reader holds, and the number it has read through: one from
    // each page the writers let them read
    let space = json!({ "cord_id": cord, "space_id": board });
    let mut readers = Vec::new();
    while readers.is_empty() || writers.iter().any(|writer| !writer.is_finished()) {
        let threads = world
            .ok(
                owner,
                "cord_forum_thread_list",
                with_params(space.clone(), json!({ "order": "activity", "limit": 100 })),
            )
            .await;
        let posts = world
            .posts(owner, cord, board, &busy["thread"], json!({ "limit": 200 }))
            .await;
        assert_eq!(posts["has_more"], false);
        assert_eq!(threads["has_more"], false);
        readers.push((
            None,
            by_id(&threads["threads"]),
            threads["last_change"].clone(),
        ));
        readers.push((
            Some(&busy["thread"]),
            by_id(&posts["posts"]),
            posts["last_change"].clone(),
        ));
        // and one of those already reading goes on, whatever's under way
        let at = readers.len() / 2;
        let (thread, held, known) = &mut readers[at];
        let (changed, now) = world
            .changes(
                owner,
                cord,
                board,
                *thread,
                known.as_i64().expect("a number"),
                3,
            )
            .await;
        held.extend(by_id(&json!(changed)));
        *known = json!(now);
    }
    for writer in writers {
        writer.await.expect("the writer");
    }
    let threads = world
        .ok(
            owner,
            "cord_forum_thread_list",
            with_params(space, json!({ "order": "activity", "limit": 100 })),
        )
        .await;
    let posts = world
        .posts(owner, cord, board, &busy["thread"], json!({ "limit": 200 }))
        .await;
    for (thread, mut held, known) in readers {
        let (changed, now) = world
            .changes(
                owner,
                cord,
                board,
                thread,
                known.as_i64().expect("a number"),
                3,
            )
            .await;
        held.extend(by_id(&json!(changed)));
        let fresh = if thread.is_some() {
            &posts["posts"]
        } else {
            &threads["threads"]
        };
        assert_eq!(held, by_id(fresh), "a reader from {known}");
        assert_eq!(json!(now), threads["last_change"]);
    }
    // no two posts share a number, and the thread's is its newest post's
    let mut numbers: Vec<i64> = posts["posts"]
        .as_array()
        .expect("a list")
        .iter()
        .map(change_of)
        .collect();
    numbers.sort_unstable();
    let newest = *numbers.last().expect("a post");
    let count = numbers.len();
    numbers.dedup();
    assert_eq!(numbers.len(), count);
    assert_eq!(change_of(&posts["thread"]), newest);
    assert_eq!(posts["thread"]["live_count"], 17);
    assert_eq!(posts["thread"]["reply_count"], 32);
}

/// The migration that gives a forum its change numbers, over threads written
/// before it: each title moves to its opening post, a deleted one's empty; each
/// thread counts its posts still standing; every row starts at the number it
/// was last active at; and the forum's verbs go on from there.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_change_migration_keeps_what_was_written() {
    let whole = cord_server::migrations::CORD_FORUM_SCHEMA.namespace;
    let at = whole
        .migrations
        .iter()
        .position(|migration| migration.name == "cord_forum_change_schema")
        .expect("the migration");
    let mut namespaces =
        cord_server::router::cord_migration_namespaces(&CordKindMounts::ALL.schemas());
    for namespace in &mut namespaces {
        if namespace.name == whole.name {
            *namespace = fuz_db::MigrationNamespace::new(whole.name, &whole.migrations[..at]);
        }
    }
    let db = fuz_testing::TestingDbOptions {
        migrations: &namespaces,
        ..DB
    }
    .open()
    .await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let owner = seed_actor(pool, "before_owner").await;
    let cord = create_cord(pool, "the attic", owner).await.id;
    let board = world.space(owner, cord, "forum", "the attic board").await;
    let empty = world.space(owner, cord, "forum", "the empty board").await;
    // three threads as the schema before wrote them: one with a live and a
    // deleted reply, one whose opening post is deleted, and one with nothing
    // left
    let [kept, beheaded, gone] = [(); 3].map(|()| Uuid::new_v4());
    let post_ids = [(); 6].map(|()| Uuid::new_v4());
    let post = |seq: usize| post_ids[seq - 1];
    let client = pool.get().await.expect("pool.get");
    for (id, seq, title, activity, replies) in [
        (kept, 1_i64, "kept", 6_i64, 2_i32),
        (beheaded, 2, "beheaded", 5, 1),
        (gone, 3, "gone", 3, 0),
    ] {
        client
            .execute(
                "INSERT INTO cord_forum_thread (id, space_id, seq, title, activity_seq, reply_count)
                 VALUES ($1, $2, $3, $4, $5, $6)",
                &[&id, &board, &seq, &title, &activity, &replies],
            )
            .await
            .expect("a thread");
    }
    for (seq, thread, parent, deleted) in [
        (1, kept, None, false),
        (2, beheaded, None, true),
        (3, gone, None, true),
        (4, kept, Some(post(1)), true),
        (5, beheaded, Some(post(2)), false),
        (6, kept, Some(post(4)), false),
    ] {
        let depth = i32::from(parent.is_some()) + i32::from(parent == Some(post(4)));
        let number = i64::try_from(seq).expect("a seq");
        client
            .execute(
                "INSERT INTO cord_forum_post
                     (id, space_id, thread_id, parent_id, depth, seq, author_id, body, nonce,
                      deleted_at, deleted_by_author)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN '' ELSE 'words' END,
                      'n' || $6::bigint, CASE WHEN $8 THEN NOW() END, CASE WHEN $8 THEN true END)",
                &[
                    &post(seq),
                    &board,
                    &thread,
                    &parent,
                    &depth,
                    &number,
                    &owner,
                    &deleted,
                ],
            )
            .await
            .expect("a post");
    }
    client
        .execute(
            "UPDATE cord_forum_space SET last_seq = 6 WHERE space_id = $1",
            &[&board],
        )
        .await
        .expect("the counter");
    drop(client);

    fuz_db::run_migrations(pool, &[whole])
        .await
        .expect("the migration runs over what was written");
    assert_eq!(last_change(pool, board).await, 6);
    assert_eq!(last_change(pool, empty).await, 0);
    let (threads, _) = world.changes(owner, cord, board, None, 0, 10).await;
    let facts: Vec<Value> = threads
        .iter()
        .map(|t| {
            json!([
                t["id"],
                t["title"],
                t["live_count"],
                t["reply_count"],
                t["changed_seq"],
                t["activity_seq"]
            ])
        })
        .collect();
    assert_eq!(
        json!(facts),
        json!([
            [gone, "", 0, 0, 3, 3],
            [beheaded, "", 1, 1, 5, 5],
            [kept, "kept", 2, 2, 6, 6],
        ])
    );
    let listed = world
        .posts(owner, cord, board, &json!({ "id": kept }), json!({}))
        .await;
    let posts = listed["posts"].as_array().expect("a list");
    assert_eq!(seqs(&listed["posts"]), [1, 4, 6]);
    for post in posts {
        assert_eq!(post["changed_seq"], post["seq"]);
    }
    // the lists' orders still stand on their indexes, and writes go on
    let (threads, _) = world
        .threads(owner, cord, board, json!({ "order": "activity" }))
        .await;
    assert_eq!(titles(&threads), ["kept", ""]);
    let renamed = assert_rpc_ok(
        world
            .edit(
                owner,
                cord,
                board,
                &posts[0],
                json!({ "body": "words", "title": "renamed" }),
            )
            .await,
    );
    assert_eq!(renamed["thread"]["title"], "renamed");
    assert_eq!(change_of(&renamed["thread"]), 7);
    let started = world.thread(owner, cord, empty, "the first").await;
    assert_eq!(
        (&started["thread"]["seq"], change_of(&started["thread"])),
        (&json!(1), 1)
    );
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
    for thread in [&threads[2], &threads[4]] {
        assert_rpc_ok(
            world
                .flag(
                    owner,
                    cord,
                    board,
                    &thread["thread"],
                    json!({ "pinned": true }),
                )
                .await,
        );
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
            (
                "cord_forum_post_update",
                json!({ "cord_id": cord, "space_id": space, "post_id": post["id"], "body": "b" }),
            ),
            (
                "cord_forum_post_delete",
                json!({ "cord_id": cord, "space_id": space, "post_id": post["id"] }),
            ),
            (
                "cord_forum_thread_update",
                json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"], "locked": true }),
            ),
            (
                "cord_forum_thread_change_list",
                json!({ "cord_id": cord, "space_id": space, "after_changed_seq": 0 }),
            ),
            (
                "cord_forum_post_change_list",
                json!({ "cord_id": cord, "space_id": space, "thread_id": thread["id"], "after_changed_seq": 0 }),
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
    // in the space: no such thread or post, wherever else it lives, before
    // anything is said of who may change one
    let nil = json!({ "id": Uuid::nil() });
    for other in [&siblings, &theirs, &json!({ "thread": nil, "post": nil })] {
        for (method, params) in every(board, &other["thread"], &other["post"]) {
            let reason = if params.get("thread_id").is_some() {
                ERROR_CORD_FORUM_THREAD_NOT_FOUND
            } else if params.get("post_id").is_some() || params.get("parent_id").is_some() {
                ERROR_CORD_FORUM_POST_NOT_FOUND
            } else {
                // it names neither
                continue;
            };
            assert_rpc_err(
                &world.call(member, method, params).await,
                StatusCode::NOT_FOUND,
                reason,
            );
        }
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
        (
            "cord_forum_post_update",
            json!({ "cord_id": cord, "space_id": board, "post_id": thread["post"]["id"], "body": "b" }),
        ),
        (
            "cord_forum_post_delete",
            json!({ "cord_id": cord, "space_id": board, "post_id": thread["post"]["id"] }),
        ),
        (
            "cord_forum_thread_update",
            json!({ "cord_id": cord, "space_id": board, "thread_id": thread["thread"]["id"], "pinned": true }),
        ),
        (
            "cord_forum_thread_change_list",
            json!({ "cord_id": cord, "space_id": board, "after_changed_seq": 0 }),
        ),
        (
            "cord_forum_post_change_list",
            json!({ "cord_id": cord, "space_id": board, "thread_id": thread["thread"]["id"], "after_changed_seq": 0 }),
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forum_posts_mention_members() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;

    let owner = seed_actor(pool, "fm_owner").await;
    let member = seed_actor(pool, "fm_ada").await;
    let cord = create_cord(pool, "the forum mentions", owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;

    scenario_post_mentions_are_stored_and_answered(&world, cord, owner, member).await;
    scenario_post_mentions_leave_out_the_author_and_strangers(&world, cord, owner, member).await;
    scenario_post_mentions_are_capped(&world, cord, owner).await;
    scenario_an_edit_resolves_the_post_mentions_afresh(&world, cord, owner, member).await;
    scenario_a_post_delete_drops_its_mentions(&world, cord, owner, member).await;
    scenario_a_purge_takes_its_post_mentions(&world, cord, owner).await;
    scenario_a_restricted_board_mentions_its_viewers(&world, cord, owner, member).await;
}

/// Start a thread titled `title` with the opening `body` in `space` as
/// `actor` under `nonce`: the whole answer.
async fn thread_saying(
    world: &World,
    actor: Uuid,
    (cord, space): (Uuid, Uuid),
    title: &str,
    body: &str,
    nonce: &str,
) -> Value {
    assert_rpc_ok(
        world
            .call(
                actor,
                "cord_forum_thread_create",
                json!({ "cord_id": cord, "space_id": space, "title": title, "body": body, "nonce": nonce }),
            )
            .await,
    )
}

/// Reply `body` to `parent` in `space` as `actor` under `nonce`: the post.
async fn reply_saying(
    world: &World,
    actor: Uuid,
    (cord, space): (Uuid, Uuid),
    parent: &Value,
    body: &str,
    nonce: &str,
) -> Value {
    assert_rpc_ok(
        world
            .call(
                actor,
                "cord_forum_post_create",
                json!({ "cord_id": cord, "space_id": space, "parent_id": parent["id"], "body": body, "nonce": nonce }),
            )
            .await,
    )["post"]
        .clone()
}

/// The actor ids of a post's `mentions`.
fn mentions(post: &Value) -> Vec<Uuid> {
    serde_json::from_value(post["mentions"].clone()).expect("mentions")
}

/// `ids`, sorted, as the server answers mentions.
fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort_unstable();
    ids
}

/// The actors `post`'s mention rows name, sorted.
async fn mention_rows(pool: &Pool, post: &Value) -> Vec<Uuid> {
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT actor_id FROM cord_forum_mention WHERE post_id = $1 ORDER BY actor_id",
            &[&uuid_of(post)],
        )
        .await
        .expect("read the mentions")
        .iter()
        .map(|row| row.get(0))
        .collect()
}

/// A post's body's `@username`s, matched without regard to case, are
/// answered as the members' actor ids, sorted, by the thread create, a reply,
/// a repeat of either's nonce, both post lists, and stored as rows; a title's
/// names, and a body naming no one, mention no one.
async fn scenario_post_mentions_are_stored_and_answered(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let board = world.space(owner, cord, "forum", "the notices").await;
    let at = (cord, board);
    let started = thread_saying(world, owner, at, "@fm_ada", "@FM_Ada look, @fm_ada", "t").await;
    assert_eq!(mentions(&started["post"]), [member]);
    assert_eq!(mention_rows(&world.pool, &started["post"]).await, [member]);
    let repeat = thread_saying(world, owner, at, "whatever", "whatever", "t").await;
    assert_eq!(repeat["post"], started["post"]);
    let reply = reply_saying(world, member, at, &started["post"], "thanks @fm_owner", "r").await;
    assert_eq!(mentions(&reply), [owner]);
    let repeat = reply_saying(world, member, at, &started["post"], "whatever", "r").await;
    assert_eq!(repeat, reply);
    // the title alone names someone: no one is mentioned
    let titled = thread_saying(world, owner, at, "for @fm_ada", "nobody here", "t2").await;
    assert_eq!(titled["post"]["mentions"], json!([]));
    assert!(mention_rows(&world.pool, &titled["post"]).await.is_empty());
    let glued = reply_saying(
        world,
        owner,
        at,
        &titled["post"],
        "mail fm_ada@example.com or x@fm_ada",
        "g",
    )
    .await;
    assert_eq!(glued["mentions"], json!([]));
    let listed = world
        .posts(member, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["posts"], json!([started["post"], reply]));
    let changed = assert_rpc_ok(
        world
            .call(
                member,
                "cord_forum_post_change_list",
                json!({ "cord_id": cord, "space_id": board, "thread_id": started["thread"]["id"], "after_changed_seq": 0 }),
            )
            .await,
    );
    assert_eq!(changed["posts"], json!([started["post"], reply]));
}

/// The author's own name, any actor of the author's account, a stranger's, a
/// former member's, and a name no account has mention no one, and never
/// refuse the post.
async fn scenario_post_mentions_leave_out_the_author_and_strangers(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the porch board").await;
    seed_actor(pool, "fm_stranger").await;
    let former = seed_actor(pool, "fm_former").await;
    add_member(pool, cord, former, CordRole::Member).await;
    assert_rpc_ok(
        world
            .call(former, "cord_leave", json!({ "cord_id": cord }))
            .await,
    );
    let started = thread_saying(
        world,
        owner,
        (cord, board),
        "who",
        "@fm_owner @fm_stranger @fm_former @fm_nobody @fm_ada",
        "who",
    )
    .await;
    assert_eq!(mentions(&started["post"]), [member]);
    let (account, author) = fuz_testing::seed_account_actor(pool, "fm_self").await;
    let alt = fuz_testing::seed_extra_actor(pool, account, "fm self alt").await;
    add_member(pool, cord, author, CordRole::Member).await;
    add_member(pool, cord, alt, CordRole::Member).await;
    let writer = CordSpaceWriter {
        cord_id: cord,
        space_id: board,
        actor_id: author,
        account_id: account,
    };
    let own = in_tx!(pool, |tx| write_reply_saying(
        &tx,
        writer,
        uuid_of(&started["post"]),
        "@fm_self hi me, and @fm_ada"
    ))
    .expect("the reply commits");
    assert_eq!(own.post.mentions, [member]);
}

/// Reply `body` to `parent` as `author`, in `client`'s transaction.
async fn write_reply_saying<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    author: CordSpaceWriter,
    parent: Uuid,
    body: &str,
) -> Result<cord_server::cord_forum_queries::CordForumReplyCreated, CordForumError> {
    query_cord_forum_reply_create(
        client,
        &CordForumReplyDraft {
            writer: author,
            parent_id: parent,
            body,
            nonce: &Uuid::new_v4().to_string(),
        },
    )
    .await
    .map(|sent| {
        sent.written()
            .expect("the forum's suites write with approval off")
    })
}

/// Past `CORD_MENTION_MAX` actors, the names written later mention no one;
/// the post still goes. A page of posts mentioning several answers each post
/// once.
async fn scenario_post_mentions_are_capped(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the crowd board").await;
    let mut crowd = Vec::new();
    for i in 0..=CORD_MENTION_MAX {
        let actor = seed_actor(pool, &format!("fm_crowd{i:02}")).await;
        add_member(pool, cord, actor, CordRole::Member).await;
        crowd.push(actor);
    }
    // written last to first, so the cap keeps the last ones named first
    let body: Vec<String> = (0..=CORD_MENTION_MAX)
        .rev()
        .map(|i| format!("@fm_crowd{i:02}"))
        .collect();
    let started = thread_saying(world, owner, (cord, board), "all", &body.join(" "), "all").await;
    assert_eq!(mentions(&started["post"]), sorted(crowd[1..].to_vec()));
    assert_eq!(
        mention_rows(pool, &started["post"]).await.len(),
        CORD_MENTION_MAX
    );
    // a page answers each post once, with all it mentions, and counts posts,
    // never rows, to tell there's more
    let reply = reply_saying(
        world,
        owner,
        (cord, board),
        &started["post"],
        "@fm_crowd02 and @fm_crowd01",
        "two",
    )
    .await;
    assert_eq!(mentions(&reply), sorted(crowd[1..3].to_vec()));
    let first = world
        .posts(
            owner,
            cord,
            board,
            &started["thread"],
            json!({ "limit": 1 }),
        )
        .await;
    assert_eq!(first["posts"], json!([started["post"]]));
    assert_eq!(first["has_more"], true);
    let whole = world
        .posts(
            owner,
            cord,
            board,
            &started["thread"],
            json!({ "limit": 2 }),
        )
        .await;
    assert_eq!(whole["posts"], json!([started["post"], reply]));
    assert_eq!(whole["has_more"], false);
}

/// An edit resolves its body's mentions afresh, replacing the rows: the same
/// words reaching the same members change nothing, the same words reaching
/// someone who joined since are a change, a title alone changes no mention,
/// and new words add and drop.
async fn scenario_an_edit_resolves_the_post_mentions_afresh(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the drafts board").await;
    let words = json!({ "body": "@fm_ada and @fm_late" });
    let started = thread_saying(
        world,
        owner,
        (cord, board),
        "draft",
        "@fm_ada and @fm_late",
        "d",
    )
    .await;
    let post = &started["post"];
    assert_eq!(mentions(post), [member]);
    let same = assert_rpc_ok(world.edit(owner, cord, board, post, words.clone()).await);
    assert_eq!(
        same["post"], *post,
        "the same words and mentions change nothing"
    );
    assert_eq!(
        same["thread"]["changed_seq"],
        started["thread"]["changed_seq"]
    );
    let late = seed_actor(pool, "fm_late").await;
    add_member(pool, cord, late, CordRole::Member).await;
    let refreshed = assert_rpc_ok(world.edit(owner, cord, board, post, words.clone()).await);
    assert_eq!(refreshed["post"]["revision"], 1);
    assert!(change_of(&refreshed["post"]) > change_of(post));
    assert_eq!(mentions(&refreshed["post"]), sorted(vec![member, late]));
    assert_eq!(mention_rows(pool, post).await, sorted(vec![member, late]));
    let retitled = assert_rpc_ok(
        world
            .edit(
                owner,
                cord,
                board,
                post,
                json!({ "body": "@fm_ada and @fm_late", "title": "@fm_owner's draft" }),
            )
            .await,
    );
    assert_eq!(retitled["post"]["revision"], 2);
    assert_eq!(retitled["post"]["mentions"], refreshed["post"]["mentions"]);
    let moved = assert_rpc_ok(
        world
            .edit(
                owner,
                cord,
                board,
                post,
                json!({ "body": "only @fm_late now" }),
            )
            .await,
    );
    assert_eq!(moved["post"]["revision"], 3);
    assert_eq!(mentions(&moved["post"]), [late]);
    assert_eq!(mention_rows(pool, post).await, [late]);
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["posts"][0]["mentions"], json!([late]));
}

/// A delete drops the post's mention rows, and its tombstone mentions no one,
/// as it answers, in the list, and in the change list.
async fn scenario_a_post_delete_drops_its_mentions(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let board = world
        .space(owner, cord, "forum", "the shredder board")
        .await;
    let started = thread_saying(
        world,
        owner,
        (cord, board),
        "gone",
        "@fm_ada see this",
        "gone",
    )
    .await;
    let reply = reply_saying(
        world,
        member,
        (cord, board),
        &started["post"],
        "@fm_owner yes",
        "y",
    )
    .await;
    let deleted = assert_rpc_ok(world.delete(owner, cord, board, &started["post"]).await);
    assert_eq!(deleted["post"]["mentions"], json!([]));
    assert!(mention_rows(&world.pool, &started["post"]).await.is_empty());
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["posts"], json!([deleted["post"], reply]));
    // a moderator's delete of the reply drops its rows too
    let deleted = assert_rpc_ok(world.delete(owner, cord, board, &reply).await);
    assert_eq!(deleted["post"]["mentions"], json!([]));
    assert!(mention_rows(&world.pool, &reply).await.is_empty());
}

/// A purge of a mentioned member takes their rows; the post stays, mentioning
/// the rest.
async fn scenario_a_purge_takes_its_post_mentions(world: &World, cord: Uuid, owner: Uuid) {
    let pool = &world.pool;
    let board = world.space(owner, cord, "forum", "the archive board").await;
    let leaving = seed_actor(pool, "fm_purged").await;
    let staying = seed_actor(pool, "fm_staying").await;
    add_member(pool, cord, leaving, CordRole::Member).await;
    add_member(pool, cord, staying, CordRole::Member).await;
    let started = thread_saying(
        world,
        owner,
        (cord, board),
        "both",
        "@fm_purged @fm_staying",
        "both",
    )
    .await;
    assert_eq!(mention_rows(pool, &started["post"]).await.len(), 2);
    Remover::seed(pool)
        .await
        .purge(pool, account_of(pool, leaving).await)
        .await
        .expect("the purge commits");
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["posts"][0]["mentions"], json!([staying]));
}

/// In a restricted board a name reaches only who may see it: a listed member
/// and a steward, never an unlisted member; an edit after someone is listed
/// reaches them, and one after they're taken off drops them.
async fn scenario_a_restricted_board_mentions_its_viewers(
    world: &World,
    cord: Uuid,
    owner: Uuid,
    member: Uuid,
) {
    let pool = &world.pool;
    let steward = seed_actor(pool, "fm_veil_steward").await;
    let unlisted = seed_actor(pool, "fm_veil_unlisted").await;
    add_member(pool, cord, steward, CordRole::Steward).await;
    add_member(pool, cord, unlisted, CordRole::Member).await;
    let board = world
        .space_with(
            owner,
            cord,
            "forum",
            "the back board",
            json!({ "restricted": true, "actor_ids": [member] }),
        )
        .await;
    let names = "@fm_ada @fm_veil_steward @fm_veil_unlisted";
    let started = thread_saying(world, owner, (cord, board), "inside", names, "in").await;
    let post = &started["post"];
    assert_eq!(mentions(post), sorted(vec![member, steward]));
    let list = |method: &'static str| async move {
        assert_rpc_ok(
            world
                .call(
                    owner,
                    method,
                    json!({ "cord_id": cord, "space_id": board, "actor_ids": [unlisted] }),
                )
                .await,
        );
    };
    list("cord_space_member_add").await;
    let edited = assert_rpc_ok(
        world
            .edit(owner, cord, board, post, json!({ "body": names }))
            .await,
    );
    assert_eq!(
        mentions(&edited["post"]),
        sorted(vec![member, steward, unlisted])
    );
    list("cord_space_member_remove").await;
    let edited = assert_rpc_ok(
        world
            .edit(owner, cord, board, post, json!({ "body": names }))
            .await,
    );
    assert_eq!(mentions(&edited["post"]), sorted(vec![member, steward]));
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
    let insert = "INSERT INTO cord_forum_post
                      (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce, title, changed_seq)
                  VALUES ($1, $2, $3, $4, $5, $6, 'x', $7,
                      CASE WHEN $3::uuid IS NULL THEN 'x' END, $5)";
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
    // the row's own shape: a title exactly on an opening post and empty
    // exactly once it's deleted, a change number from its own, a thread's
    // from its activity, as many live posts as it has at most, and a space's
    // newest change from its newest post
    for (what, update) in [
        (
            "a title on a reply",
            "UPDATE cord_forum_post SET title = 'x' WHERE id = $1 AND parent_id IS NOT NULL",
        ),
        (
            "an opening post with none",
            "UPDATE cord_forum_post SET title = NULL WHERE thread_id = (SELECT thread_id FROM cord_forum_post WHERE id = $1) AND parent_id IS NULL",
        ),
        (
            "an empty one on a live post",
            "UPDATE cord_forum_post SET title = '' WHERE thread_id = (SELECT thread_id FROM cord_forum_post WHERE id = $1) AND parent_id IS NULL",
        ),
        (
            "one left on a deleted post",
            "UPDATE cord_forum_post SET body = '', deleted_at = NOW(), deleted_by_author = true WHERE thread_id = (SELECT thread_id FROM cord_forum_post WHERE id = $1) AND parent_id IS NULL",
        ),
        (
            "a post changed before it was written",
            "UPDATE cord_forum_post SET changed_seq = seq - 1 WHERE id = $1",
        ),
        (
            "a thread changed before its activity",
            "UPDATE cord_forum_thread SET changed_seq = activity_seq - 1 WHERE id = (SELECT thread_id FROM cord_forum_post WHERE id = $1)",
        ),
        (
            "fewer posts than none",
            "UPDATE cord_forum_thread SET live_count = -1 WHERE id = (SELECT thread_id FROM cord_forum_post WHERE id = $1)",
        ),
        (
            "more live posts than posts",
            "UPDATE cord_forum_thread SET live_count = reply_count + 2 WHERE id = (SELECT thread_id FROM cord_forum_post WHERE id = $1)",
        ),
        (
            "a post newer than any change",
            "UPDATE cord_forum_space SET last_seq = last_change + 1 WHERE space_id = (SELECT space_id FROM cord_forum_post WHERE id = $1)",
        ),
    ] {
        refused(what, check)(client.execute(update, &[&id(&a)]).await);
    }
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
    held_tx!(pool, write);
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
    let deleting = world.spawn_call(
        owner,
        "cord_space_delete",
        json!({ "cord_id": cord, "space_id": board }),
    );
    assert_rpc_ok(
        commit_once_waited_on(pool, write, deleting, "the delete waits at the counter").await,
    );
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
    held_tx!(pool, delete);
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
    let written =
        commit_once_waited_on(pool, delete, writing, "the write waits at the counter").await;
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
    held_tx!(pool, write);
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
    let changing = world.spawn_call(
        owner,
        "cord_space_member_remove",
        json!({ "cord_id": cord, "space_id": board, "actor_ids": [listed] }),
    );
    assert_rpc_ok(
        commit_once_waited_on(pool, write, changing, "the change waits at the counter").await,
    );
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
    held_tx!(pool, change);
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
    let writing = world.spawn_call(listed, method, params);
    let written =
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await;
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
    .map(|sent| {
        sent.written()
            .expect("the forum's suites write with approval off")
    })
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
    .map(|sent| {
        sent.written()
            .expect("the forum's suites write with approval off")
    })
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

    held_tx!(pool, first);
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
    let second =
        commit_once_waited_on(pool, first, second, "the second write waits at the counter")
            .await
            .expect("the second commits");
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

    held_tx!(pool, first);
    let held = write_thread(&first, author, "first", "echo")
        .await
        .expect("the first write");
    assert!(held.written.is_some());
    let repeat = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_thread(&tx, author, "again", "echo")) }
    });
    let repeated = commit_once_waited_on(pool, first, repeat, "the repeat waits at the counter")
        .await
        .expect("the repeat commits");
    assert!(repeated.written.is_none());
    assert_eq!(repeated.post, held.post);
    assert_eq!(repeated.thread.id, held.thread.id);

    let parent = held.post.id;
    held_tx!(pool, first);
    let held = write_reply(&first, author, parent, "echo-reply")
        .await
        .expect("the first reply");
    assert!(held.written.is_some());
    let repeat = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_reply(&tx, author, parent, "echo-reply")) }
    });
    let repeated = commit_once_waited_on(
        pool,
        first,
        repeat,
        "the repeated reply waits at the counter",
    )
    .await
    .expect("the repeat commits");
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

    held_tx!(pool, first);
    let held = write_reply(&first, author, opening, "one")
        .await
        .expect("the first reply");
    let second = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_reply(&tx, author, opening, "two")) }
    });
    let second = commit_once_waited_on(pool, first, second, "the second reply waits on the first")
        .await
        .expect("the second commits");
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
    let written = purge_first(pool, account, "the write waits on the author's account", {
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_thread(&tx, author, "am I here?", "here")) }
    })
    .await;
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
    held_tx!(pool, write);
    let written = write_thread(&write, author, "just in time", "in-time")
        .await
        .expect("the write");
    purge_second(pool, write, account, "the purge waits on the write").await;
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
    held_tx!(pool, reply);
    let replied = write_reply(&reply, owner_author, opened.post.id, "below")
        .await
        .expect("the reply");
    purge_second(pool, reply, account, "the purge waits at the parent's row").await;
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

/// The races between a post mentioning a member and a purge of that member,
/// and between a delete of such a post and the purge, on real row locks,
/// which only PostgreSQL shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_post_mention_and_a_purge_of_the_mentioned_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_post_mention_waits_out_a_purge_of_the_mentioned(&world).await;
    scenario_a_purge_waits_out_a_post_mention_of_the_purged(&world).await;
    scenario_a_post_delete_waits_out_a_purge_of_the_mentioned(&world).await;
    scenario_a_purge_of_the_mentioned_waits_out_a_post_delete(&world).await;
    scenario_a_post_edit_waits_out_a_purge_of_the_mentioned(&world).await;
    scenario_a_purge_of_the_mentioned_waits_out_a_post_edit(&world).await;
}

/// A fresh board, its owner's handle on it, and a member the owner's posts
/// may name: `(owner, named, named_account)`, `named` the member's username.
async fn named_on_board(world: &World, prefix: &str) -> (CordSpaceWriter, String, Uuid) {
    let pool = &world.pool;
    let (owner_account, owner) =
        fuz_testing::seed_account_actor(pool, &format!("{prefix}_owner")).await;
    let named = format!("{prefix}_named");
    let (account, member) = fuz_testing::seed_account_actor(pool, &named).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, member, CordRole::Member).await;
    let board = world.space(owner, cord, "forum", "the board").await;
    (
        CordSpaceWriter {
            cord_id: cord,
            space_id: board,
            actor_id: owner,
            account_id: owner_account,
        },
        named,
        account,
    )
}

/// How many mention rows the posts of `space` hold.
async fn space_mention_count(pool: &Pool, space: Uuid) -> i64 {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT count(*) FROM cord_forum_mention m
             JOIN cord_forum_post p ON p.id = m.post_id
             WHERE p.space_id = $1",
            &[&space],
        )
        .await
        .expect("count the mentions")
        .get(0)
}

/// Start a thread whose opening post says `body`, in `client`'s transaction.
async fn write_thread_saying<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    author: CordSpaceWriter,
    body: &str,
) -> Result<cord_server::cord_forum_queries::CordForumThreadCreated, CordForumError> {
    query_cord_forum_thread_create(
        client,
        &CordForumThreadDraft {
            writer: author,
            title: "named",
            body,
            nonce: &Uuid::new_v4().to_string(),
        },
    )
    .await
    .map(|sent| {
        sent.written()
            .expect("the forum's suites write with approval off")
    })
}

/// The purge holds the mentioned member's account first: the write waits on
/// it holding no counter, so another write to the space goes on meanwhile,
/// then reads them gone and writes its post mentioning no one.
async fn scenario_a_post_mention_waits_out_a_purge_of_the_mentioned(world: &World) {
    let pool = &world.pool;
    let (owner, named, account) = named_on_board(world, "fm_purge_first").await;
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let writing = tokio::spawn({
        let pool = pool.clone();
        let body = format!("@{named} are you there?");
        async move { in_tx!(pool, |tx| write_thread_saying(&tx, owner, &body)) }
    });
    fuz_testing::until_blocked_by(pool, purge_pid, "the write waits on the mentioned account")
        .await;
    let meanwhile = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        world.thread(owner.actor_id, owner.cord_id, owner.space_id, "meanwhile"),
    )
    .await
    .expect("a write meanwhile isn't held at the counter");
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    purge.commit().await.expect("the purge commits");
    let written = writing
        .await
        .expect("the write task")
        .expect("the write commits");
    assert!(written.post.mentions.is_empty(), "{written:?}");
    assert!(written.post.seq > meanwhile["post"]["seq"].as_i64().expect("a seq"));
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
}

/// The write holds the mentioned member's account first: the purge waits on
/// it, then commits after it, its cascade taking the new mention row.
async fn scenario_a_purge_waits_out_a_post_mention_of_the_purged(world: &World) {
    let pool = &world.pool;
    let (owner, named, account) = named_on_board(world, "fm_write_first").await;
    held_tx!(pool, write);
    let written = write_thread_saying(&write, owner, &format!("@{named} just in time"))
        .await
        .expect("the write");
    assert_eq!(written.post.mentions.len(), 1);
    purge_second(pool, write, account, "the purge waits on the write").await;
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
    let listed = world
        .posts(
            owner.actor_id,
            owner.cord_id,
            owner.space_id,
            &json!({ "id": written.thread.id }),
            json!({}),
        )
        .await;
    assert_eq!(listed["posts"][0]["mentions"], json!([]));
}

/// The purge holds the mentioned member's account and has cascaded,
/// uncommitted: the owner's delete holds the counter and waits on that
/// account, never on a mention row, then drops nothing the purge took and
/// commits.
async fn scenario_a_post_delete_waits_out_a_purge_of_the_mentioned(world: &World) {
    let pool = &world.pool;
    let (owner, named, account) = named_on_board(world, "fm_purge_then_drop").await;
    let written = in_tx!(pool, |tx| write_thread_saying(
        &tx,
        owner,
        &format!("hey @{named}")
    ))
    .expect("the thread");
    assert_eq!(written.post.mentions.len(), 1);
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    let post_id = written.post.id;
    let deleting = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_delete(&tx, owner, post_id)) }
    });
    fuz_testing::until_blocked_by(pool, purge_pid, "the delete waits on the mentioned account")
        .await;
    assert_eq!(
        crate::common::tables_waited_on(pool, purge_pid).await,
        ["account"],
        "the delete waits at the mentioned account, not a mention row"
    );
    purge.commit().await.expect("the purge commits");
    let deleted = deleting
        .await
        .expect("the delete task")
        .expect("the delete commits");
    assert!(deleted.written.is_some());
    assert!(deleted.post.mentions.is_empty());
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
}

/// The owner's delete holds the mentioned member's account first: the purge
/// waits on it, then commits after, finding the rows the delete dropped gone.
async fn scenario_a_purge_of_the_mentioned_waits_out_a_post_delete(world: &World) {
    let pool = &world.pool;
    let (owner, named, account) = named_on_board(world, "fm_drop_then_purge").await;
    let written = in_tx!(pool, |tx| write_thread_saying(
        &tx,
        owner,
        &format!("hey @{named}")
    ))
    .expect("the thread");
    held_tx!(pool, delete, delete_pid);
    let deleted = write_delete(&delete, owner, written.post.id)
        .await
        .expect("the delete");
    assert!(deleted.written.is_some());
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    fuz_testing::until_blocked_by(pool, delete_pid, "the purge waits on the delete").await;
    assert_eq!(
        crate::common::tables_waited_on(pool, delete_pid).await,
        ["account"],
        "the purge waits at the account the delete holds"
    );
    delete.commit().await.expect("the delete commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
}

/// A fresh board, its owner's handle on it, and an account with two actors
/// in the cord, both of which the owner's thread mentions by its name:
/// `(owner, account, opening post)`.
async fn twins_named_on_board(world: &World, prefix: &str) -> (CordSpaceWriter, Uuid, Uuid) {
    let pool = &world.pool;
    let (owner, named, account) = named_on_board(world, prefix).await;
    let second = fuz_testing::seed_extra_actor(pool, account, &format!("{prefix} second")).await;
    add_member(pool, owner.cord_id, second, CordRole::Member).await;
    let written = in_tx!(pool, |tx| write_thread_saying(
        &tx,
        owner,
        &format!("hey @{named}, both of you")
    ))
    .expect("the thread");
    assert_eq!(written.post.mentions.len(), 2);
    (owner, account, written.post.id)
}

/// The purge holds the twins' account and has cascaded, uncommitted: the
/// owner's edit, dropping the name, holds the counter and waits on that
/// account, never on a mention row, whose two the purge takes in an order of
/// its own, then replaces nothing the purge took and commits.
async fn scenario_a_post_edit_waits_out_a_purge_of_the_mentioned(world: &World) {
    let pool = &world.pool;
    let (owner, account, post_id) = twins_named_on_board(world, "fm_purge_then_edit").await;
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    let editing = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| write_edit(&tx, owner, post_id, "nobody now")) }
    });
    fuz_testing::until_blocked_by(pool, purge_pid, "the edit waits on the mentioned account").await;
    assert_eq!(
        crate::common::tables_waited_on(pool, purge_pid).await,
        ["account"],
        "the edit waits at the mentioned account, not a mention row"
    );
    purge.commit().await.expect("the purge commits");
    let edited = editing
        .await
        .expect("the edit task")
        .expect("the edit commits");
    assert!(edited.written.is_some());
    assert!(edited.post.mentions.is_empty());
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
}

/// The owner's edit holds the twins' account first: the purge waits on it,
/// then commits after, finding the rows the edit replaced gone.
async fn scenario_a_purge_of_the_mentioned_waits_out_a_post_edit(world: &World) {
    let pool = &world.pool;
    let (owner, account, post_id) = twins_named_on_board(world, "fm_edit_then_purge").await;
    held_tx!(pool, edit, edit_pid);
    let edited = write_edit(&edit, owner, post_id, "nobody now")
        .await
        .expect("the edit");
    assert!(edited.written.is_some());
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    fuz_testing::until_blocked_by(pool, edit_pid, "the purge waits on the edit").await;
    assert_eq!(
        crate::common::tables_waited_on(pool, edit_pid).await,
        ["account"],
        "the purge waits at the account the edit holds"
    );
    edit.commit().await.expect("the edit commits");
    purging
        .await
        .expect("the purge task")
        .expect("the purge commits");
    assert_eq!(space_mention_count(pool, owner.space_id).await, 0);
}

/// A write mentioning a listed member waits at the counter while a change
/// takes that member off the restricted board: once it commits, the write
/// goes on, mentioning only who the audience read under the counter reaches.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_post_mentions_only_the_audience_read_under_the_counter() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    for reply in [false, true] {
        scenario_a_mention_closed_off_meanwhile_reaches_no_one(&world, reply).await;
    }
    scenario_an_edit_mention_closed_off_meanwhile_reaches_no_one(&world).await;
}

/// A restricted board its owner and two listed members see:
/// `(owner, cord, board, kept, dropped)`, the members named `{prefix}_kept`
/// and `{prefix}_dropped`.
async fn veiled_board(world: &World, prefix: &str) -> (Uuid, Uuid, Uuid, Uuid, Uuid) {
    let pool = &world.pool;
    let owner = seed_actor(pool, &format!("{prefix}_owner")).await;
    let kept = seed_actor(pool, &format!("{prefix}_kept")).await;
    let dropped = seed_actor(pool, &format!("{prefix}_dropped")).await;
    let cord = create_cord(pool, prefix, owner).await.id;
    add_member(pool, cord, kept, CordRole::Member).await;
    add_member(pool, cord, dropped, CordRole::Member).await;
    let board = world
        .space_with(
            owner,
            cord,
            "forum",
            "a closed board",
            json!({ "restricted": true, "actor_ids": [kept, dropped] }),
        )
        .await;
    (owner, cord, board, kept, dropped)
}

/// Take `dropped` off `board`'s list in a transaction left open, holding the
/// counter as the change does.
async fn take_off(
    change: &deadpool_postgres::Transaction<'_>,
    owner: Uuid,
    (cord, board): (Uuid, Uuid),
    dropped: Uuid,
) {
    let locked = query_cord_space_lock_for_visibility(
        change,
        cord,
        board,
        owner,
        &[dropped],
        CordKindMounts::ALL,
    )
    .await
    .expect("the change's locks");
    query_cord_space_counter_audience_lock(change, CordCountedKind::Forum, board)
        .await
        .expect("the audience lock");
    query_cord_space_members_remove(change, &locked, &[dropped])
        .await
        .expect("off the list");
}

async fn scenario_a_mention_closed_off_meanwhile_reaches_no_one(world: &World, reply: bool) {
    let pool = &world.pool;
    let prefix = if reply {
        "fm_veil_reply"
    } else {
        "fm_veil_thread"
    };
    let (owner, cord, board, kept, dropped) = veiled_board(world, prefix).await;
    let thread = world.thread(owner, cord, board, "inside").await;
    let body = format!("@{prefix}_kept @{prefix}_dropped");
    held_tx!(pool, change);
    take_off(&change, owner, (cord, board), dropped).await;
    let (method, params) = if reply {
        (
            "cord_forum_post_create",
            json!({ "cord_id": cord, "space_id": board, "parent_id": thread["post"]["id"], "body": body, "nonce": "late" }),
        )
    } else {
        (
            "cord_forum_thread_create",
            json!({ "cord_id": cord, "space_id": board, "title": "late", "body": body, "nonce": "late" }),
        )
    };
    let writing = world.spawn_call(owner, method, params);
    let written = assert_rpc_ok(
        commit_once_waited_on(pool, change, writing, "the write waits at the counter").await,
    );
    assert_eq!(written["post"]["mentions"], json!([kept]));
    assert_eq!(mention_rows(pool, &written["post"]).await, [kept]);
}

async fn scenario_an_edit_mention_closed_off_meanwhile_reaches_no_one(world: &World) {
    let pool = &world.pool;
    let prefix = "fm_veil_edit";
    let (owner, cord, board, kept, dropped) = veiled_board(world, prefix).await;
    let thread = world.thread(owner, cord, board, "inside").await;
    held_tx!(pool, change);
    take_off(&change, owner, (cord, board), dropped).await;
    let writing = world.spawn_call(
        owner,
        "cord_forum_post_update",
        json!({ "cord_id": cord, "space_id": board, "post_id": thread["post"]["id"], "body": format!("@{prefix}_kept @{prefix}_dropped") }),
    );
    let edited = assert_rpc_ok(
        commit_once_waited_on(pool, change, writing, "the edit waits at the counter").await,
    );
    assert_eq!(edited["post"]["mentions"], json!([kept]));
    assert_eq!(mention_rows(pool, &thread["post"]).await, [kept]);
}

/// An edit of `post_id` to `body`, in `client`'s transaction.
async fn write_edit<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    writer: CordSpaceWriter,
    post_id: Uuid,
    body: &str,
) -> Result<cord_server::cord_forum_queries::CordForumPostChanged, CordForumError> {
    query_cord_forum_post_update(client, &CordForumPostTarget { writer, post_id }, body, None)
        .await
        .map(|sent| {
            sent.written()
                .expect("the forum's suites write with approval off")
        })
}

/// A delete of `post_id`, in `client`'s transaction.
async fn write_delete<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    writer: CordSpaceWriter,
    post_id: Uuid,
) -> Result<cord_server::cord_forum_queries::CordForumPostChanged, CordForumError> {
    query_cord_forum_post_delete(client, &CordForumPostTarget { writer, post_id }).await
}

/// A lock of `thread_id`, in `client`'s transaction.
async fn write_lock<C: deadpool_postgres::GenericClient + ?Sized>(
    client: &C,
    writer: CordSpaceWriter,
    thread_id: Uuid,
) -> Result<cord_server::cord_forum_queries::CordForumThreadUpdated, CordForumError> {
    query_cord_forum_thread_update(
        client,
        &CordForumThreadFlags {
            writer,
            thread_id,
            pinned: None,
            locked: Some(true),
        },
    )
    .await
}

/// Every write to a forum waits at its counter for the one before it, whatever
/// either is, and takes the next change number once that commits, so the
/// numbers follow commit order. Meanwhile a page shows neither the write nor
/// its number, and reading on from that page finds it once it commits.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn change_numbers_follow_commit_order() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (owner, cord, board, author) = board_of(&world, "forum_order").await;
    let started = world.thread(owner, cord, board, "the topic").await;
    let mut posts = Vec::new();
    for _ in 0..2 {
        posts.push(world.reply(owner, cord, board, &started["post"]).await);
    }
    let space = json!({ "cord_id": cord, "space_id": board });
    let thread_id = started["thread"]["id"].clone();
    for (method, extra) in [
        (
            "cord_forum_thread_create",
            json!({ "title": "t", "body": "b", "nonce": "order-t" }),
        ),
        (
            "cord_forum_post_create",
            json!({ "parent_id": posts[0]["id"], "body": "b", "nonce": "order-r" }),
        ),
        (
            "cord_forum_post_update",
            json!({ "post_id": posts[0]["id"], "body": "later" }),
        ),
        (
            "cord_forum_post_delete",
            json!({ "post_id": posts[1]["id"] }),
        ),
        (
            "cord_forum_thread_update",
            json!({ "thread_id": thread_id, "pinned": true }),
        ),
    ] {
        let page = |after_seq: i64| {
            world.posts(
                owner,
                cord,
                board,
                &started["thread"],
                json!({ "after_seq": after_seq }),
            )
        };
        let before = page(0).await;
        held_tx!(pool, first);
        let held = write_edit(&first, author, uuid_of(&started["post"]), method)
            .await
            .expect("the first write");
        assert_eq!(page(0).await, before, "nothing of the uncommitted write");
        let waiting = world.spawn_call(owner, method, with_params(space.clone(), extra));
        let second = assert_rpc_ok(commit_once_waited_on(pool, first, waiting, method).await);
        let second = change_of(second.get("post").unwrap_or_else(|| &second["thread"]));
        assert_eq!(
            (held.post.changed_seq, second),
            (held.thread.changed_seq, held.post.changed_seq + 1),
            "{method}"
        );
        let known = before["last_change"].as_i64().expect("last_change");
        let (changed, now) = world
            .changes(owner, cord, board, Some(&started["thread"]), known, 10)
            .await;
        assert_eq!(changed[0]["id"], started["post"]["id"], "{method}");
        assert_eq!(now, second, "{method}");
    }
}

/// A write judges its thread by what the write before it left, once it has
/// waited for it: a plain member's reply or edit that waits out a lock is
/// refused, a reply that waits out the delete of a thread's last post finds no
/// thread, and a delete that waits out another's counts the one post fewer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_write_judges_its_thread_once_it_holds_the_counter() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    let pool = &world.pool;
    let (owner, cord, board, _, member) = member_of_board(&world, "forum_judge").await;
    let manager = CordSpaceWriter {
        actor_id: owner,
        account_id: account_of(pool, owner).await,
        ..member
    };
    let space = json!({ "cord_id": cord, "space_id": board });
    for edit in [false, true] {
        let started = world.thread(member.actor_id, cord, board, "locked").await;
        held_tx!(pool, lock);
        write_lock(&lock, manager, uuid_of(&started["thread"]))
            .await
            .expect("the lock");
        let (method, extra) = if edit {
            (
                "cord_forum_post_update",
                json!({ "post_id": started["post"]["id"], "body": "late" }),
            )
        } else {
            (
                "cord_forum_post_create",
                json!({ "parent_id": started["post"]["id"], "body": "late", "nonce": "late" }),
            )
        };
        let waiting = world.spawn_call(member.actor_id, method, with_params(space.clone(), extra));
        let refused = commit_once_waited_on(pool, lock, waiting, method).await;
        assert_rpc_err(
            &refused,
            StatusCode::FORBIDDEN,
            ERROR_CORD_FORUM_THREAD_LOCKED,
        );
    }

    let started = world.thread(member.actor_id, cord, board, "last").await;
    held_tx!(pool, delete);
    write_delete(&delete, member, uuid_of(&started["post"]))
        .await
        .expect("the delete");
    let waiting = world.spawn_call(
        owner,
        "cord_forum_post_create",
        with_params(
            space.clone(),
            json!({ "parent_id": started["post"]["id"], "body": "late", "nonce": "late" }),
        ),
    );
    assert_rpc_err(
        &commit_once_waited_on(pool, delete, waiting, "the reply waits on the delete").await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_FORUM_THREAD_NOT_FOUND,
    );

    let started = world.thread(member.actor_id, cord, board, "two").await;
    let reply = world.reply(owner, cord, board, &started["post"]).await;
    held_tx!(pool, delete);
    write_delete(&delete, member, uuid_of(&started["post"]))
        .await
        .expect("the first delete");
    let waiting = world.spawn_call(
        owner,
        "cord_forum_post_delete",
        with_params(space, json!({ "post_id": reply["id"] })),
    );
    let second = assert_rpc_ok(
        commit_once_waited_on(pool, delete, waiting, "the second delete waits").await,
    );
    assert_eq!(second["thread"]["live_count"], 0);
}

/// An edit, a delete, or a lock and a purge of whoever makes it wait each
/// other out at their account; a delete and a purge of the post's author, at
/// the author's, before the counter; and a lock waits on no purge of the
/// thread's author, whose post it only reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn a_forum_change_and_a_purge_wait_each_other_out() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_change_waits_out_a_purge_of_who_makes_it(&world).await;
    scenario_a_purge_waits_out_a_change(&world).await;
    scenario_a_delete_waits_out_a_purge_of_the_author(&world).await;
    scenario_a_lock_passes_a_purge_of_the_threads_author(&world).await;
}

async fn scenario_a_change_waits_out_a_purge_of_who_makes_it(world: &World) {
    let pool = &world.pool;
    for method in [
        "cord_forum_post_update",
        "cord_forum_post_delete",
        "cord_forum_thread_update",
    ] {
        let (owner, cord, board, account, writer) =
            member_of_board(world, &format!("purge_{method}")).await;
        let started = world.thread(writer.actor_id, cord, board, "mine").await;
        let (post, thread) = (uuid_of(&started["post"]), uuid_of(&started["thread"]));
        let changed = purge_first(pool, account, method, {
            let pool = pool.clone();
            async move {
                match method {
                    "cord_forum_post_update" => {
                        in_tx!(pool, |tx| write_edit(&tx, writer, post, "late")).map(drop)
                    }
                    "cord_forum_post_delete" => {
                        in_tx!(pool, |tx| write_delete(&tx, writer, post)).map(drop)
                    }
                    _ => in_tx!(pool, |tx| write_lock(&tx, writer, thread)).map(drop),
                }
            }
        })
        .await;
        assert!(
            matches!(changed, Err(CordForumError::CordNotFound)),
            "{method}: {changed:?}"
        );
        // the post stands, no one's
        let listed = world
            .posts(owner, cord, board, &started["thread"], json!({}))
            .await;
        assert_eq!(listed["posts"][0]["author_id"], Value::Null, "{method}");
        assert_eq!(listed["posts"][0]["body"], "about mine", "{method}");
        assert_eq!(listed["last_change"], 1, "{method}");
    }
}

async fn scenario_a_purge_waits_out_a_change(world: &World) {
    let pool = &world.pool;
    // the author's own edit, their own delete, and an owner's delete
    for (prefix, edits, moderated) in [
        ("edit_then_purge", true, false),
        ("delete_then_purge", false, false),
        ("removal_then_purge", false, true),
    ] {
        let (owner, cord, board, account, member) = member_of_board(world, prefix).await;
        let started = world.thread(member.actor_id, cord, board, "mine").await;
        world.reply(owner, cord, board, &started["post"]).await;
        let post = uuid_of(&started["post"]);
        let writer = if moderated {
            CordSpaceWriter {
                actor_id: owner,
                account_id: account_of(pool, owner).await,
                ..member
            }
        } else {
            member
        };
        held_tx!(pool, change);
        let changed = if edits {
            write_edit(&change, writer, post, "in time").await
        } else {
            write_delete(&change, writer, post).await
        };
        assert!(changed.expect("the change").written.is_some());
        purge_second(pool, change, account, prefix).await;
        let listed = world
            .posts(owner, cord, board, &started["thread"], json!({}))
            .await;
        let post = &listed["posts"][0];
        assert_eq!(post["author_id"], Value::Null, "{prefix}");
        assert_eq!(post["body"], if edits { "in time" } else { "" }, "{prefix}");
        // whose delete it was outlives who it was
        let by_author = if edits {
            Value::Null
        } else {
            json!(!moderated)
        };
        assert_eq!(post["deleted_by_author"], by_author, "{prefix}");
    }
}

/// The purge of the post's author holds their account first: an owner's delete
/// waits there holding no counter, so others write on, then deletes a post no
/// one wrote.
async fn scenario_a_delete_waits_out_a_purge_of_the_author(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, account, member) = member_of_board(world, "removal_waits").await;
    let started = world.thread(member.actor_id, cord, board, "mine").await;
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let deleting = world.spawn_call(
        owner,
        "cord_forum_post_delete",
        json!({ "cord_id": cord, "space_id": board, "post_id": started["post"]["id"] }),
    );
    fuz_testing::until_blocked_by(pool, purge_pid, "the delete waits on the author's account")
        .await;
    world.thread(owner, cord, board, "meanwhile").await;
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    purge.commit().await.expect("the purge commits");
    let deleted = assert_rpc_ok(deleting.await.expect("the delete"));
    assert_eq!(deleted["post"]["author_id"], Value::Null);
    assert_eq!(deleted["post"]["deleted_by_author"], false);
    assert_eq!(change_of(&deleted["post"]), 3);
}

/// The thread's author is mid-purge, their post already nulled: a lock reads
/// their post and waits on nothing, and both commit.
async fn scenario_a_lock_passes_a_purge_of_the_threads_author(world: &World) {
    let pool = &world.pool;
    let (owner, cord, board, account, member) = member_of_board(world, "lock_passes").await;
    let started = world.thread(member.actor_id, cord, board, "mine").await;
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    let locked = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        world.flag(
            owner,
            cord,
            board,
            &started["thread"],
            json!({ "locked": true }),
        ),
    )
    .await
    .expect("the lock waits on nothing");
    assert_eq!(assert_rpc_ok(locked)["thread"]["locked"], true);
    purge.commit().await.expect("the purge commits");
    let listed = world
        .posts(owner, cord, board, &started["thread"], json!({}))
        .await;
    assert_eq!(listed["thread"]["locked"], true);
    assert_eq!(listed["thread"]["author_id"], Value::Null);
}
