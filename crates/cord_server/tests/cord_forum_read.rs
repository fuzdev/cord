//! Database tests for what a reader has left to read in a forum
//! (`cord_server::cord_forum_read_queries`, and the forum's read verbs in
//! `cord_forum_actions`).
//!
//! What only the database can show: posts read out of order leave the ones
//! between unread, and once they're read too one marker stands for them all;
//! a thread is unread until its opening post is read; a reader's own posts
//! and deleted ones are never unread, a purged author's still are; the three
//! reads that say what's unread agree; a place in the space moved past what
//! was read in a thread leaves nothing stuck; someone who joins, comes back,
//! or comes to see a forum starts with nothing unread; a number the thread
//! holds no post under is ignored; marking a thread or a forum read stops at
//! the number named and at the newest written, only moves forward, and drops
//! what it covers; the caps say when there's more; the unread posts that
//! mention the reader are named among them, a subset gone once read, never a
//! deleted one, an edit's new mention counted only on an unread post, and one
//! past the cap not until more is read; every refusal is masked in
//! order; a deleted space keeps what was read in it and a purge takes the
//! reader's. On PostgreSQL only, two reads of one thread by one reader run one
//! at a time, so neither leaves a row behind; a read and a purge of its reader
//! wait each other out; a reply that commits while a read waits stays unread,
//! as does one still uncommitted when everything is marked read; and marking a
//! forum read and reading a thread of it wait each other out at the thread's
//! marker, losing nothing read past the mark.
//!
//! The verbs run through the spine's dispatcher over `cordd`'s specs, every
//! kind mounted, on a database over the full chain
//! (`crate::common::full_chain_db`).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use crate::common::{
    CordDispatcher, Remover, account_of, add_member, commit_once_waited_on, create_cord,
    full_chain_db, held_tx, mint, postgres_full_chain_db, purge_first, purge_second, seed_actor,
    with_params,
};
use axum::http::StatusCode;
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_authz::CordRole;
use cord_server::cord_forum_actions::ERROR_CORD_FORUM_THREAD_NOT_FOUND;
use cord_server::cord_forum_queries::{
    CordForumError, CordForumReplyDraft, query_cord_forum_reply_create,
};
use cord_server::cord_forum_read_queries::{
    CORD_FORUM_UNREAD_SEQS_MAX, CORD_FORUM_UNREAD_THREADS_MAX, query_cord_forum_read_set,
    query_cord_forum_read_through, query_cord_forum_thread_read_through,
    query_cord_forum_unread_list,
};
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_write::CordSpaceWriter;
use fuz_db::Pool;
use fuz_testing::{assert_rpc_err, in_tx};
use serde_json::{Value, json};
use uuid::Uuid;

/// A `seq` past anything written here.
const FAR: i64 = 1 << 40;

fn id_of(value: &Value) -> Uuid {
    serde_json::from_value(value["id"].clone()).expect("an id")
}

fn seqs_of(value: &Value) -> Vec<i64> {
    serde_json::from_value(value.clone()).expect("a list of seqs")
}

/// A forum space of a cord, its owner, and a member who reads it.
struct Board {
    cord: Uuid,
    space: Uuid,
    owner: Uuid,
    member: Uuid,
    /// The member, as the queries name them.
    reader: CordSpaceWriter,
}

impl Board {
    /// The params that name the space, with `extra`'s.
    fn params(&self, extra: Value) -> Value {
        with_params(
            json!({ "cord_id": self.cord, "space_id": self.space }),
            extra,
        )
    }
}

/// A thread, its opening post, and the numbers its posts have taken.
#[derive(Clone)]
struct Thread {
    id: Uuid,
    opening: Uuid,
    seq: i64,
}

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

    /// A fresh cord with an open forum space, its owner and a member, their
    /// usernames after `prefix`.
    async fn board(&self, prefix: &str) -> Board {
        let owner = seed_actor(&self.pool, &format!("{prefix}_owner")).await;
        let member = seed_actor(&self.pool, &format!("{prefix}_member")).await;
        let cord = create_cord(&self.pool, prefix, owner).await.id;
        add_member(&self.pool, cord, member, CordRole::Member).await;
        let space = self.space(owner, cord, "forum", json!({})).await;
        Board {
            cord,
            space,
            owner,
            member,
            reader: CordSpaceWriter {
                cord_id: cord,
                space_id: space,
                actor_id: member,
                account_id: account_of(&self.pool, member).await,
            },
        }
    }

    async fn space(&self, owner: Uuid, cord: Uuid, kind: &str, extra: Value) -> Uuid {
        self.create_space(
            owner,
            with_params(
                json!({ "cord_id": cord, "kind": kind, "name": "the board" }),
                extra,
            ),
        )
        .await
    }

    async fn thread(&self, board: &Board, author: Uuid) -> Thread {
        let created = self
            .ok(
                author,
                "cord_forum_thread_create",
                board.params(json!({ "title": "t", "body": "b", "nonce": Uuid::new_v4() })),
            )
            .await;
        Thread {
            id: id_of(&created["thread"]),
            opening: id_of(&created["post"]),
            seq: created["post"]["seq"].as_i64().expect("a seq"),
        }
    }

    /// Reply to `thread`'s opening post as `author`, returning its `seq`.
    async fn reply(&self, board: &Board, thread: &Thread, author: Uuid) -> i64 {
        self.ok(
            author,
            "cord_forum_post_create",
            board.params(
                json!({ "parent_id": thread.opening, "body": "b", "nonce": Uuid::new_v4() }),
            ),
        )
        .await["post"]["seq"]
            .as_i64()
            .expect("a seq")
    }

    async fn read_set(&self, board: &Board, actor: Uuid, thread: &Thread, seqs: &[i64]) {
        let answer = self
            .ok(
                actor,
                "cord_forum_read_set",
                board.params(json!({ "thread_id": thread.id, "seqs": seqs })),
            )
            .await;
        assert_eq!(answer, json!({ "ok": true }));
    }

    async fn read_through(&self, board: &Board, actor: Uuid, seq: i64) -> i64 {
        self.ok(
            actor,
            "cord_forum_read_through",
            board.params(json!({ "seq": seq })),
        )
        .await["read_seq"]
            .as_i64()
            .expect("read_seq")
    }

    async fn thread_read_through(
        &self,
        board: &Board,
        actor: Uuid,
        thread: &Thread,
        seq: i64,
    ) -> i64 {
        self.ok(
            actor,
            "cord_forum_thread_read_through",
            board.params(json!({ "thread_id": thread.id, "seq": seq })),
        )
        .await["read_seq"]
            .as_i64()
            .expect("read_seq")
    }

    /// `actor`'s unread entry for `board`, whole; `None` when the list leaves
    /// the space out.
    async fn unread_entry(&self, board: &Board, actor: Uuid) -> Option<Value> {
        self.ok(
            actor,
            "cord_forum_unread_list",
            json!({ "cord_id": board.cord }),
        )
        .await["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .find(|space| space["space_id"] == json!(board.space))
            .cloned()
    }

    /// What `actor` has left to read in `thread`, by the unread list, the
    /// thread list, and the post list, which must agree.
    async fn unread(&self, board: &Board, actor: Uuid, thread: &Thread) -> Vec<i64> {
        let in_threads = |threads: &Value| -> Vec<i64> {
            threads
                .as_array()
                .expect("a list")
                .iter()
                .find(|entry| entry["thread_id"] == json!(thread.id))
                .map_or_else(Vec::new, |entry| {
                    assert_eq!(entry["has_more"], false);
                    seqs_of(&entry["seqs"])
                })
        };
        let entry = self.unread_entry(board, actor).await.expect("the space");
        let listed = in_threads(&entry["threads"]);
        let threads = self
            .ok(
                actor,
                "cord_forum_thread_list",
                board.params(json!({ "order": "activity" })),
            )
            .await;
        assert_eq!(in_threads(&threads["unread"]), listed, "the thread list");
        let posts = self
            .ok(
                actor,
                "cord_forum_post_list",
                board.params(json!({ "thread_id": thread.id })),
            )
            .await;
        assert_eq!(seqs_of(&posts["unread"]), listed, "the post list");
        listed
    }
}

/// What's kept of `actor`'s reading in `thread`: the marker, if any, and the
/// rows past it.
async fn kept(pool: &Pool, actor: Uuid, thread: &Thread) -> (Option<i64>, Vec<i64>) {
    let client = pool.get().await.expect("pool.get");
    let marker = client
        .query_opt(
            "SELECT seq FROM cord_forum_thread_read WHERE actor_id = $1 AND thread_id = $2",
            &[&actor, &thread.id],
        )
        .await
        .expect("read the marker")
        .map(|row| row.get(0));
    let rows = client
        .query(
            "SELECT seq FROM cord_forum_post_read
             WHERE actor_id = $1 AND thread_id = $2 ORDER BY seq",
            &[&actor, &thread.id],
        )
        .await
        .expect("read the rows")
        .iter()
        .map(|row| row.get(0))
        .collect();
    (marker, rows)
}

/// `actor`'s place in the space itself.
async fn baseline(pool: &Pool, actor: Uuid, space: Uuid) -> Option<i64> {
    pool.get()
        .await
        .expect("pool.get")
        .query_opt(
            "SELECT seq FROM cord_read_marker WHERE actor_id = $1 AND space_id = $2",
            &[&actor, &space],
        )
        .await
        .expect("read the baseline")
        .map(|row| row.get(0))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reader_keeps_what_they_have_left() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_a_hole_stays_unread_until_its_read(&world).await;
    scenario_what_is_never_unread(&world).await;
    scenario_a_purged_authors_post_stays_unread(&world).await;
    scenario_other_numbers_are_ignored(&world).await;
    scenario_a_moved_baseline_leaves_nothing_stuck(&world).await;
    scenario_newcomers_start_with_nothing_unread(&world).await;
    scenario_marking_a_thread_read(&world).await;
    scenario_marking_a_forum_read(&world).await;
    scenario_the_caps_say_more(&world).await;
    scenario_the_masks(&world).await;
    scenario_what_outlives_a_delete_and_a_purge(&world).await;
}

/// A board whose thread holds the posts 1, 7, and 10, another thread's
/// between them.
async fn holed(world: &World, prefix: &str) -> (Board, Thread, Thread) {
    let board = world.board(prefix).await;
    let thread = world.thread(&board, board.owner).await;
    let other = world.thread(&board, board.owner).await;
    for _ in 3..=6 {
        world.reply(&board, &other, board.owner).await;
    }
    assert_eq!(world.reply(&board, &thread, board.owner).await, 7);
    for _ in 8..=9 {
        world.reply(&board, &other, board.owner).await;
    }
    assert_eq!(world.reply(&board, &thread, board.owner).await, 10);
    (board, thread, other)
}

/// Reading 1 and 10 of 1, 7, and 10 leaves 7 unread, the marker just below it
/// and 10 kept in a row; reading 7 leaves one marker and no row.
async fn scenario_a_hole_stays_unread_until_its_read(world: &World) {
    let (board, thread, other) = holed(world, "hole").await;
    let reader = board.member;
    // a new thread is unread from its opening post
    assert_eq!(world.unread(&board, reader, &thread).await, [1, 7, 10]);
    assert_eq!(kept(&world.pool, reader, &thread).await, (None, vec![]));

    world.read_set(&board, reader, &thread, &[10, 1, 10]).await;
    assert_eq!(world.unread(&board, reader, &thread).await, [7]);
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(6), vec![10])
    );
    // again: nothing changes
    world.read_set(&board, reader, &thread, &[1, 10]).await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(6), vec![10])
    );

    world.read_set(&board, reader, &thread, &[7]).await;
    assert_eq!(
        world.unread(&board, reader, &thread).await,
        Vec::<i64>::new()
    );
    assert_eq!(kept(&world.pool, reader, &thread).await, (Some(10), vec![]));

    // the other thread, and the other reader, are as they were
    assert_eq!(
        world.unread(&board, reader, &other).await,
        [2, 3, 4, 5, 6, 8, 9]
    );
    let entry = world.unread_entry(&board, reader).await.expect("the space");
    assert_eq!(entry["last_seq"], 10);
    assert_eq!(entry["has_more"], false);
    assert_eq!(entry["threads"].as_array().expect("a list").len(), 1);

    // a reply after everything was read is unread, and alone
    let later = world.reply(&board, &thread, board.owner).await;
    assert_eq!(world.unread(&board, reader, &thread).await, [later]);
    // the threads come by their activity, the newest first
    let entry = world.unread_entry(&board, reader).await.expect("the space");
    assert_eq!(entry["threads"][0]["thread_id"], json!(thread.id));
    assert_eq!(entry["threads"][1]["thread_id"], json!(other.id));
    // and the thread list answers the same, in its page's order
    let listed = world
        .ok(
            reader,
            "cord_forum_thread_list",
            board.params(json!({ "order": "activity" })),
        )
        .await;
    assert_eq!(listed["unread"], entry["threads"]);
    // a page names its own posts alone
    let page = world
        .ok(
            reader,
            "cord_forum_post_list",
            board.params(json!({ "thread_id": other.id, "after_seq": 3, "limit": 2 })),
        )
        .await;
    assert_eq!(seqs_of(&page["unread"]), [4, 5]);
    let page = world
        .ok(
            reader,
            "cord_forum_post_list",
            board.params(json!({ "thread_id": other.id, "after_seq": FAR })),
        )
        .await;
    assert_eq!(page["unread"], json!([]));
}

/// A reader's own posts and deleted ones are never unread, and the marker
/// passes them by.
async fn scenario_what_is_never_unread(world: &World) {
    let board = world.board("never").await;
    let reader = board.member;
    let thread = world.thread(&board, reader).await;
    assert_eq!(
        world.unread(&board, reader, &thread).await,
        Vec::<i64>::new()
    );
    let entry = world.unread_entry(&board, reader).await.expect("the space");
    assert_eq!(entry["threads"], json!([]));
    // to anyone else it's unread
    assert_eq!(world.unread(&board, board.owner, &thread).await, [1]);

    let first = world.reply(&board, &thread, board.owner).await;
    world.reply(&board, &thread, reader).await;
    let gone = world.reply(&board, &thread, board.owner).await;
    let last = world.reply(&board, &thread, board.owner).await;
    assert_eq!(
        world.unread(&board, reader, &thread).await,
        [first, gone, last]
    );
    // by hand: no verb deletes a post yet
    world
        .pool
        .get()
        .await
        .expect("pool.get")
        .execute(
            "UPDATE cord_forum_post SET deleted_at = NOW(), deleted_by_author = true, body = ''
             WHERE space_id = $1 AND seq = $2",
            &[&board.space, &gone],
        )
        .await
        .expect("delete the post");
    assert_eq!(world.unread(&board, reader, &thread).await, [first, last]);
    // naming their own or a deleted one keeps no row
    world
        .read_set(&board, reader, &thread, &[1, gone, gone - 1])
        .await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(first - 1), vec![])
    );
    // the marker passes their own and the deleted one
    world.read_set(&board, reader, &thread, &[first]).await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(last - 1), vec![])
    );
    assert_eq!(world.unread(&board, reader, &thread).await, [last]);
}

/// A purge nulls an author and leaves their posts as unread as they were.
async fn scenario_a_purged_authors_post_stays_unread(world: &World) {
    let board = world.board("purged").await;
    let guest = seed_actor(&world.pool, "purged_guest").await;
    add_member(&world.pool, board.cord, guest, CordRole::Member).await;
    let thread = world.thread(&board, guest).await;
    let reply = world.reply(&board, &thread, guest).await;
    world.read_set(&board, board.member, &thread, &[1]).await;
    Remover::seed(&world.pool)
        .await
        .purge(&world.pool, account_of(&world.pool, guest).await)
        .await
        .expect("the purge commits");
    assert_eq!(world.unread(&board, board.member, &thread).await, [reply]);
    assert_eq!(world.unread(&board, board.owner, &thread).await, [1, reply]);
}

/// A number the thread holds no post under, whether another thread's,
/// another space's, or no post's, marks nothing anywhere.
async fn scenario_other_numbers_are_ignored(world: &World) {
    let (board, thread, other) = holed(world, "ignored").await;
    let reader = board.member;
    let sibling = Board {
        space: world
            .space(board.owner, board.cord, "forum", json!({}))
            .await,
        ..board
    };
    let theirs = world.thread(&sibling, sibling.owner).await;
    let before = world.unread(&board, reader, &other).await;
    world
        .read_set(&board, reader, &thread, &[2, 5, 9, 999, FAR])
        .await;
    assert_eq!(world.unread(&board, reader, &thread).await, [1, 7, 10]);
    assert_eq!(world.unread(&board, reader, &other).await, before);
    assert_eq!(kept(&world.pool, reader, &thread).await, (Some(0), vec![]));
    assert_eq!(kept(&world.pool, reader, &other).await, (None, vec![]));
    assert_eq!(world.unread(&sibling, reader, &theirs).await, [1]);
}

/// The space's baseline moved past what was read in a thread, by a removal
/// and a return: what it covers is read, and the next read compacts past it
/// rather than from where the marker stood.
async fn scenario_a_moved_baseline_leaves_nothing_stuck(world: &World) {
    let (board, thread, _) = holed(world, "moved").await;
    let reader = board.member;
    world.read_set(&board, reader, &thread, &[10]).await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(0), vec![10])
    );
    world
        .ok(
            board.owner,
            "cord_member_remove",
            json!({ "cord_id": board.cord, "actor_id": reader }),
        )
        .await;
    let missed = world.reply(&board, &thread, board.owner).await;
    let (token, _) = mint(&world.pool, board.cord, board.owner, None, None, false).await;
    world
        .ok(reader, "cord_invite_accept", json!({ "token": token }))
        .await;
    assert_eq!(
        baseline(&world.pool, reader, board.space).await,
        Some(missed)
    );
    assert_eq!(
        world.unread(&board, reader, &thread).await,
        Vec::<i64>::new()
    );
    let next = world.reply(&board, &thread, board.owner).await;
    let last = world.reply(&board, &thread, board.owner).await;
    assert_eq!(world.unread(&board, reader, &thread).await, [next, last]);
    // 1 and 7 were never read, and hold nothing back
    world.read_set(&board, reader, &thread, &[last]).await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(next - 1), vec![last])
    );
    world.read_set(&board, reader, &thread, &[next]).await;
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(last), vec![])
    );
}

/// Someone who joins the cord, or whom a restricted forum opens to (by its
/// list, by opening it, by a promotion), starts with nothing unread there,
/// and hears of what comes after.
async fn scenario_newcomers_start_with_nothing_unread(world: &World) {
    let board = world.board("newcomers").await;
    let unlisted = seed_actor(&world.pool, "newcomers_unlisted").await;
    let promoted = seed_actor(&world.pool, "newcomers_promoted").await;
    for actor in [unlisted, promoted] {
        add_member(&world.pool, board.cord, actor, CordRole::Member).await;
    }
    let inner = Board {
        space: world
            .space(
                board.owner,
                board.cord,
                "forum",
                json!({ "restricted": true }),
            )
            .await,
        ..board
    };
    let open = world.thread(&board, board.owner).await;
    let closed = world.thread(&inner, board.owner).await;
    world.reply(&inner, &closed, board.owner).await;
    // a forum they can't see isn't in the list
    assert_eq!(world.unread_entry(&inner, inner.member).await, None);

    let joiner = seed_actor(&world.pool, "newcomers_joiner").await;
    let (token, _) = mint(&world.pool, board.cord, board.owner, None, None, false).await;
    world
        .ok(joiner, "cord_invite_accept", json!({ "token": token }))
        .await;
    let named = |actor: Uuid| json!({ "cord_id": board.cord, "space_id": inner.space, "actor_ids": [actor] });
    world
        .ok(board.owner, "cord_space_member_add", named(inner.member))
        .await;
    world
        .ok(
            board.owner,
            "cord_member_role_set",
            json!({ "cord_id": board.cord, "actor_id": promoted, "role": "cord_steward" }),
        )
        .await;
    for actor in [inner.member, promoted] {
        assert_eq!(
            world.unread(&inner, actor, &closed).await,
            Vec::<i64>::new()
        );
    }
    world
        .ok(
            board.owner,
            "cord_space_update",
            inner.params(json!({ "restricted": false })),
        )
        .await;
    for actor in [inner.member, promoted, unlisted, joiner] {
        assert_eq!(
            world.unread(&inner, actor, &closed).await,
            Vec::<i64>::new()
        );
    }
    assert_eq!(world.unread(&board, joiner, &open).await, Vec::<i64>::new());
    // one who was there all along has it to read
    assert_eq!(world.unread(&board, unlisted, &open).await, [1]);
    let later = world.reply(&inner, &closed, board.owner).await;
    for actor in [inner.member, promoted, unlisted, joiner] {
        assert_eq!(world.unread(&inner, actor, &closed).await, [later]);
    }
}

/// Marking a thread read covers its posts through the number named and no
/// more, moves on over what was read past it, never goes back, and never
/// runs ahead of what's written.
async fn scenario_marking_a_thread_read(world: &World) {
    let (board, thread, other) = holed(world, "marked").await;
    let reader = board.member;
    let late = world.reply(&board, &thread, board.owner).await;
    world.read_set(&board, reader, &thread, &[late]).await;
    // 7 is named, 10 isn't
    assert_eq!(
        world.thread_read_through(&board, reader, &thread, 7).await,
        9
    );
    assert_eq!(world.unread(&board, reader, &thread).await, [10]);
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(9), vec![late])
    );
    // forward only
    assert_eq!(
        world.thread_read_through(&board, reader, &thread, 1).await,
        9
    );
    assert_eq!(world.unread(&board, reader, &thread).await, [10]);
    // past the newest is the newest
    assert_eq!(
        world
            .thread_read_through(&board, reader, &thread, FAR)
            .await,
        late
    );
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(late), vec![])
    );
    let next = world.reply(&board, &thread, board.owner).await;
    assert_eq!(world.unread(&board, reader, &thread).await, [next]);
    // the thread alone
    assert_eq!(world.unread(&board, reader, &other).await.len(), 7);
    assert_eq!(baseline(&world.pool, reader, board.space).await, None);
}

/// Marking a forum read moves the space's baseline through the number named,
/// under the same bounds, and drops the markers and rows it covers, keeping
/// what was read past it.
async fn scenario_marking_a_forum_read(world: &World) {
    let (board, thread, other) = holed(world, "forum_marked").await;
    let reader = board.member;
    world.read_set(&board, reader, &thread, &[7, 10]).await;
    world.read_set(&board, reader, &other, &[4]).await;
    // another forum's reading is its own
    let sibling = Board {
        space: world
            .space(board.owner, board.cord, "forum", json!({}))
            .await,
        ..board
    };
    let theirs = world.thread(&sibling, sibling.owner).await;
    world.read_set(&sibling, reader, &theirs, &[1]).await;

    assert_eq!(world.read_through(&board, reader, 8).await, 8);
    assert_eq!(
        world.unread(&board, reader, &thread).await,
        Vec::<i64>::new()
    );
    assert_eq!(world.unread(&board, reader, &other).await, [9]);
    assert_eq!(
        kept(&world.pool, reader, &thread).await,
        (Some(0), vec![10])
    );
    assert_eq!(kept(&world.pool, reader, &other).await, (None, vec![]));
    // forward only
    assert_eq!(world.read_through(&board, reader, 2).await, 8);
    // past the newest is the newest
    assert_eq!(world.read_through(&board, reader, FAR).await, 10);
    let entry = world.unread_entry(&board, reader).await.expect("the space");
    assert_eq!(entry["threads"], json!([]));
    assert_eq!(kept(&world.pool, reader, &thread).await, (None, vec![]));
    let next = world.reply(&board, &thread, board.owner).await;
    assert_eq!(world.unread(&board, reader, &thread).await, [next]);
    // the reader's alone, in this forum alone
    assert_eq!(world.read_through(&board, board.owner, 0).await, 0);
    assert_eq!(baseline(&world.pool, reader, sibling.space).await, None);
    assert_eq!(kept(&world.pool, reader, &theirs).await, (Some(1), vec![]));
}

/// Fill `board` by `author` with `threads` threads of `posts` posts each, by
/// hand, every thread's numbers together, returning the threads.
async fn fill(pool: &Pool, board: &Board, author: Uuid, threads: i64, posts: i64) -> Vec<Thread> {
    let client = pool.get().await.expect("pool.get");
    client
        .execute(
            "INSERT INTO cord_forum_thread
                 (space_id, seq, activity_seq, reply_count, changed_seq, live_count)
             SELECT $1, (n - 1) * $3::bigint + 1, n * $3::bigint, ($3::bigint - 1)::integer,
                 n * $3::bigint, $3::bigint::integer
             FROM generate_series(1, $2::bigint) n",
            &[&board.space, &threads, &posts],
        )
        .await
        .expect("fill the threads");
    client
        .execute(
            "INSERT INTO cord_forum_post
                 (space_id, thread_id, depth, seq, author_id, title, body, nonce, changed_seq)
             SELECT t.space_id, t.id, 0, t.seq, $2, 't', 'b', 'n' || t.seq, t.seq
             FROM cord_forum_thread t WHERE t.space_id = $1",
            &[&board.space, &author],
        )
        .await
        .expect("fill the opening posts");
    client
        .execute(
            "INSERT INTO cord_forum_post
                 (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce, changed_seq)
             SELECT p.space_id, p.thread_id, p.id, 1, p.seq + n, $2, 'b', 'n' || (p.seq + n),
                 p.seq + n
             FROM cord_forum_post p CROSS JOIN generate_series(1, $3::bigint - 1) n
             WHERE p.space_id = $1 AND p.parent_id IS NULL",
            &[&board.space, &author, &posts],
        )
        .await
        .expect("fill the replies");
    client
        .execute(
            "UPDATE cord_forum_space SET last_seq = $2, last_change = $2 WHERE space_id = $1",
            &[&board.space, &(threads * posts)],
        )
        .await
        .expect("set the counter");
    client
        .query(
            "SELECT t.id, p.id, t.seq FROM cord_forum_thread t
             JOIN cord_forum_post p ON p.thread_id = t.id AND p.parent_id IS NULL
             WHERE t.space_id = $1 ORDER BY t.seq",
            &[&board.space],
        )
        .await
        .expect("read the threads")
        .iter()
        .map(|row| Thread {
            id: row.get(0),
            opening: row.get(1),
            seq: row.get(2),
        })
        .collect()
}

/// A thread's unread numbers stop at their cap, the lowest first, and a
/// forum's threads at theirs, the most recently active first, each saying
/// there's more, and neither at exactly the cap.
async fn scenario_the_caps_say_more(world: &World) {
    let seqs_max = i64::try_from(CORD_FORUM_UNREAD_SEQS_MAX).expect("a cap");
    let board = world.board("long").await;
    let reader = board.member;
    let long = fill(&world.pool, &board, board.owner, 1, seqs_max + 1).await;
    let long = &long[0];
    for (has_more, first) in [(true, 1), (false, 2)] {
        let entry = world.unread_entry(&board, reader).await.expect("the space");
        let listed = world
            .ok(
                reader,
                "cord_forum_thread_list",
                board.params(json!({ "order": "new" })),
            )
            .await;
        assert_eq!(entry["threads"], listed["unread"]);
        let thread = &entry["threads"][0];
        assert_eq!(thread["has_more"], has_more);
        let expected: Vec<i64> = (first..first + seqs_max).collect();
        assert_eq!(seqs_of(&thread["seqs"]), expected);
        world.read_set(&board, reader, long, &[1]).await;
    }

    let threads_max = i64::try_from(CORD_FORUM_UNREAD_THREADS_MAX).expect("a cap");
    let board = world.board("wide").await;
    let reader = board.member;
    let wide = fill(&world.pool, &board, board.owner, threads_max + 1, 1).await;
    for (has_more, first) in [(true, 1), (false, 0)] {
        let entry = world.unread_entry(&board, reader).await.expect("the space");
        assert_eq!(entry["has_more"], has_more);
        let listed: Vec<Uuid> = entry["threads"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|thread| serde_json::from_value(thread["thread_id"].clone()).expect("an id"))
            .collect();
        let mut newest: Vec<Uuid> = wide[first..].iter().map(|thread| thread.id).collect();
        if !has_more {
            newest.pop();
        }
        newest.reverse();
        assert_eq!(listed, newest);
        let last = wide.last().expect("a thread");
        world.read_set(&board, reader, last, &[last.seq]).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_mentions_the_reader_is_named_among_the_unread() {
    let db = full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_unread_mentions_follow_the_unread(&world).await;
    scenario_unread_mentions_stop_at_the_cap(&world).await;
}

/// Reply `body` to `thread`'s opening post as `author`: its `seq` and id.
async fn reply_saying(
    world: &World,
    board: &Board,
    thread: &Thread,
    author: Uuid,
    body: &str,
) -> (i64, Uuid) {
    let post = world
        .ok(
            author,
            "cord_forum_post_create",
            board.params(
                json!({ "parent_id": thread.opening, "body": body, "nonce": Uuid::new_v4() }),
            ),
        )
        .await["post"]
        .clone();
    (post["seq"].as_i64().expect("a seq"), id_of(&post))
}

/// What `actor` has left to read in `thread`, and which of it mentions them,
/// by the unread list and the thread list, which must agree: `(seqs,
/// mentions)`, `mentions` checked a subset of `seqs`.
async fn unread_mentions(
    world: &World,
    board: &Board,
    actor: Uuid,
    thread: &Thread,
) -> (Vec<i64>, Vec<i64>) {
    let in_threads = |threads: &Value| -> Option<Value> {
        threads
            .as_array()
            .expect("a list")
            .iter()
            .find(|entry| entry["thread_id"] == json!(thread.id))
            .cloned()
    };
    let entry = world.unread_entry(board, actor).await.expect("the space");
    let listed = in_threads(&entry["threads"]);
    for order in ["activity", "new"] {
        let threads = world
            .ok(
                actor,
                "cord_forum_thread_list",
                board.params(json!({ "order": order })),
            )
            .await;
        assert_eq!(in_threads(&threads["unread"]), listed, "the {order} list");
    }
    let Some(listed) = listed else {
        return (Vec::new(), Vec::new());
    };
    let (seqs, mentions) = (seqs_of(&listed["seqs"]), seqs_of(&listed["mentions"]));
    assert!(
        mentions.iter().all(|seq| seqs.contains(seq)),
        "{mentions:?} within {seqs:?}"
    );
    assert!(mentions.is_sorted(), "{mentions:?}");
    (seqs, mentions)
}

/// The unread posts that mention the reader are named among the unread, a
/// subset of them: gone once read, never a deleted one's or the reader's
/// own, and an edit's new mention counts only while its post is unread.
async fn scenario_unread_mentions_follow_the_unread(world: &World) {
    let board = world.board("pinged").await;
    let (reader, owner) = (board.member, board.owner);
    let thread = world.thread(&board, owner).await;
    let other = seed_actor(&world.pool, "pinged_other").await;
    add_member(&world.pool, board.cord, other, CordRole::Member).await;
    // a post naming someone else is unread, and no mention of the reader
    let (elsewhere, _) = reply_saying(world, &board, &thread, owner, "@pinged_other look").await;
    let (named, _) = reply_saying(world, &board, &thread, owner, "@pinged_member look").await;
    let (plain, plain_id) = reply_saying(world, &board, &thread, owner, "nothing here").await;
    let (again, again_id) =
        reply_saying(world, &board, &thread, owner, "@PINGED_MEMBER again").await;
    // the reader's own post names the owner, and is never their unread
    reply_saying(world, &board, &thread, reader, "@pinged_owner yes").await;
    let all = vec![thread.seq, elsewhere, named, plain, again];
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (all, vec![named, again])
    );
    // to the owner, only the reader's reply is unread, and it names them
    let (owners, mentioning) = unread_mentions(world, &board, owner, &thread).await;
    assert_eq!((owners.len(), &mentioning), (1, &owners));

    // read, it's no longer named
    world.read_set(&board, reader, &thread, &[named]).await;
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (vec![thread.seq, elsewhere, plain, again], vec![again])
    );
    // deleted, it's neither unread nor a mention
    world
        .ok(
            owner,
            "cord_forum_post_delete",
            board.params(json!({ "post_id": again_id })),
        )
        .await;
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (vec![thread.seq, elsewhere, plain], vec![])
    );
    // an edit's new mention counts on an unread post, not on a read one
    let edit =
        |post: Uuid| board.params(json!({ "post_id": post, "body": "now @pinged_member too" }));
    world
        .ok(owner, "cord_forum_post_update", edit(plain_id))
        .await;
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (vec![thread.seq, elsewhere, plain], vec![plain])
    );
    world
        .read_set(&board, reader, &thread, &[thread.seq, elsewhere])
        .await;
    world
        .ok(owner, "cord_forum_post_update", edit(thread.opening))
        .await;
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (vec![plain], vec![plain])
    );
    world.read_set(&board, reader, &thread, &[plain]).await;
    assert_eq!(
        unread_mentions(world, &board, reader, &thread).await,
        (vec![], vec![])
    );
}

/// A mention past the thread's cap of unread numbers isn't named until more
/// is read; one at the cap's last place is.
async fn scenario_unread_mentions_stop_at_the_cap(world: &World) {
    let seqs_max = i64::try_from(CORD_FORUM_UNREAD_SEQS_MAX).expect("a cap");
    let board = world.board("pinged_long").await;
    let reader = board.member;
    let long = fill(&world.pool, &board, board.owner, 1, seqs_max + 1).await;
    let long = &long[0];
    // the posts at the cap's last place and just past it mention the reader
    world
        .pool
        .get()
        .await
        .expect("pool.get")
        .execute(
            "INSERT INTO cord_forum_mention (post_id, actor_id)
             SELECT p.id, $2 FROM cord_forum_post p
             WHERE p.thread_id = $1 AND p.seq >= $3",
            &[&long.id, &reader, &seqs_max],
        )
        .await
        .expect("mention the reader");
    let (seqs, mentions) = unread_mentions(world, &board, reader, long).await;
    assert_eq!(seqs.len(), CORD_FORUM_UNREAD_SEQS_MAX);
    assert_eq!(mentions, [seqs_max]);
    world.read_set(&board, reader, long, &[1]).await;
    let (_, mentions) = unread_mentions(world, &board, reader, long).await;
    assert_eq!(mentions, [seqs_max, seqs_max + 1]);
}

/// Outside the cord is the cord's mask; a space that isn't a live forum space
/// of the cord the caller sees is no space; a thread the space doesn't hold is
/// no thread; and the queries refuse someone removed past any snapshot of
/// their grant.
async fn scenario_the_masks(world: &World) {
    let board = world.board("masks").await;
    let far = world.board("masks_far").await;
    let pool = &world.pool;
    // a member of both cords
    add_member(pool, far.cord, board.member, CordRole::Member).await;
    let in_space = |space: Uuid| Board { space, ..board };
    let sibling = in_space(
        world
            .space(board.owner, board.cord, "forum", json!({}))
            .await,
    );
    let chat = world
        .space(board.owner, board.cord, "chat", json!({}))
        .await;
    let line = world
        .space(board.owner, board.cord, "line", json!({}))
        .await;
    let closed = world
        .space(
            board.owner,
            board.cord,
            "forum",
            json!({ "restricted": true }),
        )
        .await;
    let deleted = world
        .space(board.owner, board.cord, "forum", json!({}))
        .await;
    let ours = world.thread(&board, board.owner).await;
    let siblings = world.thread(&sibling, board.owner).await;
    let theirs = world.thread(&far, far.owner).await;
    world
        .ok(
            board.owner,
            "cord_space_delete",
            in_space(deleted).params(json!({})),
        )
        .await;
    let every = |space: Uuid, thread: Uuid| {
        let board = in_space(space);
        [
            (
                "cord_forum_read_set",
                board.params(json!({ "thread_id": thread, "seqs": [1] })),
            ),
            (
                "cord_forum_thread_read_through",
                board.params(json!({ "thread_id": thread, "seq": 1 })),
            ),
            ("cord_forum_read_through", board.params(json!({ "seq": 1 }))),
        ]
    };
    for space in [board.space, far.space, chat, Uuid::nil()] {
        for (method, params) in every(space, ours.id)
            .into_iter()
            .chain([("cord_forum_unread_list", json!({ "cord_id": board.cord }))])
        {
            assert_rpc_err(
                &world.call(far.owner, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_NOT_FOUND,
            );
        }
    }
    for space in [far.space, chat, line, closed, deleted, Uuid::nil()] {
        for (method, params) in every(space, ours.id) {
            assert_rpc_err(
                &world.call(board.member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_SPACE_NOT_FOUND,
            );
        }
    }
    for thread in [siblings.id, theirs.id, ours.opening, Uuid::nil()] {
        for (method, params) in every(board.space, thread).into_iter().take(2) {
            assert_rpc_err(
                &world.call(board.member, method, params).await,
                StatusCode::NOT_FOUND,
                ERROR_CORD_FORUM_THREAD_NOT_FOUND,
            );
        }
    }
    for thread in [&ours, &siblings, &theirs] {
        assert_eq!(kept(pool, board.member, thread).await, (None, vec![]));
    }
    // the list holds the cord's live forums they see, oldest first
    let listed = world
        .ok(
            board.member,
            "cord_forum_unread_list",
            json!({ "cord_id": board.cord }),
        )
        .await;
    let spaces: Vec<&Value> = listed["spaces"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|space| &space["space_id"])
        .collect();
    assert_eq!(spaces, [&json!(board.space), &json!(sibling.space)]);

    world
        .ok(
            board.owner,
            "cord_member_remove",
            json!({ "cord_id": board.cord, "actor_id": board.member }),
        )
        .await;
    let refused = in_tx!(pool, |tx| query_cord_forum_read_set(
        &tx,
        &board.reader,
        ours.id,
        &[1]
    ));
    assert!(matches!(refused, Err(CordForumError::CordNotFound)));
    let refused = in_tx!(pool, |tx| query_cord_forum_thread_read_through(
        &tx,
        &board.reader,
        ours.id,
        1
    ));
    assert!(matches!(refused, Err(CordForumError::CordNotFound)));
    let refused = in_tx!(pool, |tx| query_cord_forum_read_through(
        &tx,
        &board.reader,
        1
    ));
    assert!(matches!(refused, Err(CordForumError::CordNotFound)));
    let refused = in_tx!(pool, |tx| query_cord_forum_unread_list(
        &tx,
        board.cord,
        board.member
    ));
    assert!(matches!(refused, Err(CordForumError::CordNotFound)));
}

/// A space's delete keeps what was read in it, beside its posts, and a purge
/// takes its reader's, theirs alone.
async fn scenario_what_outlives_a_delete_and_a_purge(world: &World) {
    let (board, thread, _) = holed(world, "outlives").await;
    let pool = &world.pool;
    let other = seed_actor(pool, "outlives_other").await;
    add_member(pool, board.cord, other, CordRole::Member).await;
    for actor in [board.member, other] {
        world.read_set(&board, actor, &thread, &[1, 10]).await;
    }
    world
        .ok(board.owner, "cord_space_delete", board.params(json!({})))
        .await;
    assert_eq!(kept(pool, board.member, &thread).await, (Some(6), vec![10]));
    Remover::seed(pool)
        .await
        .purge(pool, board.reader.account_id)
        .await
        .expect("the purge commits");
    assert_eq!(kept(pool, board.member, &thread).await, (None, vec![]));
    assert_eq!(kept(pool, other, &thread).await, (Some(6), vec![10]));
}

/// The races a reader's writes meet, on real row locks, which only PostgreSQL
/// shows waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn reads_race_each_other_replies_and_a_purge() {
    let db = postgres_full_chain_db().await;
    let world = World::new(db.pool().clone());
    scenario_two_reads_of_one_thread(&world).await;
    scenario_a_read_waits_out_a_purge(&world).await;
    scenario_a_purge_waits_out_a_read(&world).await;
    scenario_a_reply_meanwhile_stays_unread(&world).await;
    scenario_an_uncommitted_reply_stays_unread(&world).await;
    scenario_marking_a_forum_waits_out_a_read(&world).await;
    scenario_a_read_waits_out_marking_a_forum(&world).await;
}

/// Two tabs read what the other left: the second waits at the marker, then
/// compacts over both, leaving one marker and no row. The marker
/// stood before either, so nothing but its lock orders them.
async fn scenario_two_reads_of_one_thread(world: &World) {
    let (board, thread, _) = holed(world, "two_tabs").await;
    let pool = &world.pool;
    let (reader, id) = (board.reader, thread.id);
    world.read_set(&board, board.member, &thread, &[1]).await;
    held_tx!(pool, first);
    query_cord_forum_read_set(&first, &reader, id, &[7])
        .await
        .expect("the first read");
    let second = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_forum_read_set(
                &tx,
                &reader,
                id,
                &[10, 1]
            ))
        }
    });
    commit_once_waited_on(pool, first, second, "the second read waits at the marker")
        .await
        .expect("the second read");
    assert_eq!(kept(pool, board.member, &thread).await, (Some(10), vec![]));
}

/// The purge holds the reader's account first: the read waits there, then
/// finds no member and keeps nothing.
async fn scenario_a_read_waits_out_a_purge(world: &World) {
    let (board, thread, _) = holed(world, "read_purge_first").await;
    let pool = &world.pool;
    let (reader, id) = (board.reader, thread.id);
    let read = purge_first(
        pool,
        reader.account_id,
        "the read waits on its reader's account",
        {
            let pool = pool.clone();
            async move { in_tx!(pool, |tx| query_cord_forum_read_set(&tx, &reader, id, &[7])) }
        },
    )
    .await;
    assert!(
        matches!(read, Err(CordForumError::CordNotFound)),
        "{read:?}"
    );
    assert_eq!(kept(pool, board.member, &thread).await, (None, vec![]));
}

/// The read holds its reader's account first: the purge waits, then takes
/// the marker and the row with the reader.
async fn scenario_a_purge_waits_out_a_read(world: &World) {
    let (board, thread, _) = holed(world, "read_first").await;
    let pool = &world.pool;
    held_tx!(pool, read);
    query_cord_forum_read_set(&read, &board.reader, thread.id, &[7])
        .await
        .expect("the read");
    purge_second(
        pool,
        read,
        board.reader.account_id,
        "the purge waits on the read",
    )
    .await;
    assert_eq!(kept(pool, board.member, &thread).await, (None, vec![]));
}

/// A reply that commits while a read, or a mark of everything its client
/// knew of, waits behind another tab's stays unread, though it's there by the
/// time they look.
async fn scenario_a_reply_meanwhile_stays_unread(world: &World) {
    for whole in [false, true] {
        let prefix = if whole { "mid_mark" } else { "mid_read" };
        let (board, thread, _) = holed(world, prefix).await;
        let pool = &world.pool;
        let (reader, id) = (board.reader, thread.id);
        held_tx!(pool, first, first_pid);
        query_cord_forum_read_set(&first, &reader, id, &[1])
            .await
            .expect("the first read");
        let second = tokio::spawn({
            let pool = pool.clone();
            async move {
                if whole {
                    in_tx!(pool, |tx| query_cord_forum_thread_read_through(
                        &tx, &reader, id, 10
                    ))
                    .map(|_| ())
                } else {
                    in_tx!(pool, |tx| query_cord_forum_read_set(
                        &tx,
                        &reader,
                        id,
                        &[7, 10]
                    ))
                }
            }
        });
        fuz_testing::until_blocked_by(pool, first_pid, "the second read waits").await;
        let reply = world.reply(&board, &thread, board.owner).await;
        first.commit().await.expect("the first read commits");
        second.await.expect("the task").expect("the second read");
        assert_eq!(world.unread(&board, board.member, &thread).await, [reply]);
        assert_eq!(
            kept(pool, board.member, &thread).await,
            (Some(reply - 1), vec![])
        );
    }
}

/// A reply still uncommitted when its thread and its forum are marked read,
/// past anything written, waits on neither and neither waits on it, and once
/// it commits it's unread.
async fn scenario_an_uncommitted_reply_stays_unread(world: &World) {
    let (board, thread, _) = holed(world, "uncommitted").await;
    let pool = &world.pool;
    held_tx!(pool, writing);
    let replied = query_cord_forum_reply_create(
        &writing,
        &CordForumReplyDraft {
            writer: CordSpaceWriter {
                actor_id: board.owner,
                account_id: account_of(pool, board.owner).await,
                ..board.reader
            },
            parent_id: thread.opening,
            body: "on its way",
            nonce: "on-its-way",
        },
    )
    .await
    .expect("the reply")
    .written()
    .expect("an owner's reply is written");
    assert_eq!(
        world
            .thread_read_through(&board, board.member, &thread, FAR)
            .await,
        10
    );
    assert_eq!(world.read_through(&board, board.member, FAR).await, 10);
    writing.commit().await.expect("the reply commits");
    assert_eq!(
        world.unread(&board, board.member, &thread).await,
        [replied.post.seq]
    );
}

/// A read of a thread comes first: marking its forum read waits at the
/// thread's marker, then keeps what that read past the mark, and the marker
/// under it.
async fn scenario_marking_a_forum_waits_out_a_read(world: &World) {
    let (board, thread, other) = holed(world, "mark_after").await;
    let pool = &world.pool;
    let reader = board.reader;
    // markers committed before, so the mark finds them
    world.read_set(&board, board.member, &thread, &[1]).await;
    world.read_set(&board, board.member, &other, &[2]).await;
    held_tx!(pool, read);
    query_cord_forum_read_set(&read, &reader, thread.id, &[10])
        .await
        .expect("the read");
    let marking = tokio::spawn({
        let pool = pool.clone();
        async move { in_tx!(pool, |tx| query_cord_forum_read_through(&tx, &reader, 8)) }
    });
    let marked = commit_once_waited_on(pool, read, marking, "the mark waits at the marker")
        .await
        .expect("the mark");
    assert_eq!(marked, 8);
    assert_eq!(kept(pool, board.member, &thread).await, (Some(6), vec![10]));
    assert_eq!(kept(pool, board.member, &other).await, (None, vec![]));
    assert_eq!(
        world.unread(&board, board.member, &thread).await,
        Vec::<i64>::new()
    );
}

/// Marking the forum comes first, dropping the thread's marker: a read of the
/// thread waits there, then starts its own over the moved baseline.
async fn scenario_a_read_waits_out_marking_a_forum(world: &World) {
    let (board, thread, _) = holed(world, "mark_before").await;
    let pool = &world.pool;
    let (reader, id) = (board.reader, thread.id);
    world.read_set(&board, board.member, &thread, &[1]).await;
    held_tx!(pool, mark);
    query_cord_forum_read_through(&mark, &reader, 8)
        .await
        .expect("the mark");
    let reading = tokio::spawn({
        let pool = pool.clone();
        async move {
            in_tx!(pool, |tx| query_cord_forum_read_set(
                &tx,
                &reader,
                id,
                &[7, 10]
            ))
        }
    });
    commit_once_waited_on(pool, mark, reading, "the read waits at the marker")
        .await
        .expect("the read");
    assert_eq!(kept(pool, board.member, &thread).await, (Some(10), vec![]));
}
