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
//! goes through one gate, [`query_cord_chat_space_for_member`]: a live
//! member of the cord (`query_cord_member_role`, read afresh), then a live
//! chat space of that cord. Anyone outside the cord is
//! [`CordChatError::CordNotFound`], before any space is looked up (the IDOR
//! mask); a member naming a space that isn't a live chat space of the cord
//! (missing, deleted, another cord's, or another kind's) is
//! [`CordChatError::SpaceNotFound`]. Per-space visibility, a space open to
//! a chosen few, will narrow the gate, and only the gate.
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
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_member_queries::query_cord_member_role;
use crate::cord_space_queries::{
    CordKindMounts, CordSpaceKind, CordSpaceRow, query_cord_space_get,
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

/// The chat space `space_id` of the cord `cord_id`, when the actor
/// `actor_id` may see it now: the one gate of every chat read and write
/// (module doc).
///
/// The actor's role is read afresh (`query_cord_member_role`: a live grant
/// on a live actor of a live account), then the space: a live space of the
/// cord of kind [`CordSpaceKind::Chat`]. A plain read with no lock.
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
    if query_cord_member_role(client, cord_id, actor_id)
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    query_cord_space_get(client, cord_id, space_id, CordKindMounts::ALL)
        .await?
        .filter(|space| space.kind == CordSpaceKind::Chat)
        .ok_or(CordChatError::SpaceNotFound)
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
