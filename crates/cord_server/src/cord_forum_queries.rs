//! Queries for forum spaces, their threads, and their posts, over the
//! `cord_forum` namespace's tables ([`crate::migrations::CORD_FORUM_SCHEMA`]).
//!
//! A forum space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Forum`], with a counter row in `cord_forum_space`
//! ([`crate::cord_space_counter_queries`]), which a deleted one loses while
//! it keeps its threads and posts.
//!
//! **Threads and posts.** A thread is a `cord_forum_thread` row, its title
//! and its place in the lists; what was written is its posts, rows of
//! `cord_forum_post`: the thread's opening post, which a thread create writes
//! with it, and every reply, each naming the post it answers (`parent_id`),
//! so a thread is a tree with the opening post at its root. A reply names
//! only its parent; its thread is the parent's. Each post carries its
//! `depth`, its distance from the opening post, so a reader indents without
//! walking the tree. The thread holds no author: its opening post's is the
//! thread's, so a purge of the author nulls it there (the post and the tree
//! under it stay) and never writes the thread's row.
//!
//! **Numbering.** The space's counter numbers its threads and posts alike,
//! each a `seq` taken with an `UPDATE … RETURNING`, strictly increasing in
//! commit order with no gap a committed write leaves: a thread and its
//! opening post share one number, and each reply takes the next. So a
//! thread's posts read in `seq` order always have a parent before its
//! replies, and a reader builds the tree page by page. A thread's
//! `activity_seq` and `activity_at` are its newest post's number and time, its
//! own at first, and `reply_count` counts every reply written below its
//! opening post.
//!
//! **The lists.** Threads list in one of two orders: by activity, pinned
//! threads first, then the most recently replied to (one keyset over
//! `(pinned, activity_seq)`, both descending), or newest first by `seq`. A
//! thread's posts list oldest first by `seq`, after a cursor, read in one
//! statement with the thread, so its counts and activity are as of the same
//! moment as the page. Beside its page, each list answers what of it its
//! reader has left to read ([`crate::cord_forum_read_queries`]).
//!
//! **Who sees a forum space.** Every read and write goes through the gate
//! ([`crate::cord_space_gate`], with [`CordSpaceKind::Forum`]): anyone
//! outside the cord is [`CordForumError::CordNotFound`], before any space is
//! looked up (the IDOR mask); a member naming a space that isn't a live forum
//! space of the cord they may see is [`CordForumError::SpaceNotFound`]; and a
//! thread or post that space doesn't hold (missing, another space's, another
//! cord's) is [`CordForumError::ThreadNotFound`] or
//! [`CordForumError::PostNotFound`], after the space's mask. Any member who
//! sees the space starts threads and replies.
//!
//! **The nonce.** Each post carries its author's client's `nonce`
//! ([`crate::cord_nonce`]), unique per author and space across threads and
//! replies: a thread create naming a nonce its author already used in the
//! space for a thread answers that thread and its opening post, writing
//! nothing, and a reply naming one used for a reply answers that reply,
//! whatever else either names. A nonce used for the other shape is a client
//! fault, refused [`CordForumError::NonceTaken`]. A purge nulls the author,
//! after which no one can repeat their nonce; rows with a null author never
//! collide.
//!
//! **Locks.** Every write takes the steps of [`crate::cord_space_write`],
//! which holds what each buys: the author's account, the gate, then the
//! space's counter to number a row (with [`CordCountedKind::Forum`]) and the
//! author checked again against the space's audience. It then looks for the
//! nonce. A reply then reads its parent (unlocked: a post's row is never
//! deleted but with its space's cell, and the insert's foreign key key-shares
//! it; a purge of the parent's author nulls its `author_id`, a column of the
//! nonce's unique index, so that null is a key update, `FOR UPDATE` on the
//! parent's row, and whichever of the purge and the reply comes first the
//! other waits out, the reply holding nothing else a purge takes), then locks
//! its thread's row `FOR NO KEY UPDATE`, then takes its number, inserts, and
//! moves the thread's activity; a thread create takes its number and inserts
//! the thread, then its opening post.
//!
//! The rule for every write to a thread's tree: the thread's row after the
//! counter, and before any post's row. The thread's row lock orders two
//! replies to one thread from their activity update, and is where any other
//! write to a thread's tree (a lock, a pin, a delete) meets its replies; it's
//! taken only by a writer that holds the counter, so it adds no edge.
//!
//! The audience read under the counter is also who the write's push may
//! reach, answered only beside what was written
//! ([`CordForumThreadCreated::written`], [`CordForumReplyWritten`]). A
//! reply's thread is answered by the activity update itself, under the
//! thread's lock, its opening post's author read beside it with no lock.
//!
//! The lists read with no lock, under the gate.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::tokio_postgres::types::ToSql;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_forum_read_queries::{
    CordForumThreadUnread, cord_forum_unread_sql, query_cord_forum_threads_unread,
};
use crate::cord_queries::{CordNameError, validate_name_under_cord_rules};
use crate::cord_sets::CordPushAudience;
use crate::cord_space_counter_queries::CordCountedKind;
use crate::cord_space_gate::{CordSpaceGateError, query_cord_space_for_member};
use crate::cord_space_queries::CordSpaceKind;
use crate::cord_space_write::{
    CordSpaceNumbering, CordSpaceWriter, query_cord_space_next_seq, query_cord_space_write_gate,
    query_cord_space_write_lock_to_number,
};
use crate::cord_text::{CordTextBodyError, validate_cord_text_body};

/// The longest thread title, in characters, under the cord name rules. The
/// TS twin is `CORD_FORUM_THREAD_TITLE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_THREAD_TITLE_LENGTH_MAX: usize = 200;

/// The longest post body, in code points after trimming (`crate::cord_text`).
/// The TS twin is `CORD_FORUM_POST_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_POST_MAX: usize = 10000;

/// How many threads `cord_forum_thread_list` answers when the caller names
/// no `limit`. The TS twin is `CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT`.
pub const CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT: usize = 50;

/// The most threads one `cord_forum_thread_list` answers. The TS twin is
/// `CORD_FORUM_THREAD_LIST_LIMIT_MAX`.
pub const CORD_FORUM_THREAD_LIST_LIMIT_MAX: usize = 100;

/// How many posts `cord_forum_post_list` answers when the caller names no
/// `limit`. The TS twin is `CORD_FORUM_POST_LIST_LIMIT_DEFAULT`.
pub const CORD_FORUM_POST_LIST_LIMIT_DEFAULT: usize = 100;

/// The most posts one `cord_forum_post_list` answers. The TS twin is
/// `CORD_FORUM_POST_LIST_LIMIT_MAX`.
pub const CORD_FORUM_POST_LIST_LIMIT_MAX: usize = 200;

/// `cord_forum_space`'s columns.
pub const CORD_FORUM_SPACE_COLUMNS: [&str; 2] = ["space_id", "last_seq"];

/// `cord_forum_thread`'s columns, every read's projection (`thread_columns`),
/// decoded by name ([`col!`]).
pub const CORD_FORUM_THREAD_COLUMNS: [&str; 10] = [
    "id",
    "space_id",
    "seq",
    "title",
    "created_at",
    "activity_seq",
    "activity_at",
    "reply_count",
    "pinned",
    "locked",
];

/// `cord_forum_post`'s columns, every read's projection (`post_columns`),
/// decoded by name ([`col!`]).
pub const CORD_FORUM_POST_COLUMNS: [&str; 15] = [
    "id",
    "space_id",
    "thread_id",
    "parent_id",
    "depth",
    "seq",
    "author_id",
    "body",
    "nonce",
    "created_at",
    "edited_at",
    "deleted_at",
    "deleted_by",
    "revision",
    "deleted_by_author",
];

/// A thread, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadRow {
    pub id: Uuid,
    pub space_id: Uuid,
    /// Its number in the space, from `1`, which its opening post shares.
    pub seq: i64,
    pub title: String,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    /// Its newest post's number: its own until a reply.
    pub activity_seq: i64,
    /// Its newest post's time.
    pub activity_at: String,
    /// The replies below its opening post.
    pub reply_count: i32,
    pub pinned: bool,
    pub locked: bool,
    /// Its opening post's author; `None` once that actor is purged. Not a
    /// column: every thread read joins its opening post.
    pub author_id: Option<Uuid>,
}

/// A post, as read: a thread's opening post or a reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumPostRow {
    pub id: Uuid,
    pub space_id: Uuid,
    pub thread_id: Uuid,
    /// The post it replies to; `None` on the opening post.
    pub parent_id: Option<Uuid>,
    /// `0` on the opening post, its parent's plus one below.
    pub depth: i32,
    /// Its number in the space, from `1`.
    pub seq: i64,
    /// The actor who wrote it; `None` once that actor is purged.
    pub author_id: Option<Uuid>,
    pub body: String,
    /// The author's client's key for it, unique per author and space.
    pub nonce: String,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    /// Who deleted it; never on the wire.
    pub deleted_by: Option<Uuid>,
    /// How many times it has changed, `0` as written.
    pub revision: i32,
    /// Once deleted, whether its author deleted it; `None` while it stands.
    pub deleted_by_author: Option<bool>,
}

/// Why a post body was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CordForumBodyError {
    /// It's empty, or only white space and invisible characters.
    #[error("a post needs something to show")]
    Blank,
    /// It's over [`CORD_FORUM_POST_MAX`] code points once trimmed.
    #[error("a post must be at most {CORD_FORUM_POST_MAX} characters")]
    TooLong,
}

/// Validate and normalize a post body.
///
/// The rules every written text keeps ([`validate_cord_text_body`]), never
/// blank, at most [`CORD_FORUM_POST_MAX`] code points. The TS twin is
/// `CordForumPostBody` in `cord_action_specs.ts`.
///
/// # Errors
///
/// [`CordForumBodyError`] naming the first rule the body breaks.
pub fn validate_cord_forum_post_body(body: &str) -> Result<String, CordForumBodyError> {
    validate_cord_text_body(body, CORD_FORUM_POST_MAX, false).map_err(|e| match e {
        CordTextBodyError::Blank => CordForumBodyError::Blank,
        CordTextBodyError::TooLong => CordForumBodyError::TooLong,
    })
}

/// Validate and normalize a thread title.
///
/// The cord name rules (`crate::cord_queries::validate_name_under_cord_rules`),
/// at most [`CORD_FORUM_THREAD_TITLE_LENGTH_MAX`] characters. The TS twin is
/// `CordForumThreadTitle` in `cord_action_specs.ts`.
///
/// # Errors
///
/// [`CordNameError`] naming the first rule the title breaks.
pub fn validate_cord_forum_thread_title(title: &str) -> Result<String, CordNameError> {
    validate_name_under_cord_rules(title, CORD_FORUM_THREAD_TITLE_LENGTH_MAX)
}

/// Why a forum read or write was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordForumError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// No live forum space under the cord that the caller sees has that id.
    #[error("no such forum space in the cord")]
    SpaceNotFound,
    /// No thread of the forum space has that id.
    #[error("no such thread in the forum space")]
    ThreadNotFound,
    /// No post of the forum space has that id.
    #[error("no such post in the forum space")]
    PostNotFound,
    /// The nonce names a post of the other shape: a thread create's names a
    /// reply its author wrote, or a reply's names an opening post.
    #[error("the nonce names a post of the other shape")]
    NonceTaken,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

impl From<CordSpaceGateError> for CordForumError {
    fn from(e: CordSpaceGateError) -> Self {
        match e {
            CordSpaceGateError::CordNotFound => Self::CordNotFound,
            CordSpaceGateError::SpaceNotFound => Self::SpaceNotFound,
            CordSpaceGateError::Db(e) => Self::Db(e),
        }
    }
}

impl From<fuz_db::tokio_postgres::Error> for CordForumError {
    fn from(e: fuz_db::tokio_postgres::Error) -> Self {
        Self::Db(CellError::Db(e))
    }
}

/// The [`CORD_FORUM_THREAD_COLUMNS`] projection over the row aliased `alias`.
fn thread_columns(alias: &str) -> String {
    qualify_columns(
        &CORD_FORUM_THREAD_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_FORUM_THREAD_COLUMNS,
            &["created_at", "activity_at"],
            alias,
        ),
    )
}

/// The [`CORD_FORUM_POST_COLUMNS`] projection over the row aliased `alias`.
fn post_columns(alias: &str) -> String {
    qualify_columns(
        &CORD_FORUM_POST_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_FORUM_POST_COLUMNS,
            &["created_at", "edited_at", "deleted_at"],
            alias,
        ),
    )
}

/// The thread read every thread answer goes through: the thread aliased `t`
/// with its opening post's author after its columns
/// (`decode_authored_thread_row`).
fn thread_select() -> String {
    format!(
        "SELECT {}, p.author_id FROM cord_forum_thread t
         JOIN cord_forum_post p ON p.thread_id = t.id AND p.parent_id IS NULL",
        thread_columns("t"),
    )
}

/// Decode a [`thread_columns`] row whose next column is the opening post's
/// author, as [`thread_select`]'s is. A read without that column panics,
/// never answering a thread as a purged author's.
fn decode_authored_thread_row(row: &Row) -> CordForumThreadRow {
    decode_thread_row(row, row.get(CORD_FORUM_THREAD_COLUMNS.len()))
}

/// Decode a [`thread_columns`] row of a thread whose opening post is
/// `author_id`'s, `None` once that actor is purged: named by the caller,
/// since the row doesn't hold it.
fn decode_thread_row(row: &Row, author_id: Option<Uuid>) -> CordForumThreadRow {
    CordForumThreadRow {
        id: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "id")),
        space_id: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "space_id")),
        seq: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "seq")),
        title: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "title")),
        created_at: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "created_at")),
        activity_seq: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "activity_seq")),
        activity_at: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "activity_at")),
        reply_count: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "reply_count")),
        pinned: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "pinned")),
        locked: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "locked")),
        author_id,
    }
}

/// Decode a [`post_columns`] row.
fn decode_post_row(row: &Row) -> CordForumPostRow {
    decode_post_row_at(row, 0)
}

/// Decode the [`post_columns`] that start at column `base` of `row`.
fn decode_post_row_at(row: &Row, base: usize) -> CordForumPostRow {
    CordForumPostRow {
        id: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "id")),
        space_id: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "space_id")),
        thread_id: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "thread_id")),
        parent_id: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "parent_id")),
        depth: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "depth")),
        seq: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "seq")),
        author_id: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "author_id")),
        body: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "body")),
        nonce: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "nonce")),
        created_at: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "created_at")),
        edited_at: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "edited_at")),
        deleted_at: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "deleted_at")),
        deleted_by: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "deleted_by")),
        revision: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "revision")),
        deleted_by_author: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "deleted_by_author")),
    }
}

/// What a thread create writes: its author and place, its title, and its
/// opening post's body and nonce.
#[derive(Debug, Clone, Copy)]
pub struct CordForumThreadDraft<'a> {
    pub writer: CordSpaceWriter,
    /// Validated ([`validate_cord_forum_thread_title`]).
    pub title: &'a str,
    /// Validated ([`validate_cord_forum_post_body`]).
    pub body: &'a str,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    pub nonce: &'a str,
}

/// What a reply writes: its author and place, the post it answers, its body,
/// and its nonce.
#[derive(Debug, Clone, Copy)]
pub struct CordForumReplyDraft<'a> {
    pub writer: CordSpaceWriter,
    /// The post it replies to, in the same space.
    pub parent_id: Uuid,
    /// Validated ([`validate_cord_forum_post_body`]).
    pub body: &'a str,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    pub nonce: &'a str,
}

/// A thread create's outcome: the thread and its opening post, which this
/// create wrote, or found already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadCreated {
    pub thread: CordForumThreadRow,
    pub post: CordForumPostRow,
    /// Who the new thread's push may reach, read under the counter's lock;
    /// `None` for a repeat, which wrote nothing and pushes nothing.
    pub written: Option<CordPushAudience>,
}

/// A reply's outcome: the post this call wrote, with what its push needs, or
/// the one already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumReplyCreated {
    pub post: CordForumPostRow,
    /// What this call wrote besides the post; `None` for a repeat, which
    /// writes and pushes nothing.
    pub written: Option<CordForumReplyWritten>,
}

/// What a new reply changed, and who may hear of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumReplyWritten {
    /// The reply's thread as the reply left it: its activity the reply's, the
    /// reply counted.
    pub thread: CordForumThreadRow,
    /// Who the reply's push may reach, read under the counter's lock.
    pub audience: CordPushAudience,
}

/// The steps every write to a forum space takes before its own (module doc
/// §Locks), its counter held to number what it writes, and the post the author
/// already wrote in the space under `nonce`, if any.
async fn lock_cord_forum_write<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    nonce: &str,
) -> Result<(CordSpaceNumbering, Option<CordForumPostRow>), CordForumError> {
    let gated = query_cord_space_write_gate(client, writer, CordCountedKind::Forum).await?;
    let numbering = query_cord_space_write_lock_to_number(client, gated).await?;
    // under the counter's lock, a write with this nonce before this one has
    // committed, so its post is seen here
    let sql = format!(
        "SELECT {} FROM cord_forum_post p
         WHERE p.space_id = $1 AND p.author_id = $2 AND p.nonce = $3",
        post_columns("p"),
    );
    let repeated = client
        .query_opt(&sql, &[&writer.space_id, &writer.actor_id, &nonce])
        .await?
        .as_ref()
        .map(decode_post_row);
    Ok((numbering, repeated))
}

/// The thread `thread_id` of the forum space `space_id`, with its opening
/// post's author, unlocked.
async fn query_cord_forum_thread_get<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    thread_id: Uuid,
) -> Result<Option<CordForumThreadRow>, CordForumError> {
    let sql = format!("{} WHERE t.id = $1 AND t.space_id = $2", thread_select());
    Ok(client
        .query_opt(&sql, &[&thread_id, &space_id])
        .await?
        .as_ref()
        .map(decode_authored_thread_row))
}

/// Start a thread in its forum space, writing the thread and its opening
/// post, or answer the thread its author already started there under its
/// nonce, writing nothing (module doc §The nonce).
///
/// The locks are the module doc's (§Locks).
///
/// # Errors
///
/// [`CordForumError::NonceTaken`] when the nonce names a reply, the gate's
/// refusals, or a driver failure.
pub async fn query_cord_forum_thread_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumThreadDraft<'_>,
) -> Result<CordForumThreadCreated, CordForumError> {
    let CordForumThreadDraft {
        writer,
        title,
        body,
        nonce,
    } = *draft;
    let (numbering, repeated) = lock_cord_forum_write(client, &writer, nonce).await?;
    if let Some(post) = repeated {
        if post.parent_id.is_some() {
            return Err(CordForumError::NonceTaken);
        }
        let thread = query_cord_forum_thread_get(client, writer.space_id, post.thread_id)
            .await?
            .ok_or(CordForumError::ThreadNotFound)?;
        return Ok(CordForumThreadCreated {
            thread,
            post,
            written: None,
        });
    }
    let seq = query_cord_space_next_seq(client, &numbering).await?;
    let sql = format!(
        "INSERT INTO cord_forum_thread (space_id, seq, title, activity_seq)
         VALUES ($1, $2, $3, $2)
         RETURNING {}",
        thread_columns("cord_forum_thread"),
    );
    let row = client
        .query_one(&sql, &[&writer.space_id, &seq, &title])
        .await?;
    // its opening post, written below, is the same author's
    let thread = decode_thread_row(&row, Some(writer.actor_id));
    let sql = format!(
        "INSERT INTO cord_forum_post (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce)
         VALUES ($1, $2, NULL, 0, $3, $4, $5, $6)
         RETURNING {}",
        post_columns("cord_forum_post"),
    );
    let row = client
        .query_one(
            &sql,
            &[
                &writer.space_id,
                &thread.id,
                &seq,
                &writer.actor_id,
                &body,
                &nonce,
            ],
        )
        .await?;
    let post = decode_post_row(&row);
    Ok(CordForumThreadCreated {
        thread,
        post,
        written: Some(numbering.audience),
    })
}

/// Reply to a post in its forum space, or answer the reply its author
/// already wrote there under its nonce, writing nothing (module doc §The
/// nonce).
///
/// A new reply is written below its parent and moves its thread's activity.
/// The reply's thread is its parent's, and its depth one past its parent's.
/// The locks are the module doc's (§Locks), the thread's row among them.
///
/// # Errors
///
/// [`CordForumError::PostNotFound`] when the space holds no such parent,
/// [`CordForumError::ThreadNotFound`] when its thread's row is gone,
/// [`CordForumError::NonceTaken`] when the nonce names an opening post, the
/// gate's refusals, or a driver failure.
pub async fn query_cord_forum_reply_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumReplyDraft<'_>,
) -> Result<CordForumReplyCreated, CordForumError> {
    let CordForumReplyDraft {
        writer,
        parent_id,
        body,
        nonce,
    } = *draft;
    let (numbering, repeated) = lock_cord_forum_write(client, &writer, nonce).await?;
    if let Some(post) = repeated {
        if post.parent_id.is_none() {
            return Err(CordForumError::NonceTaken);
        }
        return Ok(CordForumReplyCreated {
            post,
            written: None,
        });
    }
    let parent = client
        .query_opt(
            "SELECT thread_id, depth FROM cord_forum_post WHERE id = $1 AND space_id = $2",
            &[&parent_id, &writer.space_id],
        )
        .await?
        .ok_or(CordForumError::PostNotFound)?;
    let thread_id: Uuid = parent.get(0);
    let depth: i32 = parent.get::<_, i32>(1).saturating_add(1);
    // the thread's row after the counter, before any post's (module doc §Locks)
    client
        .query_opt(
            "SELECT 1 FROM cord_forum_thread WHERE id = $1 AND space_id = $2 FOR NO KEY UPDATE",
            &[&thread_id, &writer.space_id],
        )
        .await?
        .ok_or(CordForumError::ThreadNotFound)?;
    let seq = query_cord_space_next_seq(client, &numbering).await?;
    let sql = format!(
        "INSERT INTO cord_forum_post (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING {}",
        post_columns("cord_forum_post"),
    );
    let row = client
        .query_one(
            &sql,
            &[
                &writer.space_id,
                &thread_id,
                &parent_id,
                &depth,
                &seq,
                &writer.actor_id,
                &body,
                &nonce,
            ],
        )
        .await?;
    let post = decode_post_row(&row);
    // `NOW()` is the transaction's, the post's `created_at` too; the opening
    // post is only read, for its author, as `thread_select` reads it
    let sql = format!(
        "UPDATE cord_forum_thread t
         SET activity_seq = GREATEST(t.activity_seq, $2),
             activity_at = CASE WHEN $2 > t.activity_seq THEN NOW() ELSE t.activity_at END,
             reply_count = t.reply_count + 1
         FROM cord_forum_post p
         WHERE t.id = $1 AND p.thread_id = t.id AND p.parent_id IS NULL
         RETURNING {}, p.author_id",
        thread_columns("t"),
    );
    let row = client.query_one(&sql, &[&thread_id, &seq]).await?;
    Ok(CordForumReplyCreated {
        post,
        written: Some(CordForumReplyWritten {
            thread: decode_authored_thread_row(&row),
            audience: numbering.audience,
        }),
    })
}

/// Where a thread list starts in the activity order: past the thread whose
/// `pinned` and `activity_seq` these are, the last one of the page before.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumActivityCursor {
    pub pinned: bool,
    pub activity_seq: i64,
}

/// Which order a thread list reads in, and where it starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordForumThreadOrder {
    /// Pinned threads first, then the most recently active, after `before`
    /// when given (module doc §The lists).
    Activity {
        before: Option<CordForumActivityCursor>,
    },
    /// The newest first by `seq`, below `before_seq` when given.
    New { before_seq: Option<i64> },
}

/// Which threads a list reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumThreadPage {
    pub order: CordForumThreadOrder,
    /// At least 1 and at most [`CORD_FORUM_THREAD_LIST_LIMIT_MAX`]; the
    /// caller bounds it.
    pub limit: usize,
}

/// A page of threads, in the page's order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreads {
    pub threads: Vec<CordForumThreadRow>,
    /// Whether more threads lie past the last one, in the page's order.
    pub has_more: bool,
    /// What the reader has left to read in the page's threads, in their
    /// order; a thread with nothing unread has no entry.
    pub unread: Vec<CordForumThreadUnread>,
}

/// A page of the threads in the forum space `space_id` of the cord
/// `cord_id`, as the actor `actor_id` reads it: [`CordForumThreadPage`] says
/// which. Through the gate; no lock.
///
/// # Errors
///
/// [`CordForumError`] naming the refusal, or a driver failure.
pub async fn query_cord_forum_thread_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    page: CordForumThreadPage,
) -> Result<CordForumThreads, CordForumError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Forum).await?;
    // one row past the limit tells whether there's more
    let limit = i64::try_from(page.limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut params: Vec<&(dyn ToSql + Sync)> = vec![&space_id, &limit];
    let (bound, order) = match &page.order {
        CordForumThreadOrder::Activity { before: None } => {
            (String::new(), "t.pinned DESC, t.activity_seq DESC")
        }
        CordForumThreadOrder::Activity {
            before: Some(cursor),
        } => {
            params.push(&cursor.pinned);
            params.push(&cursor.activity_seq);
            (
                " AND (t.pinned < $3 OR (t.pinned = $3 AND t.activity_seq < $4))".to_owned(),
                "t.pinned DESC, t.activity_seq DESC",
            )
        }
        CordForumThreadOrder::New { before_seq: None } => (String::new(), "t.seq DESC"),
        CordForumThreadOrder::New {
            before_seq: Some(before_seq),
        } => {
            params.push(before_seq);
            (" AND t.seq < $3".to_owned(), "t.seq DESC")
        }
    };
    let sql = format!(
        "{} WHERE t.space_id = $1{bound} ORDER BY {order} LIMIT $2",
        thread_select(),
    );
    let rows = client.query(&sql, &params).await?;
    let has_more = rows.len() > page.limit;
    let threads: Vec<CordForumThreadRow> = rows
        .iter()
        .take(page.limit)
        .map(decode_authored_thread_row)
        .collect();
    let thread_ids: Vec<Uuid> = threads.iter().map(|thread| thread.id).collect();
    let unread = query_cord_forum_threads_unread(client, actor_id, &thread_ids).await?;
    Ok(CordForumThreads {
        threads,
        has_more,
        unread,
    })
}

/// Which of a thread's posts a list reads: those after `after_seq` when
/// given, oldest first, at most `limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumPostPage {
    pub after_seq: Option<i64>,
    /// At least 1 and at most [`CORD_FORUM_POST_LIST_LIMIT_MAX`]; the caller
    /// bounds it.
    pub limit: usize,
}

/// A thread and a page of its posts, oldest first, read in one statement,
/// so the thread's `reply_count` and activity count every reply the page
/// holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumPosts {
    pub thread: CordForumThreadRow,
    pub posts: Vec<CordForumPostRow>,
    /// Whether more posts lie past the last one.
    pub has_more: bool,
    /// The numbers of the page's posts unread to the reader, oldest first.
    pub unread: Vec<i64>,
}

/// The thread `thread_id` of the forum space `space_id` of the cord
/// `cord_id` and a page of its posts, as the actor `actor_id` reads them:
/// [`CordForumPostPage`] says which. Through the gate; no lock.
///
/// # Errors
///
/// [`CordForumError::ThreadNotFound`] when the space holds no such thread,
/// the gate's refusals, or a driver failure.
pub async fn query_cord_forum_post_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    thread_id: Uuid,
    actor_id: Uuid,
    page: CordForumPostPage,
) -> Result<CordForumPosts, CordForumError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Forum).await?;
    let limit = i64::try_from(page.limit.saturating_add(1)).unwrap_or(i64::MAX);
    let after_seq = page.after_seq.unwrap_or(0);
    // one statement, so the thread's counts and activity are of the same
    // snapshot as its posts; a thread with no post past `after_seq` reads
    // as one row with the post's columns null
    let sql = format!(
        "SELECT {}, o.author_id, {}, {} FROM cord_forum_thread t
         JOIN cord_forum_post o ON o.thread_id = t.id AND o.parent_id IS NULL
         LEFT JOIN LATERAL (
             SELECT {} FROM cord_forum_post p
             WHERE p.thread_id = t.id AND p.seq > $3
             ORDER BY p.seq
             LIMIT $4
         ) p ON true
         WHERE t.id = $1 AND t.space_id = $2
         ORDER BY p.seq",
        thread_columns("t"),
        post_columns("p"),
        cord_forum_unread_sql("$5", "$2", "$1"),
        CORD_FORUM_POST_COLUMNS.join(", "),
    );
    let rows = client
        .query(
            &sql,
            &[&thread_id, &space_id, &after_seq, &limit, &actor_id],
        )
        .await?;
    let thread = rows
        .first()
        .map(decode_authored_thread_row)
        .ok_or(CordForumError::ThreadNotFound)?;
    let base = CORD_FORUM_THREAD_COLUMNS.len() + 1;
    let id_at = base + col!(CORD_FORUM_POST_COLUMNS, "id");
    let unread_at = base + CORD_FORUM_POST_COLUMNS.len();
    let has_post = |row: &&Row| row.get::<_, Option<Uuid>>(id_at).is_some();
    let has_more = rows.iter().filter(has_post).count() > page.limit;
    let mut posts = Vec::new();
    let mut unread = Vec::new();
    for row in rows.iter().filter(has_post).take(page.limit) {
        let post = decode_post_row_at(row, base);
        if row.get(unread_at) {
            unread.push(post.seq);
        }
        posts.push(post);
    }
    Ok(CordForumPosts {
        thread,
        posts,
        has_more,
        unread,
    })
}
