//! Queries for forum spaces, their threads, and their posts, over the
//! `cord_forum` namespace's tables ([`crate::migrations::CORD_FORUM_SCHEMA`]).
//!
//! A forum space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Forum`], with a counter row in `cord_forum_space`
//! ([`crate::cord_space_counter_queries`]), which a deleted one loses while
//! it keeps its threads and posts.
//!
//! **Threads and posts.** A thread is a `cord_forum_thread` row, what its
//! managers set on it and its place in the lists; what was written is its
//! posts, rows of `cord_forum_post`: the thread's opening post, which a thread
//! create writes with it and which holds its title, and every reply, each
//! naming the post it answers (`parent_id`), so a thread is a tree with the
//! opening post at its root. A reply names only its parent; its thread is the
//! parent's. Each post carries its `depth`, its distance from the opening post,
//! so a reader indents without walking the tree. The thread holds no author or
//! title: its opening post's are the thread's, so a purge of the author nulls
//! it there (the post and the tree under it stay) and never writes the thread's
//! row, and a title is edited and deleted as any of the post's words.
//!
//! **Numbering.** The space's counter numbers its threads and posts alike,
//! each a `seq` taken with an `UPDATE … RETURNING`, strictly increasing in
//! commit order with no gap a committed write leaves: a thread and its
//! opening post share one number, and each reply takes the next. So a
//! thread's posts read in `seq` order always have a parent before its
//! replies, and a reader builds the tree page by page. A thread's
//! `activity_seq` and `activity_at` are its newest post's number and time, its
//! own at first, and `reply_count` counts every reply written below its
//! opening post, deleted ones too, which keep their place. An edit or a delete
//! moves none of them.
//!
//! **Change numbers.** The counter gives out a second run of numbers,
//! `last_change`, one to every write to the space: a thread, a reply, an edit,
//! a delete, a flag. The write stamps it as `changed_seq` on the post it
//! wrote, if any, and on that post's thread, so a thread's is never below any
//! of its posts', and of two copies of a thread or a post the one with the
//! higher is the newer. Every such write holds the counter from before it takes
//! the number until it commits, so the numbers follow commit order with no gap:
//! a statement that reads `last_change` as `N` sees every change up to `N` and
//! none past it. Each list answers the one its page was read at, in the page's
//! own statement, and the two change lists read on from it
//! ([`query_cord_forum_thread_change_list`],
//! [`query_cord_forum_post_change_list`]), so a reader who goes on from the
//! first page's misses nothing; a later page's is past changes to the pages
//! before it. A purge stamps nothing: it nulls an author, which no list of
//! changes tells. `last_change` and `last_seq` stay apart so that `seq` numbers
//! posts alone, with no gap.
//!
//! **Edits and deletes.** A post's author edits its body, and its title when
//! it's an opening post's; what it replaced is kept in `cord_forum_revision`,
//! `revision` goes up by one, and `edited_at` is stamped. A post's author, or
//! an owner or steward by the tiers a chat delete weighs
//! (`query_cord_may_moderate`), deletes it: its body, its title, and its
//! revisions are erased, and it keeps its place as a tombstone, `revision` one
//! higher again, with the replies below it. `revision` counts the changes to a
//! post's words alone, and a thread's `changed_seq` everything that happens to
//! it. An edit that changes nothing, a delete of a deleted post, and a flag
//! already as asked take no number and write nothing.
//!
//! **Mentions.** A post's body may name members by `@username`, as a chat
//! message's may; its title never mentions anyone. The server resolves them
//! ([`crate::cord_mention_queries`]) as the post is written, by chat's rules:
//! each name reaches every live actor of its account in the cord who sees the
//! space, never the author's own account, an unknown name or a former
//! member's no one, nothing a body names refuses it, and past
//! [`crate::cord_mention_queries::CORD_MENTION_MAX`] actors the later names
//! reach no one. What's resolved is stored as `cord_forum_mention` rows and
//! answered with the post as its `mentions` (sorted actor ids) by every read
//! and push that answers a post, a list's in one more read for its page
//! (§The lists). The body stays plain text. An edit resolves its new body afresh
//! and replaces the rows; written, an edit whose words and resolved mentions
//! both match the post's changes nothing, while the same words reaching a
//! different set (a member who has joined, or one mentioned who has gone,
//! since) is a change; where it waits, the words alone decide (§Approval). A
//! delete drops the rows, so a tombstone mentions no one, and a purge of a
//! mentioned actor takes theirs. A repeat of a nonce answers the post with its
//! mentions as stored. What's unread to a reader names those of its posts
//! that mention them ([`crate::cord_forum_read_queries`] §Mentions). A post
//! written before mentions were kept has none, and shows plain.
//!
//! **A thread with no post left.** `live_count` counts the thread's posts not
//! deleted. At `0` the thread is gone: the lists leave it out, and a read of
//! it, a reply to it, or a flag on it is [`CordForumError::ThreadNotFound`].
//! The thread change list alone still names it, so a reader can let it go. Two
//! repeats still answer it: of the create that made it, and of a delete in it.
//! While one post is left, a reply to any of its posts is taken, a deleted one
//! included, so what someone wrote as its parent went isn't lost.
//!
//! **Pinned and locked.** Owners and stewards set and clear both, whoever set
//! them ([`query_cord_forum_thread_update`]). In a locked thread only they
//! reply, and only they edit, their own posts as ever; anyone else is refused
//! [`CordForumError::ThreadLocked`]. A delete is always allowed to whoever may
//! delete, so no one's words are held there against them.
//!
//! **The lists.** Threads list in one of two orders: by activity, pinned
//! threads first, then the most recently replied to (one keyset over `(pinned,
//! activity_seq)`, both descending), or newest first by `seq`. A thread's posts
//! list oldest first by `seq`, after a cursor, read in one statement with the
//! thread, so its counts and activity are as of the same moment as the page.
//! Two more read what changed past a change number, in that order: a space's
//! threads, and one thread's posts, where a reply may come before a parent that
//! changed after it. Beside its page, each list answers what of it its reader
//! has left to read ([`crate::cord_forum_read_queries`]). A page's posts'
//! mentions are read in one more statement after it, as chat's are, not joined
//! into the page, which would repeat each post's words once per actor it
//! mentions. An edit or a delete that commits between the two can only make a
//! post's mentions newer than its words, and its change number is past the
//! page's `last_change`, so a reader going on from there, or hearing its push,
//! takes the newer copy, the higher `changed_seq`, in place of the page's. A
//! purge between them only drops a purged actor's mention, as a later read
//! would.
//!
//! **Who sees a forum space.** Every read and write goes through the gate
//! ([`crate::cord_space_gate`], with [`CordSpaceKind::Forum`]): anyone
//! outside the cord is [`CordForumError::CordNotFound`], before any space is
//! looked up (the IDOR mask); a member naming a space that isn't a live forum
//! space of the cord they may see is [`CordForumError::SpaceNotFound`]; and a
//! thread or post that space doesn't hold (missing, another space's, another
//! cord's) is [`CordForumError::ThreadNotFound`] or
//! [`CordForumError::PostNotFound`], after the space's mask. Only then is it
//! said who may: any member who sees the space starts threads and replies, and
//! the rest is each write's own.
//!
//! **The nonce.** Each post carries its author's client's `nonce`
//! ([`crate::cord_nonce`]), unique per author and space across threads and
//! replies: a thread create naming a nonce its author already used in the
//! space for a thread answers that thread and its opening post, writing
//! nothing, and a reply naming one used for a reply answers that reply,
//! whatever else either names and whatever has become of the thread since
//! (locked, or every post deleted). A nonce used for the other shape is a client
//! fault, refused [`CordForumError::NonceTaken`]. A purge nulls the author,
//! after which no one can repeat their nonce; rows with a null author never
//! collide. Held posts share the space (§Approval): under the counter a create
//! looks for its nonce among the written posts first, then the holds, a
//! held thread and a held reply each the shape it would be written as.
//!
//! **Approval.** Where approval is asked ([`crate::cord_approval`]), a
//! member's thread, reply, and edit wait ([`crate::cord_hold_queries`]): a
//! thread is held with its title, body, and nonce; a reply with its parent,
//! its thread, its body, and its nonce; an edit as new words for the post,
//! which stand meanwhile, with its thread, and its title when an opening
//! post's is given. Another edit of a post while one is held replaces the held
//! words, sending a refused one again, and an edit back to the words it has
//! (its title unchanged or the one it has) holds nothing and withdraws any
//! edit of it held, waiting or refused, since nothing is left to approve.
//! Each is asked after the forum's own rules pass (the parent in the space,
//! its thread with a post left and not locked to the writer, the post the
//! writer's own and standing, a title only on an opening post), so what waits
//! could have been written, and once, under the counter. A held post takes no
//! number, so it's in no list, no change list, and nobody's unread. A create
//! repeating its nonce finds the written post first, then the hold: waiting,
//! it answers it again; closed any other way, it's
//! [`CordForumError::NotApproved`]. A held post mentions no one: its body's
//! names are resolved only as approval writes it, against the cord as it then
//! stands. A delete, a pin or a lock, and a
//! read mark never wait. A delete drops the post's held edit, and so does an
//! edit written rather than held (approval turned off meanwhile, or its author
//! now exempt), so approving the older words later never writes over newer
//! ones; each answers what it dropped, for its push. Approving a hold writes it
//! through these same writes as its author ([`query_cord_forum_hold_write`]):
//! the author's gate is checked afresh, the forum's rules are asked as they
//! stand then, and the hold is taken under the counter as the last step
//! before the write writes. A thread locked, or left with no post, after a
//! reply or an edit started waiting doesn't drop it: it waits, or stays
//! refused, until a decider refuses it or its author withdraws it, and
//! approving it meanwhile meets the forum's refusal.
//!
//! **Locks.** Every write takes the steps of [`crate::cord_space_write`],
//! which holds what each buys: the author's account, the gate, then, for a
//! delete, the account of the post's author
//! ([`query_cord_space_write_author_lock`]), then the space's counter `FOR NO
//! KEY UPDATE`, since every write takes a change number (with
//! [`CordCountedKind::Forum`]), and the writer checked again against the
//! space's audience.
//!
//! A thread create, a reply, and an edit lock the accounts their body
//! mentions between the gate and the counter, as chat's create and edit do
//! (`crate::cord_chat_queries` §Locks, [`crate::cord_mention_queries`]
//! §Locks): a purge of a mentioned member that holds the account first is
//! waited out there, the write holding nothing it writes, and the resolve then
//! finds them gone; one that comes after waits at the account for the write to
//! commit, its cascade then taking the new rows. They keep only the
//! mentions the audience read under the counter reaches, and ask approval
//! there ([`crate::cord_space_write`] §Approval); a delete and a thread update
//! take the counter without asking.
//!
//! From there to its commit it's the space's only writer, so it reads the
//! nonce, the post, and the thread (whether it's locked, whether a post is
//! left) with no lock of their own, and writes the post's row, then its
//! thread's. A hold's row comes before both (lib.rs §Lock order): a write that
//! waits inserts or changes its hold and writes no post; an approval takes its
//! hold before it writes; a delete and an edit written rather than held drop
//! the post's held edit before they write the post. A thread's row is written
//! by no one else: a purge never writes it, and a read mark's foreign key only
//! key-shares it, which an update of no key column doesn't conflict with. A
//! post's is written by a purge too, which nulls the author of its accounts'
//! posts and who deleted one:
//!
//! - an edit writes a live post of its own writer's, and a delete a live post
//!   whose author's account it holds, so a purge that would write either is
//!   waited out, or waits, at the account, before the counter;
//! - a reply's insert key-shares its parent's row, which a purge of the
//!   parent's author updates `FOR UPDATE` (`author_id` is a column of the
//!   nonce's unique index, part of the row's key to PostgreSQL). Whichever
//!   comes first the other waits out, the reply holding nothing else a purge
//!   takes;
//! - a write that only reads a thread's opening post, for its author and its
//!   title, takes no lock on it, and may name an author a purge nulls as it
//!   commits. A null author wins every merge, so a reader settles on it.
//!
//! A post's mention rows are written by the writes that hold the counter,
//! and deleted by a purge's cascade too, for its actors' rows. A create's and
//! an edit's inserts key-share the post's row, which they hold, and the
//! mentioned actors, whose accounts they hold. An edit replaces the post's
//! rows and a delete drops them, and either could deadlock with a purge of a
//! mentioned account without a lock first: one name mentions every live actor
//! of its account, so a post holds several rows of that account, which the
//! drop takes in key order and the purge's cascade actor by actor, in an order
//! of its own. So each, under the counter, reads the accounts of the actors
//! the post's rows name and locks them `FOR KEY SHARE` in id order before it
//! takes its change number, the edit once it knows it will write, after
//! dropping the post's held edit, the delete before it writes anything; as a
//! chat edit and delete do under their message's row. Under the counter the
//! rows only shrink (every write to them holds it; a purge only deletes), so
//! the set read is the set replaced or dropped.
//!
//! A purge of one of those accounts can't be the writer's, held since the
//! first step, nor the post's author's, which this post can't mention (no post
//! mentions its author's account); for an edit those are one account. One
//! that holds the account first is waited out while the write holds the
//! counter, which no purge takes, the writer's and the author's accounts,
//! which that purge doesn't write, and, for an edit, the held edit it dropped
//! or, approving, took, whose one actor is its author (an approval holds its
//! decider's account too, from its first step). One that comes after waits at
//! the account until the write commits, its cascade then finding the rows
//! replaced or gone. `FOR KEY SHARE` meets only a purge, so no edge is added.
//!
//! The audience read under the counter is also who the write's push may
//! reach, answered only beside what was written
//! ([`CordForumThreadCreated::written`], [`CordForumReplyWritten`],
//! [`CordForumPostChanged::written`], [`CordForumThreadUpdated::written`]).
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

use crate::cord_authz::CordRole;
use crate::cord_forum_read_queries::{
    CordForumThreadUnread, cord_forum_unread_sql, query_cord_forum_threads_unread,
};
use crate::cord_hold_queries::{
    CordHoldAct, CordHoldAnswers, CordHoldContext, CordHoldDraft, CordHoldEdits, CordHoldError,
    CordHoldReplaces, CordHoldRow, CordHoldTaking, CordPostHeld, CordPostSent,
    query_cord_hold_by_nonce, query_cord_hold_edit_drop, query_cord_hold_edit_set,
    query_cord_hold_insert,
};
use crate::cord_member_queries::query_cord_may_moderate;
use crate::cord_mention_queries::query_cord_mention_resolve;
use crate::cord_queries::{CordNameError, validate_name_under_cord_rules};
use crate::cord_sets::CordPushAudience;
use crate::cord_space_counter_queries::CordCountedKind;
use crate::cord_space_gate::{CordSpaceGateError, query_cord_space_for_member};
use crate::cord_space_queries::CordSpaceKind;
use crate::cord_space_write::{
    CordSpaceNumbering, CordSpaceRoute, CordSpaceWriter, query_cord_space_write_author_lock,
    query_cord_space_write_gate, query_cord_space_write_lock_to_number,
    query_cord_space_write_route_to_number,
};
use crate::cord_text::{CordTextBodyError, validate_cord_text_body};

/// The longest thread title, in characters, under the cord name rules. The
/// TS twin is `CORD_FORUM_THREAD_TITLE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_THREAD_TITLE_LENGTH_MAX: usize = 200;

/// The longest post body, in code points after trimming (`crate::cord_text`).
/// The TS twin is `CORD_FORUM_POST_MAX` in `cord_action_specs.ts`.
pub const CORD_FORUM_POST_MAX: usize = 10000;

/// How many threads `cord_forum_thread_list` and
/// `cord_forum_thread_change_list` answer when the caller names no `limit`. The
/// TS twin is `CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT`.
pub const CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT: usize = 50;

/// The most threads one `cord_forum_thread_list` or
/// `cord_forum_thread_change_list` answers. The TS twin is
/// `CORD_FORUM_THREAD_LIST_LIMIT_MAX`.
pub const CORD_FORUM_THREAD_LIST_LIMIT_MAX: usize = 100;

/// How many posts `cord_forum_post_list` and `cord_forum_post_change_list`
/// answer when the caller names no `limit`. The TS twin is
/// `CORD_FORUM_POST_LIST_LIMIT_DEFAULT`.
pub const CORD_FORUM_POST_LIST_LIMIT_DEFAULT: usize = 100;

/// The most posts one `cord_forum_post_list` or
/// `cord_forum_post_change_list` answers. The TS twin is
/// `CORD_FORUM_POST_LIST_LIMIT_MAX`.
pub const CORD_FORUM_POST_LIST_LIMIT_MAX: usize = 200;

/// `cord_forum_space`'s columns.
pub const CORD_FORUM_SPACE_COLUMNS: [&str; 3] = ["space_id", "last_seq", "last_change"];

/// `cord_forum_thread`'s columns, every read's projection (`thread_columns`),
/// decoded by name ([`col!`]).
pub const CORD_FORUM_THREAD_COLUMNS: [&str; 11] = [
    "id",
    "space_id",
    "seq",
    "created_at",
    "activity_seq",
    "activity_at",
    "reply_count",
    "pinned",
    "locked",
    "changed_seq",
    "live_count",
];

/// `cord_forum_post`'s columns, every read's projection (`post_columns`),
/// decoded by name ([`col!`]).
pub const CORD_FORUM_POST_COLUMNS: [&str; 17] = [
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
    "title",
    "changed_seq",
];

/// `cord_forum_revision`'s columns: what an edit replaced (module doc §Edits
/// and deletes). No verb reads them yet.
pub const CORD_FORUM_REVISION_COLUMNS: [&str; 5] =
    ["post_id", "revision", "title", "body", "created_at"];

/// `cord_forum_mention`'s columns: who each post mentions (module doc
/// §Mentions).
pub const CORD_FORUM_MENTION_COLUMNS: [&str; 2] = ["post_id", "actor_id"];

/// A thread, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadRow {
    pub id: Uuid,
    pub space_id: Uuid,
    /// Its number in the space, from `1`, which its opening post shares.
    pub seq: i64,
    /// Its opening post's title, `''` once that post is deleted. Not a column,
    /// as `author_id` isn't.
    pub title: String,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    /// Its newest post's number: its own until a reply.
    pub activity_seq: i64,
    /// Its newest post's time.
    pub activity_at: String,
    /// The replies below its opening post, deleted ones too.
    pub reply_count: i32,
    pub pinned: bool,
    pub locked: bool,
    /// The number of the last change to it or any of its posts.
    pub changed_seq: i64,
    /// Its posts not deleted; at `0` it's gone (module doc §A thread with no
    /// post left).
    pub live_count: i32,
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
    /// Its thread's title on an opening post, `''` once it's deleted; `None`
    /// on a reply.
    pub title: Option<String>,
    /// The number of the last write to it: its create, an edit, its delete.
    pub changed_seq: i64,
    /// The actors its body mentions, sorted, from `cord_forum_mention`
    /// (module doc §Mentions); empty once deleted. Not a column.
    pub mentions: Vec<Uuid>,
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
    /// The post isn't the caller's to edit, or its author's role is beyond the
    /// caller's to delete.
    #[error("the post isn't the caller's to change")]
    PostForbidden,
    /// The caller, a plain member, may not pin or lock threads.
    #[error("only an owner or steward changes a thread")]
    ThreadForbidden,
    /// The thread is locked, and the caller is a plain member who would reply
    /// in it or edit there.
    #[error("the thread is locked")]
    ThreadLocked,
    /// An edit names a title for a reply, which has none.
    #[error("a reply has no title")]
    ReplyTitle,
    /// A create repeats the nonce of a hold refused or withdrawn (module doc
    /// §Approval).
    #[error("the post wasn't approved")]
    NotApproved,
    /// A hold refused: past the author's cap, or, approving one, it isn't
    /// there or changed.
    #[error(transparent)]
    Hold(#[from] CordHoldError),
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

/// What a thread answers of its opening post's, after its own columns.
const CORD_FORUM_OPENING_COLUMNS: [&str; 2] = ["author_id", "title"];

/// The columns of a whole thread, as [`decode_opened_thread_row`] reads them:
/// the [`thread_columns`] of the row aliased `t`, then its opening post's
/// [`CORD_FORUM_OPENING_COLUMNS`] from the row aliased `opening`.
fn opened_thread_columns(opening: &str) -> String {
    let opened = CORD_FORUM_OPENING_COLUMNS.map(|column| format!("{opening}.{column}"));
    format!("{}, {}", thread_columns("t"), opened.join(", "))
}

/// How many columns [`opened_thread_columns`] reads.
const OPENED_THREAD_COLUMNS: usize =
    CORD_FORUM_THREAD_COLUMNS.len() + CORD_FORUM_OPENING_COLUMNS.len();

/// The threads a read takes from, as a lateral `t` that
/// [`opened_thread_columns`] then reads whole: each thread with its opening
/// post `p`, then `rest`, the `WHERE` and what follows it. So a statement
/// over the space's counter reads its threads and its `last_change` at one
/// moment, and still answers the number when no thread matches.
fn threads_lateral(rest: &str) -> String {
    let columns = CORD_FORUM_THREAD_COLUMNS.map(|column| format!("t.{column}"));
    let opened = CORD_FORUM_OPENING_COLUMNS.map(|column| format!("p.{column}"));
    format!(
        "LEFT JOIN LATERAL (
             SELECT {}, {} FROM cord_forum_thread t
             JOIN cord_forum_post p ON p.thread_id = t.id AND p.parent_id IS NULL
             {rest}
         ) t ON true",
        columns.join(", "),
        opened.join(", "),
    )
}

/// Whether the row holds a thread, rather than the nulls of a
/// [`threads_lateral`] that matched none.
fn has_thread(row: &Row) -> bool {
    row.get::<_, Option<Uuid>>(col!(CORD_FORUM_THREAD_COLUMNS, "id"))
        .is_some()
}

/// Decode a row that starts with [`opened_thread_columns`]. A read without the
/// opening post's panics, never answering a thread as a purged author's.
fn decode_opened_thread_row(row: &Row) -> CordForumThreadRow {
    let base = CORD_FORUM_THREAD_COLUMNS.len();
    decode_thread_row(
        row,
        row.get(base + col!(CORD_FORUM_OPENING_COLUMNS, "author_id")),
        row.get(base + col!(CORD_FORUM_OPENING_COLUMNS, "title")),
    )
}

/// Decode a [`thread_columns`] row of a thread whose opening post is
/// `author_id`'s, `None` once that actor is purged, under `title`: named by
/// the caller, since the row holds neither.
fn decode_thread_row(row: &Row, author_id: Option<Uuid>, title: String) -> CordForumThreadRow {
    CordForumThreadRow {
        id: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "id")),
        space_id: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "space_id")),
        seq: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "seq")),
        title,
        created_at: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "created_at")),
        activity_seq: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "activity_seq")),
        activity_at: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "activity_at")),
        reply_count: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "reply_count")),
        pinned: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "pinned")),
        locked: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "locked")),
        changed_seq: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "changed_seq")),
        live_count: row.get(col!(CORD_FORUM_THREAD_COLUMNS, "live_count")),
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
        title: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "title")),
        changed_seq: row.get(base + col!(CORD_FORUM_POST_COLUMNS, "changed_seq")),
        mentions: Vec::new(),
    }
}

/// Fill each of `posts`' `mentions` from `cord_forum_mention`, in one read,
/// leaving a deleted post's empty (module doc §Mentions).
async fn query_cord_forum_mentions_fill<C: GenericClient + ?Sized>(
    client: &C,
    posts: &mut [CordForumPostRow],
) -> Result<(), CellError> {
    let post_ids: Vec<Uuid> = posts
        .iter()
        .filter(|post| post.deleted_at.is_none())
        .map(|post| post.id)
        .collect();
    if post_ids.is_empty() {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT post_id, actor_id FROM cord_forum_mention
             WHERE post_id = ANY($1)
             ORDER BY post_id, actor_id",
            &[&post_ids],
        )
        .await?;
    for row in rows {
        let post_id: Uuid = row.get(0);
        if let Some(post) = posts
            .iter_mut()
            .find(|post| post.id == post_id && post.deleted_at.is_none())
        {
            post.mentions.push(row.get(1));
        }
    }
    Ok(())
}

/// Write the post `post_id`'s mention rows, one per actor of `mentions`, in
/// place of any it has (module doc §Mentions).
async fn query_cord_forum_mention_write<C: GenericClient + ?Sized>(
    client: &C,
    post_id: Uuid,
    mentions: &[Uuid],
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_forum_mention WHERE post_id = $1",
            &[&post_id],
        )
        .await?;
    for actor_id in mentions {
        client
            .execute(
                "INSERT INTO cord_forum_mention (post_id, actor_id) VALUES ($1, $2)",
                &[&post_id, actor_id],
            )
            .await?;
    }
    Ok(())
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
    /// The reply's thread as the reply left it: its activity and its change
    /// the reply's, the reply counted.
    pub thread: CordForumThreadRow,
    /// Who the reply's push may reach, read under the counter's lock.
    pub audience: CordPushAudience,
}

/// What a post edit or delete names: the post, and who changes it where.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumPostTarget {
    pub writer: CordSpaceWriter,
    pub post_id: Uuid,
}

/// An edit's outcome, or a delete's: the post and its thread as they now
/// stand.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumPostChanged {
    pub thread: CordForumThreadRow,
    pub post: CordForumPostRow,
    /// Who the change's push may reach, read under the counter's lock; `None`
    /// when nothing changed, which pushes nothing.
    pub written: Option<CordPushAudience>,
    /// The post's held edit, waiting or refused, which a delete or an edit
    /// written rather than held drops, so approving it later can't write over
    /// these words (module doc §Approval); read as withdrawn, for its push.
    /// Empty for an approval's write, which took its own.
    pub dropped_holds: Vec<CordHoldRow>,
}

/// What a thread update names: the thread, who changes it where, and the
/// flags, `None` leaving one as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumThreadFlags {
    pub writer: CordSpaceWriter,
    pub thread_id: Uuid,
    pub pinned: Option<bool>,
    pub locked: Option<bool>,
}

/// A thread update's outcome: the thread as it now stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadUpdated {
    pub thread: CordForumThreadRow,
    /// What this call changed; `None` when each flag was as asked already,
    /// which writes and pushes nothing.
    pub written: Option<CordForumThreadFlagsWritten>,
}

/// The flags a thread update changed, and who may hear of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumThreadFlagsWritten {
    /// Whether it's now pinned, when that changed.
    pub pinned: Option<bool>,
    /// Whether it's now locked, when that changed.
    pub locked: Option<bool>,
    /// Who the change's push may reach, read under the counter's lock.
    pub audience: CordPushAudience,
}

/// A write to a forum space past its steps (module doc §Locks): its counter
/// held, and its writer's role as the gate read it.
struct CordForumWrite {
    numbering: CordSpaceNumbering,
    role: CordRole,
}

/// The steps a delete and a thread update take before their own (module doc
/// §Locks), a delete's naming the post whose author's account it takes before
/// the counter. Neither ever waits for approval, so neither asks.
async fn lock_cord_forum_write<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    deleting: Option<Uuid>,
) -> Result<CordForumWrite, CordForumError> {
    let gated = query_cord_space_write_gate(client, writer, CordCountedKind::Forum).await?;
    let role = gated.role();
    if let Some(post_id) = deleting {
        query_cord_space_write_author_lock(client, &gated, post_id).await?;
    }
    let numbering = query_cord_space_write_lock_to_number(client, gated).await?;
    Ok(CordForumWrite { numbering, role })
}

/// A write to a forum space that may wait for approval, past its steps
/// (module doc §Locks): its counter held and approval asked, its writer's
/// role as the gate read it, and whom its body mentions.
struct CordForumRoute {
    route: CordSpaceRoute<CordSpaceNumbering>,
    role: CordRole,
    /// The actors the body mentions, resolved before the counter and narrowed
    /// to the audience read under it (module doc §Mentions), sorted.
    mentions: Vec<Uuid>,
}

/// The steps a thread create, a reply, and an edit take before their own
/// (module doc §Locks): the gate, the accounts `body` mentions, then the
/// counter, approval asked under it (module doc §Approval).
async fn route_cord_forum_write<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    body: &str,
) -> Result<CordForumRoute, CordForumError> {
    let gated = query_cord_space_write_gate(client, writer, CordCountedKind::Forum).await?;
    let role = gated.role();
    let resolved = query_cord_mention_resolve(
        client,
        writer.cord_id,
        writer.space_id,
        writer.account_id,
        body,
    )
    .await?;
    let route = query_cord_space_write_route_to_number(client, gated).await?;
    let mentions = resolved.within(route.audience());
    Ok(CordForumRoute {
        route,
        role,
        mentions,
    })
}

/// The numbers a new post takes: its own and its change's.
struct CordForumPostNumbers {
    seq: i64,
    changed_seq: i64,
}

/// Take the space's next `seq` and its next change number together, for a new
/// post, from the counter `numbering` holds.
async fn query_cord_forum_next_post<C: GenericClient + ?Sized>(
    client: &C,
    numbering: &CordSpaceNumbering,
) -> Result<CordForumPostNumbers, CordForumError> {
    let row = client
        .query_one(
            "UPDATE cord_forum_space
             SET last_seq = last_seq + 1, last_change = last_change + 1
             WHERE space_id = $1
             RETURNING last_seq, last_change",
            &[&numbering.space_id()],
        )
        .await?;
    Ok(CordForumPostNumbers {
        seq: row.get(0),
        changed_seq: row.get(1),
    })
}

/// Take the space's next change number, for a change to what's written, from
/// the counter `numbering` holds.
async fn query_cord_forum_next_change<C: GenericClient + ?Sized>(
    client: &C,
    numbering: &CordSpaceNumbering,
) -> Result<i64, CordForumError> {
    Ok(client
        .query_one(
            "UPDATE cord_forum_space SET last_change = last_change + 1
             WHERE space_id = $1
             RETURNING last_change",
            &[&numbering.space_id()],
        )
        .await?
        .get(0))
}

/// The post its author already wrote in the space under `nonce`, if any.
/// Called under the counter, so a write with this nonce before this one has
/// committed, and its post is seen.
async fn query_cord_forum_post_by_nonce<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    nonce: &str,
) -> Result<Option<CordForumPostRow>, CordForumError> {
    let sql = format!(
        "SELECT {} FROM cord_forum_post p
         WHERE p.space_id = $1 AND p.author_id = $2 AND p.nonce = $3",
        post_columns("p"),
    );
    let Some(row) = client
        .query_opt(&sql, &[&writer.space_id, &writer.actor_id, &nonce])
        .await?
    else {
        return Ok(None);
    };
    let mut post = decode_post_row(&row);
    query_cord_forum_mentions_fill(client, std::slice::from_mut(&mut post)).await?;
    Ok(Some(post))
}

/// The post `post_id` of the forum space `space_id`, unlocked.
///
/// # Errors
///
/// [`CordForumError::PostNotFound`] when the space holds no such post.
async fn query_cord_forum_post_get<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    post_id: Uuid,
) -> Result<CordForumPostRow, CordForumError> {
    let sql = format!(
        "SELECT {} FROM cord_forum_post p WHERE p.id = $1 AND p.space_id = $2",
        post_columns("p"),
    );
    client
        .query_opt(&sql, &[&post_id, &space_id])
        .await?
        .as_ref()
        .map(decode_post_row)
        .ok_or(CordForumError::PostNotFound)
}

/// The thread `thread_id` of the forum space `space_id`, unlocked, one with no
/// post left included.
///
/// # Errors
///
/// [`CordForumError::ThreadNotFound`] when the space holds no such thread.
async fn query_cord_forum_thread_get<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    thread_id: Uuid,
) -> Result<CordForumThreadRow, CordForumError> {
    let sql = format!(
        "SELECT {} FROM cord_forum_thread t
         JOIN cord_forum_post p ON p.thread_id = t.id AND p.parent_id IS NULL
         WHERE t.id = $1 AND t.space_id = $2",
        opened_thread_columns("p"),
    );
    client
        .query_opt(&sql, &[&thread_id, &space_id])
        .await?
        .as_ref()
        .map(decode_opened_thread_row)
        .ok_or(CordForumError::ThreadNotFound)
}

/// Refuse a thread with no post left (module doc §A thread with no post left).
fn require_live(thread: CordForumThreadRow) -> Result<CordForumThreadRow, CordForumError> {
    if thread.live_count == 0 {
        return Err(CordForumError::ThreadNotFound);
    }
    Ok(thread)
}

/// Refuse a reply or an edit in a locked thread by anyone but an owner or
/// steward (module doc §Pinned and locked).
const fn require_unlocked(
    thread: &CordForumThreadRow,
    role: CordRole,
) -> Result<(), CordForumError> {
    if thread.locked && !role.can_manage() {
        return Err(CordForumError::ThreadLocked);
    }
    Ok(())
}

/// Stamp the thread `thread_id` with the change `changed_seq`, setting `set`
/// too, and answer it whole. `set` is a list of assignments each ending in a
/// comma, whose `params` start at `$3`.
///
/// Every write to a post writes the post first, so the opening post joined
/// here is as that write left it.
async fn query_cord_forum_thread_touch<C: GenericClient + ?Sized>(
    client: &C,
    thread_id: Uuid,
    changed_seq: i64,
    set: &str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<CordForumThreadRow, CordForumError> {
    let sql = format!(
        "UPDATE cord_forum_thread t
         SET {set} changed_seq = $2
         FROM cord_forum_post p
         WHERE t.id = $1 AND p.thread_id = t.id AND p.parent_id IS NULL
         RETURNING {}",
        opened_thread_columns("p"),
    );
    let mut all: Vec<&(dyn ToSql + Sync)> = vec![&thread_id, &changed_seq];
    all.extend_from_slice(params);
    Ok(decode_opened_thread_row(
        &client.query_one(&sql, &all).await?,
    ))
}

/// Start a thread in its forum space, or hold it where approval is asked.
///
/// It writes the thread and its opening post, or holds the two (module doc
/// §Approval); or answers the thread its author already started there under
/// its nonce, or the hold that nonce already has, writing nothing (module doc
/// §The nonce).
///
/// The locks are the module doc's (§Locks).
///
/// # Errors
///
/// [`CordForumError::NonceTaken`] when the nonce names a reply, written or
/// held, [`CordForumError::NotApproved`] when it names a thread held and not
/// approved, [`CordForumError::Hold`] past the author's cap of held posts, the
/// gate's refusals, or a driver failure.
pub async fn query_cord_forum_thread_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumThreadDraft<'_>,
) -> Result<CordPostSent<CordForumThreadCreated>, CordForumError> {
    thread_create(client, draft, None).await
}

/// A thread create's one body: asking approval (`approving` of `None`), or
/// writing the hold `approving` names as its author
/// ([`query_cord_forum_hold_write`]).
async fn thread_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumThreadDraft<'_>,
    approving: Option<&CordHoldTaking>,
) -> Result<CordPostSent<CordForumThreadCreated>, CordForumError> {
    let CordForumThreadDraft {
        writer,
        title,
        body,
        nonce,
    } = *draft;
    let CordForumRoute {
        route, mentions, ..
    } = route_cord_forum_write(client, &writer, body).await?;
    let numbering = if let Some(taking) = approving {
        route.approved(client, &writer, taking).await?
    } else {
        if let Some(post) = query_cord_forum_post_by_nonce(client, &writer, nonce).await? {
            if post.parent_id.is_some() {
                return Err(CordForumError::NonceTaken);
            }
            let thread =
                query_cord_forum_thread_get(client, writer.space_id, post.thread_id).await?;
            return Ok(CordPostSent::Written(CordForumThreadCreated {
                thread,
                post,
                written: None,
            }));
        }
        if let Some(held) = held_by_nonce(client, &writer, nonce, false).await? {
            return Ok(held);
        }
        match route {
            CordSpaceRoute::Write(numbering) => numbering,
            CordSpaceRoute::Hold(holding) => {
                let hold = query_cord_hold_insert(
                    client,
                    holding.writer(),
                    &CordHoldDraft {
                        act: CordHoldAct::Create,
                        parent_id: None,
                        thread_id: None,
                        edits_id: None,
                        edits_revision: None,
                        title: Some(title),
                        body,
                        nonce: Some(nonce),
                        attachments: &[],
                    },
                )
                .await?;
                return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                    hold,
                    changed: true,
                })));
            }
        }
    };
    let CordForumPostNumbers { seq, changed_seq } =
        query_cord_forum_next_post(client, &numbering).await?;
    let sql = format!(
        "INSERT INTO cord_forum_thread (space_id, seq, activity_seq, changed_seq)
         VALUES ($1, $2, $2, $3)
         RETURNING {}",
        thread_columns("cord_forum_thread"),
    );
    let row = client
        .query_one(&sql, &[&writer.space_id, &seq, &changed_seq])
        .await?;
    // its opening post, written below, is the same author's, and holds the title
    let thread = decode_thread_row(&row, Some(writer.actor_id), title.to_owned());
    let sql = format!(
        "INSERT INTO cord_forum_post
             (space_id, thread_id, parent_id, depth, seq, author_id, title, body, nonce, changed_seq)
         VALUES ($1, $2, NULL, 0, $3, $4, $5, $6, $7, $8)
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
                &title,
                &body,
                &nonce,
                &changed_seq,
            ],
        )
        .await?;
    let mut post = decode_post_row(&row);
    query_cord_forum_mention_write(client, post.id, &mentions).await?;
    post.mentions = mentions;
    Ok(CordPostSent::Written(CordForumThreadCreated {
        thread,
        post,
        written: Some(numbering.audience),
    }))
}

/// The hold the writer keeps under `nonce` in the space, as a create of the
/// shape `reply` names answers it: none, the hold waiting again, or the
/// refusal of a nonce held for the other shape or held and not approved
/// (module doc §The nonce). Called under the counter, after the written posts'
/// lookup.
async fn held_by_nonce<C: GenericClient + ?Sized, W>(
    client: &C,
    writer: &CordSpaceWriter,
    nonce: &str,
    reply: bool,
) -> Result<Option<CordPostSent<W>>, CordForumError> {
    let Some(hold) =
        query_cord_hold_by_nonce(client, writer.space_id, writer.actor_id, nonce).await?
    else {
        return Ok(None);
    };
    if hold.parent_id.is_some() != reply {
        return Err(CordForumError::NonceTaken);
    }
    if !hold.is_open() {
        return Err(CordForumError::NotApproved);
    }
    Ok(Some(CordPostSent::Waiting(Box::new(CordPostHeld {
        hold,
        changed: false,
    }))))
}

/// Reply to a post in its forum space, or hold the reply where approval is
/// asked (module doc §Approval).
///
/// Or it answers the reply its author already wrote there under its nonce, or
/// the hold that nonce already has, writing nothing (module doc §The nonce).
///
/// A new reply is written below its parent and moves its thread's activity.
/// The reply's thread is its parent's, and its depth one past its parent's.
/// A deleted parent is answered like any other. The locks are the module doc's
/// (§Locks).
///
/// # Errors
///
/// [`CordForumError::PostNotFound`] when the space holds no such parent,
/// [`CordForumError::ThreadNotFound`] when its thread has no post left,
/// [`CordForumError::ThreadLocked`] when it's locked and the writer a plain
/// member, [`CordForumError::NonceTaken`] when the nonce names an opening post,
/// written or held, [`CordForumError::NotApproved`] when it names a reply held
/// and not approved, [`CordForumError::Hold`] past the author's cap of held
/// posts, the gate's refusals, or a driver failure.
pub async fn query_cord_forum_reply_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumReplyDraft<'_>,
) -> Result<CordPostSent<CordForumReplyCreated>, CordForumError> {
    reply_create(client, draft, None).await
}

/// A reply's one body: asking approval (`approving` of `None`), or writing
/// the hold `approving` names as its author.
async fn reply_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordForumReplyDraft<'_>,
    approving: Option<&CordHoldTaking>,
) -> Result<CordPostSent<CordForumReplyCreated>, CordForumError> {
    let CordForumReplyDraft {
        writer,
        parent_id,
        body,
        nonce,
    } = *draft;
    let CordForumRoute {
        route,
        role,
        mentions,
    } = route_cord_forum_write(client, &writer, body).await?;
    if approving.is_none() {
        if let Some(post) = query_cord_forum_post_by_nonce(client, &writer, nonce).await? {
            if post.parent_id.is_none() {
                return Err(CordForumError::NonceTaken);
            }
            return Ok(CordPostSent::Written(CordForumReplyCreated {
                post,
                written: None,
            }));
        }
        if let Some(held) = held_by_nonce(client, &writer, nonce, true).await? {
            return Ok(held);
        }
    }
    let parent = query_cord_forum_post_get(client, writer.space_id, parent_id).await?;
    let thread_id = parent.thread_id;
    let depth = parent.depth.saturating_add(1);
    let thread =
        require_live(query_cord_forum_thread_get(client, writer.space_id, thread_id).await?)?;
    require_unlocked(&thread, role)?;
    let numbering = match (approving, route) {
        (Some(taking), route) => route.approved(client, &writer, taking).await?,
        (None, CordSpaceRoute::Write(numbering)) => numbering,
        (None, CordSpaceRoute::Hold(holding)) => {
            let hold = query_cord_hold_insert(
                client,
                holding.writer(),
                &CordHoldDraft {
                    act: CordHoldAct::Create,
                    parent_id: Some(parent_id),
                    thread_id: Some(thread_id),
                    edits_id: None,
                    edits_revision: None,
                    title: None,
                    body,
                    nonce: Some(nonce),
                    attachments: &[],
                },
            )
            .await?;
            return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                hold,
                changed: true,
            })));
        }
    };
    let CordForumPostNumbers { seq, changed_seq } =
        query_cord_forum_next_post(client, &numbering).await?;
    let sql = format!(
        "INSERT INTO cord_forum_post
             (space_id, thread_id, parent_id, depth, seq, author_id, body, nonce, changed_seq)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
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
                &changed_seq,
            ],
        )
        .await?;
    let mut post = decode_post_row(&row);
    query_cord_forum_mention_write(client, post.id, &mentions).await?;
    post.mentions = mentions;
    // `NOW()` is the transaction's, the post's `created_at` too
    let thread = query_cord_forum_thread_touch(
        client,
        thread_id,
        changed_seq,
        "activity_seq = $3, activity_at = NOW(),
         reply_count = t.reply_count + 1, live_count = t.live_count + 1,",
        &[&seq],
    )
    .await?;
    Ok(CordPostSent::Written(CordForumReplyCreated {
        post,
        written: Some(CordForumReplyWritten {
            thread,
            audience: numbering.audience,
        }),
    }))
}

/// Edit the post `target` names as its author, or hold the edit where
/// approval is asked.
///
/// Its body becomes `body`, and, on an opening post, its title `title` when
/// given (module doc §Edits and deletes); or the new words are held (module
/// doc §Approval), the post standing as it is.
///
/// Both are validated ([`validate_cord_forum_post_body`],
/// [`validate_cord_forum_thread_title`]). What they replace is kept as a
/// revision, the post's `revision` bumped and `edited_at` stamped, its
/// mentions resolved afresh from `body` and replaced, and its held edit
/// dropped. Written, an edit that changes neither and reaches the same
/// mentions writes nothing; held, one that changes neither holds nothing
/// (module doc §Mentions). Either still drops the held edit.
///
/// # Errors
///
/// [`CordForumError::PostNotFound`] when the space holds no such post, or it's
/// deleted, [`CordForumError::PostForbidden`] for one the writer didn't write
/// (a purged author's included), [`CordForumError::ThreadLocked`] when its
/// thread is locked and the writer a plain member,
/// [`CordForumError::ReplyTitle`] for a title on a reply,
/// [`CordForumError::Hold`] past the author's cap of held posts, the gate's
/// refusals, or a driver failure.
pub async fn query_cord_forum_post_update<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordForumPostTarget,
    body: &str,
    title: Option<&str>,
) -> Result<CordPostSent<CordForumPostChanged>, CordForumError> {
    post_update(client, target, body, title, None).await
}

/// An edit's one body: asking approval (`approving` of `None`), or writing
/// the held edit `approving` names as its author.
async fn post_update<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordForumPostTarget,
    body: &str,
    title: Option<&str>,
    approving: Option<&CordHoldTaking>,
) -> Result<CordPostSent<CordForumPostChanged>, CordForumError> {
    let CordForumPostTarget { writer, post_id } = *target;
    let CordForumRoute {
        route,
        role,
        mentions,
    } = route_cord_forum_write(client, &writer, body).await?;
    let mut post = query_cord_forum_post_get(client, writer.space_id, post_id).await?;
    query_cord_forum_mentions_fill(client, std::slice::from_mut(&mut post)).await?;
    if post.deleted_at.is_some() {
        return Err(CordForumError::PostNotFound);
    }
    if post.author_id != Some(writer.actor_id) {
        return Err(CordForumError::PostForbidden);
    }
    let thread = query_cord_forum_thread_get(client, writer.space_id, post.thread_id).await?;
    require_unlocked(&thread, role)?;
    if title.is_some() && post.title.is_none() {
        return Err(CordForumError::ReplyTitle);
    }
    // an opening post keeps the title it has when none is given, a reply none
    let new_title = title.or(post.title.as_deref());
    // held, the words alone decide; written, the same words reaching a
    // different set of members is a change (module doc §Mentions)
    let words_unchanged = post.body == body && post.title.as_deref() == new_title;
    let unchanged = words_unchanged && post.mentions == mentions;
    let numbering = match (approving, route) {
        (Some(taking), route) => route.approved(client, &writer, taking).await?,
        (None, CordSpaceRoute::Write(numbering)) => numbering,
        (None, CordSpaceRoute::Hold(holding)) => {
            if words_unchanged {
                // back to what's written: nothing is left to approve, so an
                // edit of it waiting or refused is withdrawn
                let dropped_holds = query_cord_hold_edit_drop(client, post.id).await?;
                return Ok(CordPostSent::Written(CordForumPostChanged {
                    thread,
                    post,
                    written: None,
                    dropped_holds,
                }));
            }
            let (hold, changed) = query_cord_hold_edit_set(
                client,
                holding.writer(),
                CordHoldEdits {
                    id: post.id,
                    revision: post.revision,
                    thread_id: Some(post.thread_id),
                },
                title,
                body,
            )
            .await?;
            return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                hold,
                changed,
            })));
        }
    };
    // written, not held: a held edit of it can no longer be approved over
    // these words; an approval took its own already
    let dropped_holds = if approving.is_none() {
        query_cord_hold_edit_drop(client, post.id).await?
    } else {
        Vec::new()
    };
    if unchanged {
        return Ok(CordPostSent::Written(CordForumPostChanged {
            thread,
            post,
            written: None,
            dropped_holds,
        }));
    }
    // the rows it replaces, their accounts held first (module doc §Locks)
    query_cord_forum_mentioned_accounts_lock(client, post.id).await?;
    let changed_seq = query_cord_forum_next_change(client, &numbering).await?;
    client
        .execute(
            "INSERT INTO cord_forum_revision (post_id, revision, title, body)
             VALUES ($1, $2, $3, $4)",
            &[&post.id, &post.revision, &post.title, &post.body],
        )
        .await?;
    let sql = format!(
        "UPDATE cord_forum_post
         SET title = $2, body = $3, revision = revision + 1, edited_at = NOW(), changed_seq = $4
         WHERE id = $1
         RETURNING {}",
        post_columns("cord_forum_post"),
    );
    let row = client
        .query_one(&sql, &[&post.id, &new_title, &body, &changed_seq])
        .await?;
    let mut edited = decode_post_row(&row);
    query_cord_forum_mention_write(client, edited.id, &mentions).await?;
    edited.mentions = mentions;
    Ok(CordPostSent::Written(CordForumPostChanged {
        thread: query_cord_forum_thread_touch(client, post.thread_id, changed_seq, "", &[]).await?,
        post: edited,
        written: Some(numbering.audience),
        dropped_holds,
    }))
}

/// What approving a forum hold wrote: the thread and the post as the write
/// left them, and who their push may reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumHoldWritten {
    pub thread: CordForumThreadRow,
    pub post: CordForumPostRow,
    /// Who the push may reach; `None` for an edit that left the post as it
    /// was.
    pub audience: Option<CordPushAudience>,
}

/// Write the open forum hold `hold` as its author `writer` names: what
/// approving it does.
///
/// It goes through the ordinary thread create, reply, or edit, taking the hold
/// `taking` names as the last step before the write writes (module doc
/// §Approval).
///
/// The author's account and gate are the write's, so an author who has left
/// the cord, or can no longer see its space, is refused as their own write
/// would be, and the forum's rules are asked as of now: a reply or an edit in
/// a thread locked since is [`CordForumError::ThreadLocked`], a reply in a
/// thread with no post left [`CordForumError::ThreadNotFound`], an edit of a
/// post deleted since [`CordForumError::PostNotFound`]; a reply to a parent
/// deleted since is written, as any reply to it would be.
///
/// # Errors
///
/// The write's refusals as the author, [`CordForumError::Hold`] when the hold
/// is gone or changed, or a driver failure.
pub async fn query_cord_forum_hold_write<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    hold: &CordHoldRow,
    taking: &CordHoldTaking,
) -> Result<CordForumHoldWritten, CordForumError> {
    let not_written = || CordForumError::Hold(CordHoldError::NotFound);
    match (
        hold.act,
        hold.parent_id,
        hold.edits_id,
        hold.nonce.as_deref(),
    ) {
        (CordHoldAct::Create, None, _, Some(nonce)) => {
            let title = hold
                .title
                .as_deref()
                .ok_or_else(|| CellError::Decode("a held thread has no title".to_owned()))?;
            let created = thread_create(
                client,
                &CordForumThreadDraft {
                    writer: *writer,
                    title,
                    body: &hold.body,
                    nonce,
                },
                Some(taking),
            )
            .await?
            .written()
            .ok_or_else(not_written)?;
            Ok(CordForumHoldWritten {
                thread: created.thread,
                post: created.post,
                audience: created.written,
            })
        }
        (CordHoldAct::Create, Some(parent_id), _, Some(nonce)) => {
            let created = reply_create(
                client,
                &CordForumReplyDraft {
                    writer: *writer,
                    parent_id,
                    body: &hold.body,
                    nonce,
                },
                Some(taking),
            )
            .await?
            .written()
            .ok_or_else(not_written)?;
            let written = created.written.ok_or_else(not_written)?;
            Ok(CordForumHoldWritten {
                thread: written.thread,
                post: created.post,
                audience: Some(written.audience),
            })
        }
        (CordHoldAct::Edit, _, Some(post_id), _) => {
            let changed = post_update(
                client,
                &CordForumPostTarget {
                    writer: *writer,
                    post_id,
                },
                &hold.body,
                hold.title.as_deref(),
                Some(taking),
            )
            .await?
            .written()
            .ok_or_else(not_written)?;
            Ok(CordForumHoldWritten {
                thread: changed.thread,
                post: changed.post,
                audience: changed.written,
            })
        }
        _ => Err(CellError::Decode("a hold breaks its table's checks".to_owned()).into()),
    }
}

/// The title and body of the post `post_id` of the forum space `space_id`,
/// `None` once it's deleted or for no such post. A plain read, for a held
/// edit's comparison with what's written.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_post_written_words<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    post_id: Uuid,
) -> Result<Option<(Option<String>, String)>, CellError> {
    Ok(client
        .query_opt(
            "SELECT title, body FROM cord_forum_post
             WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL",
            &[&post_id, &space_id],
        )
        .await?
        .map(|row| (row.get(0), row.get(1))))
}

/// What each of `holds`, forum holds a reader may read, is about
/// ([`crate::cord_hold_queries`] §What a hold is about), in their order.
///
/// A held reply's or edit's thread's title, a held edit's post as it stands,
/// and the post a held reply answers. One read of `cord_forum_post` for the
/// whole batch, each post checked against its hold's space; a held thread
/// is about nothing written yet, and answers an empty context. A plain read.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_hold_contexts<C: GenericClient + ?Sized>(
    client: &C,
    holds: &[&CordHoldRow],
) -> Result<Vec<CordHoldContext>, CellError> {
    /// A post as a context reads it.
    struct Post {
        id: Uuid,
        space_id: Uuid,
        thread_id: Uuid,
        opens: bool,
        author_id: Option<Uuid>,
        title: Option<String>,
        body: String,
        deleted: bool,
    }
    let mut post_ids: Vec<Uuid> = Vec::new();
    let mut thread_ids: Vec<Uuid> = Vec::new();
    for hold in holds {
        post_ids.extend(hold.edits_id);
        if hold.act == CordHoldAct::Create {
            post_ids.extend(hold.parent_id);
        }
        thread_ids.extend(hold.thread_id);
    }
    if post_ids.is_empty() && thread_ids.is_empty() {
        return Ok(holds
            .iter()
            .map(|hold| CordHoldContext::new(hold.id))
            .collect());
    }
    let rows = client
        .query(
            "SELECT id, space_id, thread_id, parent_id, author_id, title, body,
                    deleted_at IS NOT NULL
             FROM cord_forum_post
             WHERE id = ANY($1) OR (thread_id = ANY($2) AND parent_id IS NULL)",
            &[&post_ids, &thread_ids],
        )
        .await?;
    let posts: Vec<Post> = rows
        .iter()
        .map(|row| Post {
            id: row.get(0),
            space_id: row.get(1),
            thread_id: row.get(2),
            opens: row.get::<_, Option<Uuid>>(3).is_none(),
            author_id: row.get(4),
            title: row.get(5),
            body: row.get(6),
            deleted: row.get(7),
        })
        .collect();
    let post_in = |space_id: Uuid, post_id: Uuid| {
        posts
            .iter()
            .find(|post| post.id == post_id && post.space_id == space_id)
    };
    Ok(holds
        .iter()
        .map(|hold| {
            let mut context = CordHoldContext::new(hold.id);
            // a deleted opening post's title is erased: the thread has none left
            context.thread_title = hold.thread_id.and_then(|thread_id| {
                posts
                    .iter()
                    .find(|post| {
                        post.opens && post.thread_id == thread_id && post.space_id == hold.space_id
                    })
                    .and_then(|post| post.title.clone())
                    .filter(|title| !title.is_empty())
            });
            // a delete drops its held edit, so the post stands while one waits
            context.replaces = hold
                .edits_id
                .and_then(|post_id| post_in(hold.space_id, post_id))
                .filter(|post| !post.deleted)
                .map(|post| CordHoldReplaces {
                    title: post.title.clone(),
                    body: post.body.clone(),
                    attachment_count: 0,
                });
            context.answers = match hold.act {
                CordHoldAct::Create => hold
                    .parent_id
                    .and_then(|parent_id| post_in(hold.space_id, parent_id))
                    .map(|post| CordHoldAnswers {
                        post_id: post.id,
                        author_id: post.author_id,
                        body: if post.deleted {
                            String::new()
                        } else {
                            post.body.clone()
                        },
                        deleted: post.deleted,
                    }),
                CordHoldAct::Edit => None,
            };
            context
        })
        .collect())
}

/// Whether the post `post_id` of the forum space `space_id` is its thread's
/// opening post, which alone carries a title: `None` when the space holds no
/// such post. A plain read.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_post_opens_thread<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    post_id: Uuid,
) -> Result<Option<bool>, CellError> {
    Ok(client
        .query_opt(
            "SELECT parent_id IS NULL FROM cord_forum_post WHERE id = $1 AND space_id = $2",
            &[&post_id, &space_id],
        )
        .await?
        .map(|row| row.get(0)))
}

/// Delete the post `target` names, and answer its tombstone (module doc §Edits
/// and deletes).
///
/// Its author may delete it; so may an owner or steward, by the tiers
/// `query_cord_may_moderate` weighs, as a chat delete does. Its body, its
/// title, its revisions, and its mentions are erased, `revision` bumped, `deleted_at`,
/// `deleted_by`, and `deleted_by_author` stamped, and its thread's `live_count`
/// lowered; nothing else of the thread moves. A post already deleted changes
/// nothing, for anyone who may delete it; anyone else is refused as for a live
/// one. A locked thread stops no delete.
///
/// # Errors
///
/// [`CordForumError::PostNotFound`] when the space holds no such post,
/// [`CordForumError::PostForbidden`] when the writer may not delete it, the
/// gate's refusals, or a driver failure.
pub async fn query_cord_forum_post_delete<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordForumPostTarget,
) -> Result<CordForumPostChanged, CordForumError> {
    let CordForumPostTarget { writer, post_id } = *target;
    let CordForumWrite { numbering, role } =
        lock_cord_forum_write(client, &writer, Some(post_id)).await?;
    let post = query_cord_forum_post_get(client, writer.space_id, post_id).await?;
    let by_author = post.author_id == Some(writer.actor_id);
    if !by_author && !query_cord_may_moderate(client, writer.cord_id, post.author_id, role).await? {
        return Err(CordForumError::PostForbidden);
    }
    if post.deleted_at.is_some() {
        return Ok(CordForumPostChanged {
            thread: query_cord_forum_thread_get(client, writer.space_id, post.thread_id).await?,
            post,
            written: None,
            dropped_holds: Vec::new(),
        });
    }
    // its mentions go with its words, their accounts held before anything is
    // written (module doc §Locks)
    query_cord_forum_mentioned_accounts_lock(client, post.id).await?;
    let changed_seq = query_cord_forum_next_change(client, &numbering).await?;
    // an edit of it held goes with its words (module doc §Approval)
    let dropped_holds = query_cord_hold_edit_drop(client, post.id).await?;
    client
        .execute(
            "DELETE FROM cord_forum_revision WHERE post_id = $1",
            &[&post.id],
        )
        .await?;
    client
        .execute(
            "DELETE FROM cord_forum_mention WHERE post_id = $1",
            &[&post.id],
        )
        .await?;
    let sql = format!(
        "UPDATE cord_forum_post
         SET body = '', title = CASE WHEN title IS NULL THEN NULL ELSE '' END,
             revision = revision + 1, deleted_at = NOW(), deleted_by = $2,
             deleted_by_author = $3, changed_seq = $4
         WHERE id = $1
         RETURNING {}",
        post_columns("cord_forum_post"),
    );
    let row = client
        .query_one(
            &sql,
            &[&post.id, &writer.actor_id, &by_author, &changed_seq],
        )
        .await?;
    Ok(CordForumPostChanged {
        thread: query_cord_forum_thread_touch(
            client,
            post.thread_id,
            changed_seq,
            "live_count = t.live_count - 1,",
            &[],
        )
        .await?,
        post: decode_post_row(&row),
        written: Some(numbering.audience),
        dropped_holds,
    })
}

/// Lock, `FOR KEY SHARE` in id order, the accounts of every actor the post
/// `post_id` mentions: an edit's and a delete's step under the counter,
/// before it replaces or drops the rows (module doc §Locks).
async fn query_cord_forum_mentioned_accounts_lock<C: GenericClient + ?Sized>(
    client: &C,
    post_id: Uuid,
) -> Result<(), CellError> {
    let rows = client
        .query(
            "SELECT DISTINCT a.account_id FROM cord_forum_mention m
             JOIN actor a ON a.id = m.actor_id
             WHERE m.post_id = $1",
            &[&post_id],
        )
        .await?;
    let account_ids: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    if account_ids.is_empty() {
        return Ok(());
    }
    client
        .query(
            "SELECT id FROM account WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
            &[&account_ids],
        )
        .await?;
    Ok(())
}

/// Pin, unpin, lock, or unlock the thread `flags` names, as an owner or
/// steward (module doc §Pinned and locked).
///
/// A flag already as asked isn't changed, and when neither is, nothing is
/// written.
///
/// # Errors
///
/// [`CordForumError::ThreadNotFound`] when the space holds no such thread, or
/// it has no post left, [`CordForumError::ThreadForbidden`] for a plain member,
/// the gate's refusals, or a driver failure.
pub async fn query_cord_forum_thread_update<C: GenericClient + ?Sized>(
    client: &C,
    flags: &CordForumThreadFlags,
) -> Result<CordForumThreadUpdated, CordForumError> {
    let CordForumThreadFlags {
        writer,
        thread_id,
        pinned,
        locked,
    } = *flags;
    let CordForumWrite { numbering, role } = lock_cord_forum_write(client, &writer, None).await?;
    let thread =
        require_live(query_cord_forum_thread_get(client, writer.space_id, thread_id).await?)?;
    if !role.can_manage() {
        return Err(CordForumError::ThreadForbidden);
    }
    let pinned = pinned.filter(|pinned| *pinned != thread.pinned);
    let locked = locked.filter(|locked| *locked != thread.locked);
    if pinned.is_none() && locked.is_none() {
        return Ok(CordForumThreadUpdated {
            thread,
            written: None,
        });
    }
    let changed_seq = query_cord_forum_next_change(client, &numbering).await?;
    let thread = query_cord_forum_thread_touch(
        client,
        thread_id,
        changed_seq,
        "pinned = COALESCE($3, t.pinned), locked = COALESCE($4, t.locked),",
        &[&pinned, &locked],
    )
    .await?;
    Ok(CordForumThreadUpdated {
        thread,
        written: Some(CordForumThreadFlagsWritten {
            pinned,
            locked,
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
    /// The space's newest change number as of the page (module doc §Change
    /// numbers).
    pub last_change: i64,
    /// What the reader has left to read in the page's threads, in their
    /// order; a thread with nothing unread has no entry.
    pub unread: Vec<CordForumThreadUnread>,
}

/// What a change list reads: what changed past `after_changed_seq`, in the
/// order it changed, at most `limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordForumChangePage {
    pub after_changed_seq: i64,
    /// At least 1 and at most the ordinary list's most; the caller bounds it.
    pub limit: usize,
}

/// The threads `rest` picks ([`threads_lateral`]) of the space `$1`, its
/// counter's `last_change` read in the same statement, and what the reader
/// `actor_id` has left to read in them: every thread list's one body.
///
/// `rest` takes one row past `limit` as its `$2`, and orders the threads by
/// `order`, as the statement then does.
async fn query_cord_forum_threads<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
    limit: usize,
    params: &[&(dyn ToSql + Sync)],
    rest: &str,
    order: &str,
) -> Result<CordForumThreads, CordForumError> {
    // the number comes from the page's own statement: read in one after it, a
    // change committed in between would be at or below the number and not on
    // the page, and a reader going on from there would never see it
    let sql = format!(
        "SELECT {}, s.last_change FROM cord_forum_space s
         {}
         WHERE s.space_id = $1
         ORDER BY {order}",
        opened_thread_columns("t"),
        threads_lateral(&format!("{rest} ORDER BY {order} LIMIT $2")),
    );
    let rows = client.query(&sql, params).await?;
    // the space's delete took its counter since the gate's read
    let last_change = rows
        .first()
        .ok_or(CordForumError::SpaceNotFound)?
        .get(OPENED_THREAD_COLUMNS);
    let has_more = rows.len() > limit;
    let threads: Vec<CordForumThreadRow> = rows
        .iter()
        .filter(|row| has_thread(row))
        .take(limit)
        .map(decode_opened_thread_row)
        .collect();
    let thread_ids: Vec<Uuid> = threads.iter().map(|thread| thread.id).collect();
    let unread = query_cord_forum_threads_unread(client, actor_id, &thread_ids).await?;
    Ok(CordForumThreads {
        threads,
        has_more,
        last_change,
        unread,
    })
}

/// One row past `limit`, which tells whether there's more.
fn one_past(limit: usize) -> i64 {
    i64::try_from(limit.saturating_add(1)).unwrap_or(i64::MAX)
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
    let limit = one_past(page.limit);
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
    query_cord_forum_threads(
        client,
        actor_id,
        page.limit,
        &params,
        &format!("WHERE t.space_id = $1 AND t.live_count > 0{bound}"),
        order,
    )
    .await
}

/// The threads of the forum space `space_id` of the cord `cord_id` that
/// changed past a change number, themselves or any of their posts.
///
/// As the actor `actor_id` reads them: [`CordForumChangePage`] says which. A
/// thread with no post left is among them, so a reader lets it go. Through the
/// gate; no lock.
///
/// # Errors
///
/// [`CordForumError`] naming the refusal, or a driver failure.
pub async fn query_cord_forum_thread_change_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    page: CordForumChangePage,
) -> Result<CordForumThreads, CordForumError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Forum).await?;
    query_cord_forum_threads(
        client,
        actor_id,
        page.limit,
        &[&space_id, &one_past(page.limit), &page.after_changed_seq],
        "WHERE t.space_id = $1 AND t.changed_seq > $3",
        "t.changed_seq",
    )
    .await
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

/// A thread and a page of its posts.
///
/// Read in one statement, so the thread's `reply_count` and activity count
/// every reply the page holds. A post list's are the oldest first, a change
/// list's in the order they changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordForumPosts {
    pub thread: CordForumThreadRow,
    pub posts: Vec<CordForumPostRow>,
    /// Whether more posts lie past the last one.
    pub has_more: bool,
    /// The space's newest change number as of the page (module doc §Change
    /// numbers).
    pub last_change: i64,
    /// The `seq`s of the page's posts unread to the reader, the lowest first.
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
    query_cord_forum_thread_posts(
        client,
        &CordForumPostsRead {
            space_id,
            thread_id,
            actor_id,
            limit: page.limit,
            past: page.after_seq.unwrap_or(0),
            column: "seq",
        },
    )
    .await
}

/// The thread `thread_id` of the forum space `space_id` of the cord `cord_id`
/// and those of its posts that changed past a change number.
///
/// As the actor `actor_id` reads them: [`CordForumChangePage`] says which. A
/// deleted post is among them, as its tombstone, and a reply may come before a
/// parent that changed after it. Through the gate; no lock.
///
/// # Errors
///
/// As [`query_cord_forum_post_list`].
pub async fn query_cord_forum_post_change_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    thread_id: Uuid,
    actor_id: Uuid,
    page: CordForumChangePage,
) -> Result<CordForumPosts, CordForumError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Forum).await?;
    query_cord_forum_thread_posts(
        client,
        &CordForumPostsRead {
            space_id,
            thread_id,
            actor_id,
            limit: page.limit,
            past: page.after_changed_seq,
            column: "changed_seq",
        },
    )
    .await
}

/// Which posts of a thread [`query_cord_forum_thread_posts`] reads.
struct CordForumPostsRead {
    space_id: Uuid,
    thread_id: Uuid,
    actor_id: Uuid,
    limit: usize,
    /// Only posts whose `column` is past it.
    past: i64,
    /// The number the page reads by, `seq` or `changed_seq`.
    column: &'static str,
}

/// A thread and a page of its posts, past the gate: both post lists' one body.
///
/// One statement, so the thread's counts, its activity, and the change number
/// are of the same snapshot as its posts. A thread with no post past the
/// cursor reads as one row with the post's columns null, as no such thread
/// does with the thread's. The posts' mentions are read in one more statement
/// (module doc §The lists).
async fn query_cord_forum_thread_posts<C: GenericClient + ?Sized>(
    client: &C,
    read: &CordForumPostsRead,
) -> Result<CordForumPosts, CordForumError> {
    let column = read.column;
    let sql = format!(
        "SELECT {}, s.last_change, {}, {} FROM cord_forum_space s
         {}
         LEFT JOIN LATERAL (
             SELECT {} FROM cord_forum_post p
             WHERE p.thread_id = t.id AND p.{column} > $3
             ORDER BY p.{column}
             LIMIT $4
         ) p ON true
         WHERE s.space_id = $2
         ORDER BY p.{column}",
        opened_thread_columns("t"),
        post_columns("p"),
        cord_forum_unread_sql("$5", "$2", "$1"),
        threads_lateral("WHERE t.id = $1 AND t.space_id = $2 AND t.live_count > 0"),
        CORD_FORUM_POST_COLUMNS.join(", "),
    );
    let rows = client
        .query(
            &sql,
            &[
                &read.thread_id,
                &read.space_id,
                &read.past,
                &one_past(read.limit),
                &read.actor_id,
            ],
        )
        .await?;
    // the space's delete took its counter since the gate's read
    let first = rows.first().ok_or(CordForumError::SpaceNotFound)?;
    if !has_thread(first) {
        return Err(CordForumError::ThreadNotFound);
    }
    let thread = decode_opened_thread_row(first);
    let last_change = first.get(OPENED_THREAD_COLUMNS);
    let base = OPENED_THREAD_COLUMNS + 1;
    let id_at = base + col!(CORD_FORUM_POST_COLUMNS, "id");
    let unread_at = base + CORD_FORUM_POST_COLUMNS.len();
    let has_post = |row: &&Row| row.get::<_, Option<Uuid>>(id_at).is_some();
    let has_more = rows.iter().filter(has_post).count() > read.limit;
    let mut posts = Vec::new();
    let mut unread = Vec::new();
    for row in rows.iter().filter(has_post).take(read.limit) {
        let post = decode_post_row_at(row, base);
        if row.get(unread_at) {
            unread.push(post.seq);
        }
        posts.push(post);
    }
    unread.sort_unstable();
    query_cord_forum_mentions_fill(client, &mut posts).await?;
    Ok(CordForumPosts {
        thread,
        posts,
        has_more,
        last_change,
        unread,
    })
}
