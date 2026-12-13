//! Queries for forum spaces, their threads, and their posts, over the
//! `cord_forum` namespace's tables ([`crate::migrations::CORD_FORUM_SCHEMA`]).
//!
//! A forum space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Forum`], with a counter row in `cord_forum_space` made in
//! the transaction that creates it ([`query_cord_forum_space_create`]) and
//! dropped in the one that deletes it ([`query_cord_forum_space_delete`]), as
//! a chat space's is ([`crate::cord_chat_queries`]); a deleted forum space
//! keeps its threads and posts but loses its counter.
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
//! moment as the page.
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
//! **Locks.** A write takes no cord lock and adds nothing to the membership
//! changes' order (`cord_member_queries`). It takes the author's account row
//! `FOR KEY SHARE`, then reads the gate, then locks the space's counter row
//! (`FOR NO KEY UPDATE`), which only a forum write, a change to who sees the
//! space (`FOR UPDATE`, [`query_cord_forum_space_audience_lock`]), and a
//! space delete lock, then reads the space's audience and re-checks the
//! author against it
//! ([`crate::cord_space_gate::query_cord_space_write_audience`]), then looks
//! for the nonce. A reply then reads its parent (unlocked: a post's row is
//! never deleted but with its space's cell, and the insert's foreign key
//! key-shares it; a purge of the parent's author nulls its `author_id`, a
//! column of the nonce's unique index, so that null is a key update, `FOR
//! UPDATE` on the parent's row, and whichever of the purge and the reply
//! comes first the other waits out, the reply holding nothing else a purge
//! takes), then locks its thread's row `FOR NO KEY UPDATE`, then
//! bumps the counter, inserts, and moves the thread's activity; a thread
//! create bumps the counter and inserts the thread, then its opening post.
//! The rule for every write to a thread's tree: the thread's row after the
//! counter, and before any post's row.
//!
//! What each lock buys is chat's (`crate::cord_chat_queries` §Locks). The
//! account row first, because the spine's purge holds it `FOR UPDATE` before
//! it deletes the account's actors: a purge that commits first is waited out
//! and the gate then finds no member, while a write that holds the row first
//! makes the purge wait until it commits, after which the purge's cascade
//! nulls the new post's `author_id`. The counter's lock orders the space's
//! writes and makes the nonce's lookup exact (a repeat sees the first once
//! that commits, and takes no number). A change to who sees the space that
//! committed while the write waited at the counter is seen there, so an
//! author it closed the space to is refused `SpaceNotFound`, as the gate
//! would answer after it, and nothing lands in a space its author can no
//! longer see. A space delete drops the counter in its transaction, after
//! locking the space's cell (`FOR NO KEY UPDATE`, which the inserts'
//! foreign-key `KEY SHARE` on the cell doesn't conflict with): a write that
//! reached the counter first lands before the delete, and one after finds no
//! counter and is `SpaceNotFound`. The thread's row lock orders two replies
//! to one thread from their activity update, and is where any other write
//! to a thread's tree (a lock, a pin, a delete) meets its replies; it's
//! taken only by a writer that holds the counter, so it adds no edge. A
//! membership change that commits after the gate's read doesn't stop the
//! write; the two serialize as the write first.
//!
//! The audience read under the counter is also who the write's push may reach
//! ([`CordForumThreadCreated::audience`], [`CordForumReplyWritten`]): a change
//! to who sees the space is wholly before it or wholly after the write, so a
//! push never reaches someone a change before it closed the space to. A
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

use crate::cord_queries::{CordNameError, validate_name_under_cord_rules};
use crate::cord_space_gate::{
    CordSpaceGateError, query_cord_space_for_member, query_cord_space_write_audience,
};
use crate::cord_space_queries::CordSpaceKind;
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
/// with its opening post's author after its columns (`decode_thread_row`).
fn thread_select() -> String {
    format!(
        "SELECT {}, p.author_id FROM cord_forum_thread t
         JOIN cord_forum_post p ON p.thread_id = t.id AND p.parent_id IS NULL",
        thread_columns("t"),
    )
}

/// Decode a [`thread_columns`] row; the opening post's author, when the read
/// carries it, is the column after them ([`thread_select`]).
fn decode_thread_row(row: &Row) -> CordForumThreadRow {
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
        author_id: (row.len() > CORD_FORUM_THREAD_COLUMNS.len())
            .then(|| row.get(CORD_FORUM_THREAD_COLUMNS.len()))
            .flatten(),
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

/// Make the counter row of the new forum space `space_id`, in the
/// transaction that creates the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_create<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "INSERT INTO cord_forum_space (space_id) VALUES ($1)",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Drop the counter row of the forum space `space_id`, in the transaction
/// that deletes the space.
///
/// A write waiting at the counter is ordered before the delete, and one
/// after it finds no counter (module doc §Locks). The threads and posts
/// stay.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_forum_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Lock the forum space `space_id`'s counter `FOR UPDATE`.
///
/// A change to who sees the space takes it, holding the space's row (module
/// doc §Locks), so every forum write reads its audience wholly before the
/// change or wholly after it. A space with no counter (deleted) locks
/// nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_audience_lock<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .query_opt(
            "SELECT 1 FROM cord_forum_space WHERE space_id = $1 FOR UPDATE",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Who writes, and where: the author and their account, and the space and
/// cord the write names.
#[derive(Debug, Clone, Copy)]
pub struct CordForumAuthor {
    pub cord_id: Uuid,
    pub space_id: Uuid,
    /// The writing actor.
    pub author_id: Uuid,
    /// The writing actor's account.
    pub author_account_id: Uuid,
}

/// What a thread create writes: its title, and its opening post's body and
/// nonce.
#[derive(Debug, Clone, Copy)]
pub struct CordForumThreadDraft<'a> {
    pub author: CordForumAuthor,
    /// Validated ([`validate_cord_forum_thread_title`]).
    pub title: &'a str,
    /// Validated ([`validate_cord_forum_post_body`]).
    pub body: &'a str,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    pub nonce: &'a str,
}

/// What a reply writes: the post it answers, its body, and its nonce.
#[derive(Debug, Clone, Copy)]
pub struct CordForumReplyDraft<'a> {
    pub author: CordForumAuthor,
    /// The post it replies to, in the same space.
    pub parent_id: Uuid,
    /// Validated ([`validate_cord_forum_post_body`]).
    pub body: &'a str,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    pub nonce: &'a str,
}

/// A thread create's outcome: the thread and its opening post, and whether
/// this create wrote them, or found them already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadCreated {
    pub thread: CordForumThreadRow,
    pub post: CordForumPostRow,
    pub created: bool,
    /// Who the new thread's push may reach, read under the counter's lock
    /// ([`query_cord_space_write_audience`]): `None` for everyone in the
    /// cord, an open space's, else the restricted space's viewers. `None` too
    /// for a repeat, which pushes nothing.
    pub audience: Option<Vec<Uuid>>,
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
    /// Who the reply's push may reach, as [`CordForumThreadCreated::audience`].
    pub audience: Option<Vec<Uuid>>,
}

/// What [`lock_cord_forum_write`] read under the counter's lock.
struct CordForumWriteLocked {
    /// Who the write's push may reach ([`query_cord_space_write_audience`]).
    audience: Option<Vec<Uuid>>,
    /// The post the author already wrote in the space under the write's
    /// nonce, if any.
    repeated: Option<CordForumPostRow>,
}

/// The steps every write to a forum space takes before its own (module doc
/// §Locks): the author's account row, the gate, the space's counter, and the
/// author re-checked against the space's audience. Answers that audience and
/// the post the author already wrote in the space under `nonce`, if any, both
/// read under the counter's lock.
async fn lock_cord_forum_write<C: GenericClient + ?Sized>(
    client: &C,
    author: &CordForumAuthor,
    nonce: &str,
) -> Result<CordForumWriteLocked, CordForumError> {
    let CordForumAuthor {
        cord_id,
        space_id,
        author_id,
        author_account_id,
    } = *author;
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&author_account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordForumError::CordNotFound);
    }
    query_cord_space_for_member(client, cord_id, space_id, author_id, CordSpaceKind::Forum).await?;
    // a live forum space has its counter; a delete that committed since the
    // gate's read took it away
    if client
        .query_opt(
            "SELECT 1 FROM cord_forum_space WHERE space_id = $1 FOR NO KEY UPDATE",
            &[&space_id],
        )
        .await?
        .is_none()
    {
        return Err(CordForumError::SpaceNotFound);
    }
    // under the counter's lock, a change to who sees the space has committed
    // before this read, or waits for this write to commit; one that
    // committed since the gate's read may have closed the space to the
    // author, who then reads it as missing, a repeat of a nonce included
    let audience = query_cord_space_write_audience(client, cord_id, space_id, author_id).await?;
    // under the counter's lock, a write with this nonce before this one has
    // committed, so its post is seen here
    let sql = format!(
        "SELECT {} FROM cord_forum_post p
         WHERE p.space_id = $1 AND p.author_id = $2 AND p.nonce = $3",
        post_columns("p"),
    );
    let repeated = client
        .query_opt(&sql, &[&space_id, &author_id, &nonce])
        .await?
        .as_ref()
        .map(decode_post_row);
    Ok(CordForumWriteLocked { audience, repeated })
}

/// Take the space's next number from its counter, which the caller holds.
async fn query_cord_forum_next_seq<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<i64, CordForumError> {
    let counter = client
        .query_one(
            "UPDATE cord_forum_space SET last_seq = last_seq + 1
             WHERE space_id = $1
             RETURNING last_seq",
            &[&space_id],
        )
        .await?;
    Ok(counter.get(0))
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
        .map(decode_thread_row))
}

/// Start a thread in its forum space, writing the thread and its opening
/// post, or answer the thread its author already started there under its
/// nonce, writing nothing (module doc §The nonce).
///
/// The locks are the module doc's: the author's account row, then the
/// space's counter; the thread and its post are new rows.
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
        author,
        title,
        body,
        nonce,
    } = *draft;
    let CordForumWriteLocked { audience, repeated } =
        lock_cord_forum_write(client, &author, nonce).await?;
    if let Some(post) = repeated {
        if post.parent_id.is_some() {
            return Err(CordForumError::NonceTaken);
        }
        let thread = query_cord_forum_thread_get(client, author.space_id, post.thread_id)
            .await?
            .ok_or(CordForumError::ThreadNotFound)?;
        return Ok(CordForumThreadCreated {
            thread,
            post,
            created: false,
            audience: None,
        });
    }
    let seq = query_cord_forum_next_seq(client, author.space_id).await?;
    let sql = format!(
        "INSERT INTO cord_forum_thread (space_id, seq, title, activity_seq)
         VALUES ($1, $2, $3, $2)
         RETURNING {}",
        thread_columns("cord_forum_thread"),
    );
    let row = client
        .query_one(&sql, &[&author.space_id, &seq, &title])
        .await?;
    let mut thread = decode_thread_row(&row);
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
                &author.space_id,
                &thread.id,
                &seq,
                &author.author_id,
                &body,
                &nonce,
            ],
        )
        .await?;
    let post = decode_post_row(&row);
    thread.author_id = post.author_id;
    Ok(CordForumThreadCreated {
        thread,
        post,
        created: true,
        audience,
    })
}

/// Reply to a post in its forum space, or answer the reply its author
/// already wrote there under its nonce, writing nothing (module doc §The
/// nonce).
///
/// A new reply is written below its parent and moves its thread's activity.
/// The reply's thread is its parent's, and its depth one past its parent's.
/// The locks are the module doc's: the author's account row, the space's
/// counter, then the thread's row, before the insert.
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
        author,
        parent_id,
        body,
        nonce,
    } = *draft;
    let CordForumWriteLocked { audience, repeated } =
        lock_cord_forum_write(client, &author, nonce).await?;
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
            &[&parent_id, &author.space_id],
        )
        .await?
        .ok_or(CordForumError::PostNotFound)?;
    let thread_id: Uuid = parent.get(0);
    let depth: i32 = parent.get::<_, i32>(1).saturating_add(1);
    // the thread's row after the counter, before any post's (module doc §Locks)
    client
        .query_opt(
            "SELECT 1 FROM cord_forum_thread WHERE id = $1 AND space_id = $2 FOR NO KEY UPDATE",
            &[&thread_id, &author.space_id],
        )
        .await?
        .ok_or(CordForumError::ThreadNotFound)?;
    let seq = query_cord_forum_next_seq(client, author.space_id).await?;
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
                &author.space_id,
                &thread_id,
                &parent_id,
                &depth,
                &seq,
                &author.author_id,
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
            thread: decode_thread_row(&row),
            audience,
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
    let threads = rows
        .iter()
        .take(page.limit)
        .map(decode_thread_row)
        .collect();
    Ok(CordForumThreads { threads, has_more })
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
        "SELECT {}, o.author_id, {} FROM cord_forum_thread t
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
        CORD_FORUM_POST_COLUMNS.join(", "),
    );
    let rows = client
        .query(&sql, &[&thread_id, &space_id, &after_seq, &limit])
        .await?;
    let thread = rows
        .first()
        .map(decode_thread_row)
        .ok_or(CordForumError::ThreadNotFound)?;
    let base = CORD_FORUM_THREAD_COLUMNS.len() + 1;
    let id_at = base + col!(CORD_FORUM_POST_COLUMNS, "id");
    let posts: Vec<_> = rows
        .iter()
        .filter(|row| row.get::<_, Option<Uuid>>(id_at).is_some())
        .map(|row| decode_post_row_at(row, base))
        .collect();
    let has_more = posts.len() > page.limit;
    let posts = posts.into_iter().take(page.limit).collect();
    Ok(CordForumPosts {
        thread,
        posts,
        has_more,
    })
}
