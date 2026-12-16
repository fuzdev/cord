//! Queries for what each reader has left to read in a forum, over
//! `cord_forum_thread_read` and `cord_forum_post_read`
//! ([`crate::migrations::CORD_FORUM_SCHEMA`]).
//!
//! **What's read.** A thread is a tree, so its posts are seen out of `seq`
//! order, and one place in it can't say which were. Three layers do, each
//! private to its actor, as chat's marker is:
//!
//! - the space's **baseline**, their `cord_read_marker` row
//!   ([`crate::cord_read_marker_queries`]): every post of the space up to it
//!   is read. Joining the cord and coming to see the space move it up to the
//!   newest number ([`crate::cord_space_counter_queries`] §Reading through),
//!   and so does marking a forum read ([`query_cord_forum_read_through`]);
//! - a **marker** per thread, its `cord_forum_thread_read` row: every post of
//!   the thread up to it is read;
//! - a **row** per post seen past the marker, in `cord_forum_post_read`.
//!
//! **Unread** has one definition, `cord_forum_unread_sql`, which every read
//! here and the compaction take: a post past the baseline and past its
//! thread's marker, not deleted, not the reader's own, and with no row. "Own"
//! is the reader actor's, as chat's is; a purged author's post is someone
//! else's. A new thread is unread until its opening post is read, like any
//! reply.
//!
//! **Mentions.** What's unread in a thread names, beside its posts' numbers,
//! those whose posts mention the reader (`cord_forum_mention`,
//! [`crate::cord_forum_queries`] §Mentions): a subset of them, read in the
//! same statement, so a mention counts only while its post is unread by the
//! one definition. A deleted post is never unread, and keeps no rows. A post
//! by another actor of the reader's account is unread to them, "own" being
//! the actor's, but mentions none of them, since no post mentions its
//! author's account. A mention an edit adds to a post the reader has read doesn't
//! count, as the post is read. The numbers stop at
//! [`CORD_FORUM_UNREAD_SEQS_MAX`] and the threads at
//! [`CORD_FORUM_UNREAD_THREADS_MAX`], and a mention past either isn't named
//! until the reader reads what comes before it: accepted, since a reader
//! that far behind is shown there's more.
//!
//! **Compaction.** A read set leaves its marker as high as it goes: just
//! below the thread's first unread post, or at its newest when none is
//! unread, with the rows it covers dropped. So the rows kept grow with what's
//! read past a hole, not with everything read. The first unread post is past
//! the baseline as well as the marker, or a baseline that moved would leave
//! the marker stuck below posts nothing counts. Marking a forum read drops the
//! markers and rows its baseline then covers. A join or a gained space moves
//! the baseline alone, so what it covers stays, counted by nothing, until the
//! thread is next marked or the forum marked read: no more than was there when
//! the baseline moved.
//!
//! **Nothing unwritten is marked read.** A read set keeps only numbers the
//! thread's posts have, and marking read is bounded by the newest post
//! written, as the statement reads it, and by the number the caller names, so
//! a post they hadn't heard of stays unread. The marker never passes one that
//! commits later: numbers follow commit order
//! ([`crate::cord_space_counter_queries`]), so it's numbered past every post
//! the statement saw. The first unread post and the newest are read in one
//! statement, or a reply committing between two would be covered unseen.
//!
//! **Who reads what.** Every function passes the gate
//! ([`crate::cord_space_gate`]), and a thread the space doesn't hold is
//! [`CordForumError::ThreadNotFound`]. A number the thread holds no post
//! under is ignored, whether it's another thread's, another space's, or no
//! post's, so it tells nothing. A thread with no post left undeleted has
//! nothing unread, and marking it still stands, changing nothing anyone sees,
//! so a mark sent as the last post was deleted isn't refused.
//!
//! **Locks.** A write here takes the first of the steps in
//! [`crate::cord_space_write`], the reader's account `FOR KEY SHARE` and the
//! gate, and then only its reader's own rows:
//!
//! - a thread's marker comes first and is written back by an upsert, so two
//!   tabs of one reader run one at a time from there: each compacts over what
//!   the other read, and neither meets the other's rows in another order. The
//!   rows past it are touched only under it;
//! - marking a forum read moves the baseline, then locks the markers it
//!   covers `FOR UPDATE` in thread order, and only then, in later statements,
//!   looks at their rows, so a read set it waited for keeps what it read past
//!   the baseline. A read set reads the baseline without locking it.
//!
//! It takes no counter: the numbers it's bounded by only grow, and being behind
//! them leaves a post unread. Nor does it check its reader against the space's
//! audience again: it answers nothing about the space and pushes nothing, and
//! what lands as the space closes to them, or is deleted, is read by no one
//! until they can see it again, when the baseline moves past it. The inserts'
//! foreign keys key-share the reader's actor, whose account is held, and the
//! thread's row, which a write to the thread updates with no key of it touched,
//! so neither waits on the other. A purge of the reader is waited out at the
//! account, or waits there and then cascades to these rows.
//!
//! The reads take no lock. What the unread list and the thread list answer is
//! read after their threads, so it may be newer than the `last_seq` or the
//! page beside it; the post list's is read in its page's own statement.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use std::collections::HashMap;

use deadpool_postgres::GenericClient;
use uuid::Uuid;

use crate::cord_forum_queries::CordForumError;
use crate::cord_read_marker_queries::query_cord_read_marker_advance;
use crate::cord_space_counter_queries::{CordCountedKind, query_cord_space_counter_last_seq};
use crate::cord_space_gate::query_cord_spaces_for_member;
use crate::cord_space_queries::CordSpaceKind;
use crate::cord_space_write::{CordSpaceWriter, query_cord_space_write_gate};

/// The most posts one `cord_forum_read_set` names: a full page of
/// `cord_forum_post_list`. The TS twin is `CORD_FORUM_READ_SEQS_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_FORUM_READ_SEQS_MAX: usize = 200;

/// The most threads `cord_forum_unread_list` answers for one forum. The TS
/// twin is `CORD_FORUM_UNREAD_THREADS_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_UNREAD_THREADS_MAX: usize = 100;

/// The most unread posts `cord_forum_unread_list` and
/// `cord_forum_thread_list` name in one thread. The TS twin is
/// `CORD_FORUM_UNREAD_SEQS_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_UNREAD_SEQS_MAX: usize = 100;

/// `cord_forum_thread_read`'s columns.
pub const CORD_FORUM_THREAD_READ_COLUMNS: [&str; 3] = ["actor_id", "thread_id", "seq"];

/// `cord_forum_post_read`'s columns.
pub const CORD_FORUM_POST_READ_COLUMNS: [&str; 3] = ["actor_id", "thread_id", "seq"];

/// The baseline of the reader `actor` in the space `space`, `0` with none.
/// Each names a value the query has, a parameter or a column.
fn baseline_sql(actor: &str, space: &str) -> String {
    format!(
        "COALESCE((SELECT b.seq FROM cord_read_marker b
                   WHERE b.actor_id = {actor} AND b.space_id = {space}), 0)"
    )
}

/// The marker of the reader `actor` in the thread `thread`, `0` with none.
fn marker_sql(actor: &str, thread: &str) -> String {
    format!(
        "COALESCE((SELECT r.seq FROM cord_forum_thread_read r
                   WHERE r.actor_id = {actor} AND r.thread_id = {thread}), 0)"
    )
}

/// Whether the post aliased `p`, of the thread `thread` of the space `space`,
/// is unread to the reader `actor`: the one definition (module doc §Unread).
///
/// `space` and `thread` name a parameter or an outer row's column, never
/// `p`'s own: the reader's places are then read once for the thread, and
/// bound the scan of its posts. A post's row is looked up by its whole key, not
/// with a `NOT EXISTS`, which PostgreSQL turns into a join: where most threads
/// are short it reads every row of the thread for each of a long one's posts.
pub(crate) fn cord_forum_unread_sql(actor: &str, space: &str, thread: &str) -> String {
    format!(
        "p.seq > GREATEST({baseline}, {marker})
         AND p.deleted_at IS NULL
         AND p.author_id IS DISTINCT FROM {actor}
         AND (
             SELECT s.seq FROM cord_forum_post_read s
             WHERE s.actor_id = {actor} AND s.thread_id = {thread} AND s.seq = p.seq
         ) IS NULL",
        baseline = baseline_sql(actor, space),
        marker = marker_sql(actor, thread),
    )
}

/// What a reader has left to read in one thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadUnread {
    pub thread_id: Uuid,
    /// The unread posts' numbers, the lowest first, at least one and at most
    /// [`CORD_FORUM_UNREAD_SEQS_MAX`].
    pub seqs: Vec<i64>,
    /// Whether more of the thread is unread past the last one.
    pub has_more: bool,
    /// Those of `seqs` whose posts mention the reader, the lowest first
    /// (module doc §Mentions).
    pub mentions: Vec<i64>,
}

/// What a reader has left to read in one forum space.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumUnread {
    pub space_id: Uuid,
    /// The newest number the space has given out, `0` before the first.
    pub last_seq: i64,
    /// The threads with something unread, the most recently active first, at
    /// most [`CORD_FORUM_UNREAD_THREADS_MAX`].
    pub threads: Vec<CordForumThreadUnread>,
    /// Whether more threads have something unread.
    pub has_more: bool,
}

/// Pass `reader`'s write gate, then lock their marker in the thread
/// `thread_id`, creating it at `0` when absent (module doc §Locks).
async fn lock_cord_forum_thread_marker<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    thread_id: Uuid,
) -> Result<(), CordForumError> {
    let _gated = query_cord_space_write_gate(client, reader, CordCountedKind::Forum).await?;
    client
        .query_opt(
            "INSERT INTO cord_forum_thread_read (actor_id, thread_id, seq)
             SELECT $1, t.id, 0 FROM cord_forum_thread t WHERE t.id = $2 AND t.space_id = $3
             ON CONFLICT (actor_id, thread_id)
             DO UPDATE SET seq = cord_forum_thread_read.seq
             RETURNING seq",
            &[&reader.actor_id, &thread_id, &reader.space_id],
        )
        .await?
        .ok_or(CordForumError::ThreadNotFound)?;
    Ok(())
}

/// Move `reader`'s marker in the thread `thread_id`, whose row the caller
/// holds, up to just below its first unread post, or to its newest when none
/// is, drop the rows it covers, and answer it (module doc §Compaction).
async fn compact_cord_forum_thread_marker<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    thread_id: Uuid,
) -> Result<i64, CordForumError> {
    let actor_id = reader.actor_id;
    // the newest post's number is the thread's `activity_seq`, of the same
    // snapshot as the first unread
    let sql = format!(
        "SELECT COALESCE((
             SELECT p.seq FROM cord_forum_post p
             WHERE p.thread_id = $2 AND {unread}
             ORDER BY p.seq
             LIMIT 1
         ) - 1, t.activity_seq)
         FROM cord_forum_thread t WHERE t.id = $2",
        unread = cord_forum_unread_sql("$1", "$3", "$2"),
    );
    let read_through: i64 = client
        .query_one(&sql, &[&actor_id, &thread_id, &reader.space_id])
        .await?
        .get(0);
    // never back: the first unread is past the marker, and the marker never
    // passes the newest
    client
        .execute(
            "UPDATE cord_forum_thread_read SET seq = $3 WHERE actor_id = $1 AND thread_id = $2",
            &[&actor_id, &thread_id, &read_through],
        )
        .await?;
    client
        .execute(
            "DELETE FROM cord_forum_post_read
             WHERE actor_id = $1 AND thread_id = $2 AND seq <= $3",
            &[&actor_id, &thread_id, &read_through],
        )
        .await?;
    Ok(read_through)
}

/// Mark the posts numbered `seqs` in the thread `thread_id` read by
/// `reader`'s actor.
///
/// Only the thread's posts still unread to them are written; any other number
/// is ignored, as is one named twice. The locks are the module doc's
/// (§Locks).
///
/// # Errors
///
/// [`CordForumError::ThreadNotFound`] when the space holds no such thread,
/// the gate's refusals, or a driver failure.
pub async fn query_cord_forum_read_set<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    thread_id: Uuid,
    seqs: &[i64],
) -> Result<(), CordForumError> {
    lock_cord_forum_thread_marker(client, reader, thread_id).await?;
    let sql = format!(
        "INSERT INTO cord_forum_post_read (actor_id, thread_id, seq)
         SELECT $1, $2, p.seq FROM cord_forum_post p
         WHERE p.thread_id = $2 AND p.seq = ANY($4) AND {unread}",
        unread = cord_forum_unread_sql("$1", "$3", "$2"),
    );
    client
        .execute(
            &sql,
            &[&reader.actor_id, &thread_id, &reader.space_id, &seqs],
        )
        .await?;
    compact_cord_forum_thread_marker(client, reader, thread_id).await?;
    Ok(())
}

/// Mark the thread `thread_id` read by `reader`'s actor through `seq`, never
/// past its newest post, and answer their marker as it then stands.
///
/// The answer is short of `seq` when that was past the newest, and past it
/// when more was read already.
///
/// The locks are the module doc's (§Locks).
///
/// # Errors
///
/// [`CordForumError::ThreadNotFound`] when the space holds no such thread,
/// the gate's refusals, or a driver failure.
pub async fn query_cord_forum_thread_read_through<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    thread_id: Uuid,
    seq: i64,
) -> Result<i64, CordForumError> {
    lock_cord_forum_thread_marker(client, reader, thread_id).await?;
    client
        .execute(
            "UPDATE cord_forum_thread_read r
             SET seq = GREATEST(r.seq, LEAST($3, t.activity_seq))
             FROM cord_forum_thread t
             WHERE r.actor_id = $1 AND r.thread_id = $2 AND t.id = r.thread_id",
            &[&reader.actor_id, &thread_id, &seq],
        )
        .await?;
    compact_cord_forum_thread_marker(client, reader, thread_id).await
}

/// Mark the whole forum space `reader` names read by their actor through
/// `seq`, never past its newest number, and answer their baseline as stored.
///
/// The markers and rows the baseline then covers are dropped; a marker with
/// posts read past the baseline stays. The locks are the module doc's
/// (§Locks).
///
/// # Errors
///
/// The gate's refusals, or a driver failure.
pub async fn query_cord_forum_read_through<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    seq: i64,
) -> Result<i64, CordForumError> {
    let _gated = query_cord_space_write_gate(client, reader, CordCountedKind::Forum).await?;
    // a delete that committed since the gate's read took the counter away
    let last_seq =
        query_cord_space_counter_last_seq(client, CordCountedKind::Forum, reader.space_id)
            .await?
            .ok_or(CordForumError::SpaceNotFound)?;
    let baseline =
        query_cord_read_marker_advance(client, reader.actor_id, reader.space_id, seq.min(last_seq))
            .await?;
    let covered: Vec<Uuid> = client
        .query(
            "SELECT r.thread_id FROM cord_forum_thread_read r
             WHERE r.actor_id = $1 AND r.seq <= $3
               AND r.thread_id IN (SELECT t.id FROM cord_forum_thread t WHERE t.space_id = $2)
             ORDER BY r.thread_id
             FOR UPDATE",
            &[&reader.actor_id, &reader.space_id, &baseline],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    if covered.is_empty() {
        return Ok(baseline);
    }
    client
        .execute(
            "DELETE FROM cord_forum_post_read
             WHERE actor_id = $1 AND thread_id = ANY($2) AND seq <= $3",
            &[&reader.actor_id, &covered, &baseline],
        )
        .await?;
    client
        .execute(
            "DELETE FROM cord_forum_thread_read
             WHERE actor_id = $1 AND thread_id = ANY($2)
               AND NOT EXISTS (
                   SELECT 1 FROM cord_forum_post_read s
                   WHERE s.actor_id = $1 AND s.thread_id = cord_forum_thread_read.thread_id
               )",
            &[&reader.actor_id, &covered],
        )
        .await?;
    Ok(baseline)
}

/// What the actor `actor_id` has left to read in each of `thread_ids`, in
/// their order, leaving out a thread with nothing unread.
///
/// No gate: the caller has read the threads through it. A plain read with no
/// lock.
///
/// # Errors
///
/// A driver failure.
pub(crate) async fn query_cord_forum_threads_unread<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
    thread_ids: &[Uuid],
) -> Result<Vec<CordForumThreadUnread>, CordForumError> {
    if thread_ids.is_empty() {
        return Ok(Vec::new());
    }
    // one row past the cap tells whether there's more
    let limit = one_past(CORD_FORUM_UNREAD_SEQS_MAX);
    let sql = format!(
        "SELECT t.id, u.seq, u.mentioned FROM cord_forum_thread t
         JOIN LATERAL (
             SELECT p.seq, (
                 SELECT m.actor_id FROM cord_forum_mention m
                 WHERE m.post_id = p.id AND m.actor_id = $1
             ) IS NOT NULL AS mentioned
             FROM cord_forum_post p
             WHERE p.thread_id = t.id AND {unread}
             ORDER BY p.seq
             LIMIT $3
         ) u ON true
         WHERE t.id = ANY($2)
         ORDER BY t.id, u.seq",
        unread = cord_forum_unread_sql("$1", "t.space_id", "t.id"),
    );
    let mut by_thread: HashMap<Uuid, Vec<(i64, bool)>> = HashMap::new();
    for row in client
        .query(&sql, &[&actor_id, &thread_ids, &limit])
        .await?
    {
        by_thread
            .entry(row.get(0))
            .or_default()
            .push((row.get(1), row.get(2)));
    }
    Ok(thread_ids
        .iter()
        .filter_map(|thread_id| {
            let mut posts = by_thread.remove(thread_id)?;
            let has_more = posts.len() > CORD_FORUM_UNREAD_SEQS_MAX;
            // a mention past the cap is seen once more is read
            posts.truncate(CORD_FORUM_UNREAD_SEQS_MAX);
            Some(CordForumThreadUnread {
                thread_id: *thread_id,
                seqs: posts.iter().map(|(seq, _)| *seq).collect(),
                has_more,
                mentions: posts
                    .iter()
                    .filter(|(_, mentioned)| *mentioned)
                    .map(|(seq, _)| *seq)
                    .collect(),
            })
        })
        .collect())
}

/// What the actor `actor_id` has left to read in each live forum space of the
/// cord `cord_id` they may see, in the spaces' order (oldest first).
///
/// Through the gate ([`query_cord_spaces_for_member`]); no lock. A space
/// deleted between the gate's read and this one's is left out.
///
/// # Errors
///
/// [`CordForumError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
pub async fn query_cord_forum_unread_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Vec<CordForumUnread>, CordForumError> {
    let spaces =
        query_cord_spaces_for_member(client, cord_id, actor_id, CordSpaceKind::Forum).await?;
    if spaces.is_empty() {
        return Ok(Vec::new());
    }
    let space_ids: Vec<Uuid> = spaces.iter().map(|space| space.id).collect();
    // each space's threads come down `(space_id, activity_seq)` from the most
    // recent to the baseline, stopping a thread past the cap; a thread whose
    // marker is at its newest post is passed by without reading its posts.
    // Its first unread post, not an `EXISTS`, which PostgreSQL turns into a
    // join over every post in the space before the cap stops it
    let limit = one_past(CORD_FORUM_UNREAD_THREADS_MAX);
    let sql = format!(
        "SELECT c.space_id, c.last_seq, u.id FROM cord_forum_space c
         LEFT JOIN LATERAL (
             SELECT t.id, t.activity_seq FROM cord_forum_thread t
             WHERE t.space_id = c.space_id
               AND t.activity_seq > {baseline}
               AND t.activity_seq > {marker}
               AND (
                   SELECT p.seq FROM cord_forum_post p
                   WHERE p.thread_id = t.id AND {unread}
                   ORDER BY p.seq
                   LIMIT 1
               ) IS NOT NULL
             ORDER BY t.activity_seq DESC
             LIMIT $3
         ) u ON true
         WHERE c.space_id = ANY($2)
         ORDER BY c.space_id, u.activity_seq DESC",
        baseline = baseline_sql("$1", "c.space_id"),
        marker = marker_sql("$1", "t.id"),
        unread = cord_forum_unread_sql("$1", "c.space_id", "t.id"),
    );
    let mut by_space: HashMap<Uuid, (i64, Vec<Uuid>)> = HashMap::new();
    for row in client.query(&sql, &[&actor_id, &space_ids, &limit]).await? {
        let (_, threads) = by_space
            .entry(row.get(0))
            .or_insert_with(|| (row.get(1), Vec::new()));
        threads.extend(row.get::<_, Option<Uuid>>(2));
    }
    // the spaces' threads in one read; one read since is left out
    let thread_ids: Vec<Uuid> = by_space
        .values()
        .flat_map(|(_, threads)| threads.iter().take(CORD_FORUM_UNREAD_THREADS_MAX))
        .copied()
        .collect();
    let mut unread: HashMap<Uuid, CordForumThreadUnread> =
        query_cord_forum_threads_unread(client, actor_id, &thread_ids)
            .await?
            .into_iter()
            .map(|thread| (thread.thread_id, thread))
            .collect();
    Ok(space_ids
        .into_iter()
        .filter_map(|space_id| {
            let (last_seq, threads) = by_space.remove(&space_id)?;
            Some(CordForumUnread {
                space_id,
                last_seq,
                has_more: threads.len() > CORD_FORUM_UNREAD_THREADS_MAX,
                threads: threads
                    .iter()
                    .filter_map(|thread_id| unread.remove(thread_id))
                    .collect(),
            })
        })
        .collect())
}

/// One more than `cap`, as a `LIMIT`.
fn one_past(cap: usize) -> i64 {
    i64::try_from(cap.saturating_add(1)).unwrap_or(i64::MAX)
}
