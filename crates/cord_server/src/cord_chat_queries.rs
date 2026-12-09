//! Queries for chat spaces and their messages, over the `cord_chat`
//! namespace's tables ([`crate::migrations::CORD_CHAT_SCHEMA`]).
//!
//! A chat space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Chat`], with a counter row in `cord_chat_space` made in
//! the transaction that creates it ([`query_cord_chat_space_create`]) and
//! dropped in the one that deletes it ([`query_cord_chat_space_delete`]);
//! a deleted chat space keeps its messages but loses its counter. Its
//! messages are rows of `cord_chat_message`, each with its place in the
//! space, `seq`, taken from the counter: strictly increasing in commit
//! order, with no gap a committed message leaves, so a reader pages by it
//! and a reader catching up asks for what's after the last one it has.
//!
//! **Who sees a chat space.** Every read and write of a space's messages
//! and read markers goes through one of a gate pair over one membership
//! read, `query_cord_chat_member` (a live member of the cord,
//! `query_cord_member_role`, read afresh): [`query_cord_chat_space_for_member`]
//! for one named space, a live chat space of that cord, and
//! [`query_cord_chat_spaces_for_member`] for every live chat space of the
//! cord. Anyone outside the cord is [`CordChatError::CordNotFound`], before
//! any space is looked up (the IDOR mask); a member naming a space that
//! isn't a live chat space of the cord (missing, deleted, another cord's, or
//! another kind's) is [`CordChatError::SpaceNotFound`]. Per-space
//! visibility, a space open to a chosen few, will narrow the pair, and only
//! the pair.
//!
//! **Read state.** Each actor's read marker in a chat space
//! ([`crate::cord_read_marker_queries`]) is the `seq` they've read through,
//! private to them. Setting it ([`query_cord_chat_read_set`]) only moves it
//! forward, and never past the space's newest message, so a client can't
//! mark unwritten messages read. What's unread
//! ([`query_cord_chat_unread_list`]) is the messages past the marker that
//! someone else wrote and nobody deleted, counted up to
//! [`CORD_CHAT_UNREAD_COUNT_MAX`]. "Someone else" is another actor than the
//! reader's, as the marker is the reader actor's. A deleted space keeps its
//! markers with its messages, and a member who leaves keeps theirs; neither
//! is read again unless the member and the space are both live.
//!
//! **The nonce.** Each message carries the client's `nonce`, an opaque key
//! the author's client mints per message it sends, unique per author and
//! space: a create naming a nonce its author already used in the space
//! answers that message, writing nothing (whatever body it carries), so a
//! send retried after a lost answer posts once, and a reader catching up
//! can tell its own message by it. A purge nulls the author, after which no
//! one can repeat their nonce; rows with a null author never collide.
//!
//! **Locks.** A message create takes no cord lock and adds nothing to the
//! membership changes' order (`cord_member_queries`): it takes the author's
//! account row `FOR KEY SHARE`, then reads the gate, then locks the space's
//! counter row (`FOR NO KEY UPDATE`), which only a create and a space delete
//! lock, then looks for the nonce, then bumps the counter and inserts. The
//! counter's lock makes the nonce's lookup exact: two creates in one space
//! run one at a time from it, so a repeat sees the first's message once that
//! commits, and a repeat takes no number, leaving no gap. The account row
//! comes first because the spine's purge holds it `FOR UPDATE` before it
//! deletes the account's actors (the spine's contract in
//! `fuz_auth::account_queries`): a purge
//! that commits first is waited out, and the gate then finds no member,
//! while a create that holds the row first makes the purge wait until it
//! commits, after which the purge's cascade nulls the new message's
//! `author_id` like the rest. `FOR KEY SHARE` conflicts with nothing else
//! the spine takes on the row, so a create never waits on a login or a soft
//! delete. Two creates in one space run one at a time from the counter's
//! update to commit; creates in different spaces don't meet.
//!
//! A space delete drops the counter row in its transaction, after locking
//! the space's cell (`FOR NO KEY UPDATE`, which the message insert's
//! foreign-key `KEY SHARE` on the cell doesn't conflict with, so a create
//! never waits on the delete holding anything it needs). A create that
//! reached the counter first makes the delete wait, and its message lands
//! before the delete; one that reaches it after the delete commits finds no
//! counter row and is [`CordChatError::SpaceNotFound`], even if its gate
//! read saw the space live. So no message commits into a space after its
//! delete.
//!
//! A membership change that commits before the gate's read is honored. One
//! that commits after it doesn't stop the message, which may still commit
//! after the change (a remove, ban, or role change takes no lock a create
//! holds): the two serialize as the message first, since neither reads what
//! the other writes.
//!
//! The list reads with no lock, under the same gate.
//!
//! A read set takes the reader's account row `FOR KEY SHARE` first, as a
//! create does, then reads the gate, then reads the counter with no lock
//! and upserts the marker, whose row only the reader's own sets lock: it
//! adds no edge. A set racing a space delete may land its marker beside the
//! deleted space's messages, where markers stay anyway. The unread list
//! reads with no lock.
//!
//! A join ([`query_cord_chat_read_all`], from an invite accept, which holds
//! the cord's row lock and has just granted the joiner their role) reads
//! the cord's live chat spaces and their counters with no lock and upserts
//! the joiner's markers. Its inserts take foreign-key `KEY SHARE` locks on
//! the joiner's actor row, which the grant's insert already holds, and on
//! each space's cell, which a space delete's `FOR NO KEY UPDATE` doesn't
//! conflict with; the marker rows it may update are the joiner's own. So it
//! adds no edge: a space create waits on the cord's lock and starts the
//! joiner at `0`, a delete that commits first leaves its space out (a later
//! one finds the marker beside its messages, where markers stay), and
//! messages that commit after the insert's snapshot land past the marker,
//! unread, which is what they are to the joiner.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_member_queries::query_cord_member_role;
use crate::cord_read_marker_queries::query_cord_read_marker_advance;
use crate::cord_space_queries::{
    CORD_SPACE_CELL_KIND, CordKindMounts, CordSpaceKind, CordSpaceRow, LIVE_SPACES_OF_CORD,
    query_cord_space_get, query_cord_spaces,
};
use crate::cord_text::{cord_text_is_blank, cord_text_length, cord_text_trim};

/// The longest message body, in code points after trimming
/// (`crate::cord_text`). The TS twin is `CORD_CHAT_MESSAGE_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_CHAT_MESSAGE_MAX: usize = 4000;

/// How many messages `cord_chat_message_list` answers when the caller names
/// no `limit`. The TS twin is `CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT`.
pub const CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT: usize = 50;

/// The most messages one `cord_chat_message_list` answers. The TS twin is
/// `CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`.
pub const CORD_CHAT_MESSAGE_LIST_LIMIT_MAX: usize = 200;

/// The most unread messages `cord_chat_unread_list` counts in one space;
/// past it, a count reads as this many. The TS twin is
/// `CORD_CHAT_UNREAD_COUNT_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_UNREAD_COUNT_MAX: usize = 100;

/// `cord_chat_space`'s columns.
pub const CORD_CHAT_SPACE_COLUMNS: [&str; 2] = ["space_id", "last_seq"];

/// `cord_chat_message`'s columns, every read's projection
/// (`message_columns`), decoded by name ([`col!`]).
pub const CORD_CHAT_MESSAGE_COLUMNS: [&str; 10] = [
    "id",
    "space_id",
    "seq",
    "author_id",
    "body",
    "created_at",
    "edited_at",
    "deleted_at",
    "deleted_by",
    "nonce",
];

/// The longest message nonce, in characters. The TS twin is
/// `CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX: usize = 64;

/// A message, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageRow {
    pub id: Uuid,
    pub space_id: Uuid,
    /// Its place in the space, from `1`.
    pub seq: i64,
    /// The actor who wrote it; `None` once that actor is purged.
    pub author_id: Option<Uuid>,
    /// Empty once the message is deleted.
    pub body: String,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    /// Who deleted it; `None` while it isn't deleted, or once that actor is
    /// purged. Never on the wire.
    pub deleted_by: Option<Uuid>,
    /// The author's client's key for it, unique per author and space (module
    /// doc); a message written before nonces existed has a random one.
    pub nonce: String,
}

/// A message create's outcome: the message, and whether this create wrote
/// it, or found it already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageCreated {
    pub message: CordChatMessageRow,
    pub created: bool,
}

/// Whether `nonce` is a message nonce.
///
/// 1 to [`CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX`] ASCII letters, digits, `-`,
/// and `_`, as a UUID or a base64url token is. The TS twin is
/// `CordChatMessageNonce` in `cord_action_specs.ts`.
#[must_use]
pub fn is_cord_chat_message_nonce(nonce: &str) -> bool {
    (1..=CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Why a message body was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CordChatBodyError {
    /// It's empty, or only white space and invisible characters.
    #[error("a message needs something to show")]
    Blank,
    /// It's over [`CORD_CHAT_MESSAGE_MAX`] code points once trimmed.
    #[error("a message must be at most {CORD_CHAT_MESSAGE_MAX} characters")]
    TooLong,
}

/// Validate and normalize a message body.
///
/// In this order: trimmed ([`cord_text_trim`]), then not blank
/// ([`cord_text_is_blank`]), then at most [`CORD_CHAT_MESSAGE_MAX`] code
/// points. The TS twin is `CordChatMessageBody` in `cord_action_specs.ts`.
///
/// U+0000, which a text column can't store, never gets here: the spine's
/// dispatcher refuses it anywhere in a request's params (`params_nul`).
///
/// # Errors
///
/// [`CordChatBodyError`] naming the first rule the body breaks.
pub fn validate_cord_chat_message_body(body: &str) -> Result<String, CordChatBodyError> {
    let body = cord_text_trim(body);
    if cord_text_is_blank(body) {
        return Err(CordChatBodyError::Blank);
    }
    if cord_text_length(body) > CORD_CHAT_MESSAGE_MAX {
        return Err(CordChatBodyError::TooLong);
    }
    Ok(body.to_owned())
}

/// Why a chat read or write was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordChatError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// No live chat space under the cord has that id.
    #[error("no such chat space in the cord")]
    SpaceNotFound,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

impl From<fuz_db::tokio_postgres::Error> for CordChatError {
    fn from(e: fuz_db::tokio_postgres::Error) -> Self {
        Self::Db(CellError::Db(e))
    }
}

/// Which messages a list reads: those after `after_seq`, oldest first, when
/// it's given, else the newest first; either way only those before
/// `before_seq` when it's given, and at most `limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordChatMessagePage {
    pub before_seq: Option<i64>,
    pub after_seq: Option<i64>,
    /// At least 1 and at most [`CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`]; the
    /// caller bounds it.
    pub limit: usize,
}

/// A page of messages, in the page's order ([`CordChatMessagePage`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessages {
    pub messages: Vec<CordChatMessageRow>,
    /// Whether more messages lie past the last one, in the page's direction
    /// (and before `before_seq`, when given).
    pub has_more: bool,
}

/// The [`CORD_CHAT_MESSAGE_COLUMNS`] projection over the row aliased
/// `alias`.
fn message_columns(alias: &str) -> String {
    qualify_columns(
        &CORD_CHAT_MESSAGE_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_CHAT_MESSAGE_COLUMNS,
            &["created_at", "edited_at", "deleted_at"],
            alias,
        ),
    )
}

/// Decode a [`message_columns`] row.
fn decode_message_row(row: &Row) -> CordChatMessageRow {
    CordChatMessageRow {
        id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "id")),
        space_id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "space_id")),
        seq: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "seq")),
        author_id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "author_id")),
        body: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "body")),
        created_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "created_at")),
        edited_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "edited_at")),
        deleted_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "deleted_at")),
        deleted_by: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "deleted_by")),
        nonce: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "nonce")),
    }
}

/// Make the counter row of the new chat space `space_id`, in the
/// transaction that creates the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_space_create<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "INSERT INTO cord_chat_space (space_id) VALUES ($1)",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Drop the counter row of the chat space `space_id`, in the transaction
/// that deletes the space.
///
/// A create waiting at the counter is ordered before the delete, and one
/// after it finds no counter (module doc §Locks). The messages stay.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_chat_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Require that the actor `actor_id` is a live member of the cord `cord_id`
/// now: the membership read both gates share (module doc).
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
async fn query_cord_chat_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CordChatError> {
    if query_cord_member_role(client, cord_id, actor_id)
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    Ok(())
}

/// The chat space `space_id` of the cord `cord_id`, when the actor
/// `actor_id` may see it now: the gate of every read and write that names a
/// space (module doc).
///
/// The actor's role is read afresh (`query_cord_chat_member`: a live
/// grant on a live actor of a live account), then the space: a live space of
/// the cord of kind [`CordSpaceKind::Chat`]. A plain read with no lock.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord,
/// [`CordChatError::SpaceNotFound`] when it holds no such chat space, or a
/// driver failure.
pub async fn query_cord_chat_space_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<CordSpaceRow, CordChatError> {
    query_cord_chat_member(client, cord_id, actor_id).await?;
    query_cord_space_get(client, cord_id, space_id, CordKindMounts::ALL)
        .await?
        .filter(|space| space.kind == CordSpaceKind::Chat)
        .ok_or(CordChatError::SpaceNotFound)
}

/// The live chat spaces of the cord `cord_id` the actor `actor_id` may see
/// now, oldest first.
///
/// The gate of every read across a cord's chat spaces, the sibling of
/// [`query_cord_chat_space_for_member`] (module doc). A plain read with no
/// lock.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
pub async fn query_cord_chat_spaces_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Vec<CordSpaceRow>, CordChatError> {
    query_cord_chat_member(client, cord_id, actor_id).await?;
    let mut spaces = query_cord_spaces(client, cord_id, CordKindMounts::ALL).await?;
    spaces.retain(|space| space.kind == CordSpaceKind::Chat);
    Ok(spaces)
}

/// What a message create writes: its place, its author, its text, and its
/// nonce.
#[derive(Debug, Clone, Copy)]
pub struct CordChatMessageDraft<'a> {
    pub cord_id: Uuid,
    pub space_id: Uuid,
    /// The writing actor.
    pub author_id: Uuid,
    /// The writing actor's account.
    pub author_account_id: Uuid,
    /// Validated ([`validate_cord_chat_message_body`]).
    pub body: &'a str,
    /// Validated ([`is_cord_chat_message_nonce`]).
    pub nonce: &'a str,
}

/// Write `draft`'s message to its chat space, returning it, or answer the
/// message its author already wrote there under its nonce, writing nothing
/// (module doc).
///
/// The locks are the module doc's: the author's account row, then the
/// space's counter.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_message_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordChatMessageDraft<'_>,
) -> Result<CordChatMessageCreated, CordChatError> {
    let CordChatMessageDraft {
        cord_id,
        space_id,
        author_id,
        author_account_id,
        body,
        nonce,
    } = *draft;
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&author_account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    query_cord_chat_space_for_member(client, cord_id, space_id, author_id).await?;
    // a live chat space has its counter; a delete that committed since the
    // gate's read took it away
    if client
        .query_opt(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR NO KEY UPDATE",
            &[&space_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::SpaceNotFound);
    }
    // under the counter's lock, a create with this nonce before this one has
    // committed, so its message is seen here
    let sql = format!(
        "SELECT {} FROM cord_chat_message m
         WHERE m.space_id = $1 AND m.author_id = $2 AND m.nonce = $3",
        message_columns("m"),
    );
    if let Some(row) = client
        .query_opt(&sql, &[&space_id, &author_id, &nonce])
        .await?
    {
        return Ok(CordChatMessageCreated {
            message: decode_message_row(&row),
            created: false,
        });
    }
    let counter = client
        .query_one(
            "UPDATE cord_chat_space SET last_seq = last_seq + 1
             WHERE space_id = $1
             RETURNING last_seq",
            &[&space_id],
        )
        .await?;
    let seq: i64 = counter.get(0);
    let sql = format!(
        "INSERT INTO cord_chat_message (space_id, seq, author_id, body, nonce)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING {}",
        message_columns("cord_chat_message"),
    );
    let row = client
        .query_one(&sql, &[&space_id, &seq, &author_id, &body, &nonce])
        .await?;
    Ok(CordChatMessageCreated {
        message: decode_message_row(&row),
        created: true,
    })
}

/// A page of the messages in the chat space `space_id` of the cord
/// `cord_id`, as the actor `actor_id` reads it: [`CordChatMessagePage`]
/// says which. Through the gate ([`query_cord_chat_space_for_member`]); no
/// lock.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_message_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    page: CordChatMessagePage,
) -> Result<CordChatMessages, CordChatError> {
    query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
    // one row past the limit tells whether there's more
    let limit = i64::try_from(page.limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut params: Vec<&(dyn fuz_db::tokio_postgres::types::ToSql + Sync)> =
        vec![&space_id, &limit];
    let mut bounds = Vec::new();
    if let Some(before_seq) = &page.before_seq {
        params.push(before_seq);
        bounds.push(format!(" AND m.seq < ${}", params.len()));
    }
    if let Some(after_seq) = &page.after_seq {
        params.push(after_seq);
        bounds.push(format!(" AND m.seq > ${}", params.len()));
    }
    let bounds = bounds.concat();
    let order = if page.after_seq.is_some() {
        "ASC"
    } else {
        "DESC"
    };
    let sql = format!(
        "SELECT {cols} FROM cord_chat_message m
         WHERE m.space_id = $1{bounds}
         ORDER BY m.seq {order}
         LIMIT $2",
        cols = message_columns("m"),
    );
    let rows = client.query(&sql, &params).await?;
    let has_more = rows.len() > page.limit;
    let messages = rows
        .iter()
        .take(page.limit)
        .map(decode_message_row)
        .collect();
    Ok(CordChatMessages { messages, has_more })
}

/// What a reader has read in one chat space, and what's left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordChatUnread {
    pub space_id: Uuid,
    /// The `seq` of the space's newest message, `0` before the first.
    pub last_seq: i64,
    /// The reader's marker, `0` when they have none.
    pub read_seq: i64,
    /// The messages past `read_seq` that another actor wrote and nobody
    /// deleted, at most [`CORD_CHAT_UNREAD_COUNT_MAX`].
    pub unread: i64,
}

/// Move the actor `actor_id`'s read marker in the chat space `space_id` of
/// the cord `cord_id` up to `seq`, and answer the marker as stored.
///
/// `seq` is first bounded by the space's newest message, so a marker never
/// runs ahead of what's written; a marker already past it stays. Through the
/// gate ([`query_cord_chat_space_for_member`]); the locks are the module
/// doc's: the reader's account row, then the marker's.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_read_set<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    account_id: Uuid,
    seq: i64,
) -> Result<i64, CordChatError> {
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
    // a delete that committed since the gate's read took the counter away
    let Some(counter) = client
        .query_opt(
            "SELECT last_seq FROM cord_chat_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?
    else {
        return Err(CordChatError::SpaceNotFound);
    };
    let last_seq: i64 = counter.get(0);
    Ok(query_cord_read_marker_advance(client, actor_id, space_id, seq.min(last_seq)).await?)
}

/// Move the actor `actor_id`'s read marker in every live chat space of the
/// cord `cord_id` up to its newest message, in one statement.
///
/// The accept that brings them into the cord calls it once their grant lands
/// (`crate::cord_kinds::CordKinds::member_joined_rows`), so a newcomer
/// starts with nothing unread, and a former member coming back is moved
/// forward past what was written while they were away. A space with no
/// messages yet gets no row, which reads the same.
///
/// No gate: the caller has just made the actor a member, in its own
/// transaction. The locks are the module doc's (§Locks, a join).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_read_all<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CellError> {
    let sql = format!(
        "INSERT INTO cord_read_marker (actor_id, space_id, seq)
         SELECT $3, s.space_id, s.last_seq
         FROM cord_chat_space s JOIN cell c ON c.id = s.space_id
         WHERE {LIVE_SPACES_OF_CORD} AND s.last_seq > 0
         ON CONFLICT (actor_id, space_id)
         DO UPDATE SET seq = GREATEST(cord_read_marker.seq, EXCLUDED.seq)"
    );
    client
        .execute(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &actor_id])
        .await?;
    Ok(())
}

/// What the actor `actor_id` has left to read in each live chat space of
/// the cord `cord_id` they may see, in the spaces' order (oldest first).
///
/// Through the gate ([`query_cord_chat_spaces_for_member`]); no lock. A
/// space deleted between the gate's read and the count's is left out.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
pub async fn query_cord_chat_unread_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Vec<CordChatUnread>, CordChatError> {
    let spaces = query_cord_chat_spaces_for_member(client, cord_id, actor_id).await?;
    if spaces.is_empty() {
        return Ok(Vec::new());
    }
    let space_ids: Vec<Uuid> = spaces.iter().map(|space| space.id).collect();
    let cap = i64::try_from(CORD_CHAT_UNREAD_COUNT_MAX).unwrap_or(i64::MAX);
    // each space's count stops at the cap's worth of matching rows, in
    // `seq` order over the space's unique index; the reader's own and
    // deleted messages past the marker are scanned past, not counted
    let rows = client
        .query(
            "SELECT s.space_id, s.last_seq, COALESCE(r.seq, 0) AS read_seq,
                COUNT(u.seq) AS unread
             FROM cord_chat_space s
             LEFT JOIN cord_read_marker r ON r.space_id = s.space_id AND r.actor_id = $2
             LEFT JOIN LATERAL (
                 SELECT m.seq FROM cord_chat_message m
                 WHERE m.space_id = s.space_id AND m.seq > COALESCE(r.seq, 0)
                   AND m.deleted_at IS NULL
                   AND m.author_id IS DISTINCT FROM $2
                 ORDER BY m.seq
                 LIMIT $3
             ) u ON true
             WHERE s.space_id = ANY($1)
             GROUP BY s.space_id, s.last_seq, r.seq",
            &[&space_ids, &actor_id, &cap],
        )
        .await?;
    let mut unread: Vec<CordChatUnread> = rows
        .iter()
        .map(|row| CordChatUnread {
            space_id: row.get(0),
            last_seq: row.get(1),
            read_seq: row.get(2),
            unread: row.get(3),
        })
        .collect();
    unread.sort_by_key(|u| space_ids.iter().position(|id| *id == u.space_id));
    Ok(unread)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Bodies and what [`validate_cord_chat_message_body`] makes of each:
    /// the body it keeps, or `None` when it refuses. The TS twin's test reads
    /// this table out of this file and holds `CordChatMessageBody` to it, so
    /// keep each entry one `(input, Some(kept))` or `(input, None)` of plain
    /// string literals.
    const BODY_CASES: &[(&str, Option<&str>)] = &[
        ("hello", Some("hello")),
        ("  hello there\n", Some("hello there")),
        (
            "\u{FEFF}line one\n\nline two\u{85}",
            Some("line one\n\nline two"),
        ),
        ("\u{3000}\u{2028}hi\u{205F}\t", Some("hi")),
        ("\u{200B}hi", Some("\u{200B}hi")),
        ("hi\u{200B}", Some("hi\u{200B}")),
        ("👩\u{200D}👩\u{200D}👧", Some("👩\u{200D}👩\u{200D}👧")),
        ("\u{0600}", Some("\u{0600}")),
        ("a \"quoted\" \\ word", Some("a \"quoted\" \\ word")),
        ("", None),
        ("   ", None),
        ("\n\t\r", None),
        ("\u{200B}\u{3000}\u{AD}", None),
        ("\u{FE0F}\u{200D}", None),
        ("\u{E0001}\u{2060}\u{180E}", None),
        ("\u{FEFF}", None),
        ("\u{85}\u{115F}", None),
    ];

    #[test]
    fn every_body_case_holds() {
        for (body, kept) in BODY_CASES {
            assert_eq!(
                validate_cord_chat_message_body(body).ok().as_deref(),
                *kept,
                "{body:?}"
            );
        }
    }

    #[test]
    fn a_blank_body_is_refused_as_blank() {
        for (body, _) in BODY_CASES.iter().filter(|(_, kept)| kept.is_none()) {
            assert_eq!(
                validate_cord_chat_message_body(body),
                Err(CordChatBodyError::Blank),
                "{body:?}"
            );
        }
    }

    #[test]
    fn a_nonce_is_a_short_url_safe_token() {
        for nonce in [
            "a",
            "01234567-89ab-4cde-8f01-23456789abcd",
            "AZaz09-_",
            &"x".repeat(CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX),
        ] {
            assert!(is_cord_chat_message_nonce(nonce), "{nonce:?}");
        }
        for nonce in [
            "",
            " ",
            "a b",
            "a.b",
            "é",
            "a\u{0}",
            &"x".repeat(CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX + 1),
        ] {
            assert!(!is_cord_chat_message_nonce(nonce), "{nonce:?}");
        }
    }

    #[test]
    fn a_body_is_bounded_after_trimming() {
        let longest = "🌊".repeat(CORD_CHAT_MESSAGE_MAX);
        assert_eq!(
            validate_cord_chat_message_body(&format!(" {longest} ")).unwrap(),
            longest
        );
        assert_eq!(
            validate_cord_chat_message_body(&"x".repeat(CORD_CHAT_MESSAGE_MAX + 1)),
            Err(CordChatBodyError::TooLong)
        );
    }
}
