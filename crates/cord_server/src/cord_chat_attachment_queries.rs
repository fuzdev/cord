//! The files a chat message carries, over the `cord_chat_attachment` table
//! ([`crate::migrations`]) and the spine's fact store (`fuz_fact`).
//!
//! A file's bytes are a fact: the upload route
//! ([`crate::cord_chat_attachment_routes`]) streams them into the store under
//! the uploading actor's name (a `fact_holder` row, the possession record),
//! outside any message, and answers their hash. A message create then names
//! each file by its hash, with the name and content type its author's client
//! declares ([`CordChatAttachmentDraft`]); at most
//! [`CORD_CHAT_ATTACHMENT_MAX`] of them, each fixed once written: an edit
//! never changes a message's files, and a delete drops its rows (the bytes
//! stay in the store, unreachable through cord, until the attachment sweep
//! erases them: [`crate::cord_chat_attachment_sweep`]).
//!
//! **Possession.** A message may name only files its author holds
//! (`query_cord_chat_attachments_admit`): the author's actor put those
//! bytes itself. Without it, a member who saw a hash in one space could
//! attach it in another, wider one, and widen who can read the file. A hash
//! with no stored fact reads the same as one the author never put
//! ([`CordChatError::AttachmentNotHeld`]), so the refusal says nothing about
//! what the store holds.
//!
//! **Locks.** A create naming files takes their `fact` rows `FOR KEY SHARE`
//! in hash order (`fuz_fact::query_fact_lock_key_share`) after its gate and
//! before anything else it locks past the author's account, then reads
//! possession. The fact chain's orphan sweep, which the attachment sweep
//! runs ([`crate::cord_chat_attachment_sweep`]), is the only writer that takes a
//! `fact` row any stronger, `FOR UPDATE SKIP LOCKED`, so it skips a fact a
//! create holds; a create reaching a fact the sweep holds waits, then finds
//! the fact and its holders gone and is refused as for an unheld one. The
//! attachment rows' inserts key-share the same `fact` rows for their foreign
//! key, which the create holds already. A delete drops the message's rows,
//! which takes no lock on `fact`.
//!
//! **Serving.** [`query_cord_chat_attachment_for_member`] is the serve
//! route's one read: the chat gate, then a live message of that space, then
//! the file at that place in it.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_chat_queries::{
    CordChatError, CordChatMessageRow, query_cord_chat_space_for_member,
};
use crate::cord_queries::{CordNameError, validate_name_under_cord_rules};

/// The largest file a message may carry, in bytes (25 MiB). The upload route
/// refuses a body past it. The TS twin is `CORD_CHAT_ATTACHMENT_SIZE_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_CHAT_ATTACHMENT_SIZE_MAX: usize = 25 * 1024 * 1024;

/// The most files one message carries. The TS twin is
/// `CORD_CHAT_ATTACHMENT_MAX` in `cord_action_specs.ts`; the table's CHECK
/// holds its `ordinal` below it.
pub const CORD_CHAT_ATTACHMENT_MAX: usize = 10;

/// The longest file name, in characters, under the cord name rules. The TS
/// twin is `CORD_CHAT_ATTACHMENT_NAME_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_ATTACHMENT_NAME_MAX: usize = 255;

/// The longest declared content type, in characters. The TS twin is
/// `CORD_CHAT_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX: usize = 255;

/// The content types served inline, as themselves.
///
/// Raster images a browser shows and runs nothing in. Every other type, SVG
/// included, is served as `application/octet-stream`, a download. The TS
/// twin is `CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES` in
/// `cord_action_specs.ts`.
pub const CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
];

/// `cord_chat_attachment`'s columns.
pub const CORD_CHAT_ATTACHMENT_COLUMNS: [&str; 6] = [
    "message_id",
    "ordinal",
    "hash",
    "name",
    "content_type",
    "size",
];

/// A file a message carries, as its readers see it. Its URL is the serve
/// route's, by message and ordinal; the hash isn't on the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatAttachment {
    /// Its place in the message, from `0`.
    pub ordinal: i32,
    pub name: String,
    pub content_type: String,
    /// The stored bytes' length.
    pub size: i64,
}

/// A file a message create names.
///
/// Its fact's hash, the stored `blake3:<hex>` form, and what its author's
/// client declares of it, each validated
/// ([`validate_cord_chat_attachment_name`],
/// [`is_cord_chat_attachment_content_type`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatAttachmentDraft {
    pub hash: String,
    pub name: String,
    pub content_type: String,
}

/// A file the serve route answers: what it is and where its bytes are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatAttachmentFile {
    /// The stored `blake3:<hex>` form.
    pub hash: String,
    pub name: String,
    pub content_type: String,
    pub size: i64,
}

/// Validate and normalize a file name.
///
/// The cord name rules (`crate::cord_queries::validate_name_under_cord_rules`),
/// at most [`CORD_CHAT_ATTACHMENT_NAME_MAX`] characters. The TS twin is
/// `CordChatAttachmentName` in `cord_action_specs.ts`.
///
/// # Errors
///
/// [`CordNameError`] naming the first rule the name breaks.
pub fn validate_cord_chat_attachment_name(name: &str) -> Result<String, CordNameError> {
    validate_name_under_cord_rules(name, CORD_CHAT_ATTACHMENT_NAME_MAX)
}

/// Whether `content_type` is a declared content type a file may carry.
///
/// A lowercase `type/subtype`, each a token of ASCII letters, digits, and
/// `!#$&^_.+-` that starts with a letter or digit, no parameters, at most
/// [`CORD_CHAT_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX`] characters. The TS twin
/// is `CordChatAttachmentContentType` in `cord_action_specs.ts`.
#[must_use]
pub fn is_cord_chat_attachment_content_type(content_type: &str) -> bool {
    let token = |token: &str| {
        let mut bytes = token.bytes();
        bytes
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && bytes
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$&^_.+-".contains(&b))
    };
    content_type.len() <= CORD_CHAT_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX
        && content_type
            .split_once('/')
            .is_some_and(|(kind, subtype)| token(kind) && token(subtype))
}

/// Whether a file declared as `content_type` is served inline as itself
/// ([`CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES`]), exactly; else it's a
/// download.
#[must_use]
pub fn cord_chat_attachment_is_inline(content_type: &str) -> bool {
    CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES.contains(&content_type)
}

/// Lock the facts `attachments` name and require that the actor `author_id`
/// holds each (module doc §Possession, §Locks).
///
/// # Errors
///
/// [`CordChatError::AttachmentNotHeld`] when the author doesn't hold one, a
/// missing fact included, or a driver failure.
pub(crate) async fn query_cord_chat_attachments_admit<C: GenericClient + ?Sized>(
    client: &C,
    author_id: Uuid,
    attachments: &[CordChatAttachmentDraft],
) -> Result<(), CordChatError> {
    let mut hashes: Vec<String> = attachments.iter().map(|a| a.hash.clone()).collect();
    hashes.sort_unstable();
    hashes.dedup();
    fuz_fact::query_fact_lock_key_share(client, &hashes).await?;
    if fuz_fact::query_fact_holder_unheld(client, author_id, &hashes)
        .await?
        .is_empty()
    {
        Ok(())
    } else {
        Err(CordChatError::AttachmentNotHeld)
    }
}

/// Write the rows of `attachments` on the new message `message_id`, in
/// order, each `size` read from its fact, and answer them.
///
/// The facts are locked and possessed already
/// (`query_cord_chat_attachments_admit`).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_attachments_insert<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
    attachments: &[CordChatAttachmentDraft],
) -> Result<Vec<CordChatAttachment>, CellError> {
    let mut written = Vec::with_capacity(attachments.len());
    for (ordinal, attachment) in (0_i32..).zip(attachments) {
        let row = client
            .query_one(
                "INSERT INTO cord_chat_attachment
                     (message_id, ordinal, hash, name, content_type, size)
                 SELECT $1, $2, f.hash, $4, $5, f.size FROM fact f WHERE f.hash = $3
                 RETURNING size",
                &[
                    &message_id,
                    &ordinal,
                    &attachment.hash,
                    &attachment.name,
                    &attachment.content_type,
                ],
            )
            .await?;
        written.push(CordChatAttachment {
            ordinal,
            name: attachment.name.clone(),
            content_type: attachment.content_type.clone(),
            size: row.get(0),
        });
    }
    Ok(written)
}

/// Fill each of `messages`' `attachments`, in one read, by ordinal; a
/// deleted message has none, whatever rows it still has (a delete by a
/// binary rolled back past attachments leaves them).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_attachments_fill<C: GenericClient + ?Sized>(
    client: &C,
    messages: &mut [CordChatMessageRow],
) -> Result<(), CellError> {
    let ids: Vec<Uuid> = messages
        .iter()
        .filter(|m| m.deleted_at.is_none())
        .map(|m| m.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT message_id, ordinal, name, content_type, size FROM cord_chat_attachment
             WHERE message_id = ANY($1)
             ORDER BY message_id, ordinal",
            &[&ids],
        )
        .await?;
    for row in &rows {
        let message_id: Uuid = row.get(0);
        if let Some(message) = messages.iter_mut().find(|m| m.id == message_id) {
            message.attachments.push(CordChatAttachment {
                ordinal: row.get(1),
                name: row.get(2),
                content_type: row.get(3),
                size: row.get(4),
            });
        }
    }
    Ok(())
}

/// Drop the message `message_id`'s attachment rows, in the transaction that
/// deletes it. The bytes stay in the store until the attachment sweep
/// ([`crate::cord_chat_attachment_sweep`]) erases them.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_attachments_delete<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_chat_attachment WHERE message_id = $1",
            &[&message_id],
        )
        .await?;
    Ok(())
}

/// The file at `ordinal` of a live message the actor may read now.
///
/// The message `message_id` in the chat space `space_id` of the cord
/// `cord_id`, when the actor `actor_id` may see that space: the serve route's
/// read (module doc §Serving). A plain read with no lock.
///
/// # Errors
///
/// The gate's refusals ([`query_cord_chat_space_for_member`]), or a driver
/// failure. A message the space doesn't hold, a deleted one, and an ordinal
/// it has no file at are `Ok(None)`.
pub async fn query_cord_chat_attachment_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    message_id: Uuid,
    ordinal: i32,
    actor_id: Uuid,
) -> Result<Option<CordChatAttachmentFile>, CordChatError> {
    query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
    let row = client
        .query_opt(
            "SELECT a.hash, a.name, a.content_type, a.size
             FROM cord_chat_attachment a
             JOIN cord_chat_message m ON m.id = a.message_id
             WHERE a.message_id = $1 AND a.ordinal = $2
               AND m.space_id = $3 AND m.deleted_at IS NULL",
            &[&message_id, &ordinal, &space_id],
        )
        .await?;
    Ok(row.map(|row| CordChatAttachmentFile {
        hash: row.get(0),
        name: row.get(1),
        content_type: row.get(2),
        size: row.get(3),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Content types and whether a file may carry each. The TS twin's test
    /// reads this table out of this file and holds
    /// `CordChatAttachmentContentType` to it, so keep each entry one
    /// `("…", bool)` of a plain string literal.
    const CONTENT_TYPE_CASES: &[(&str, bool)] = &[
        ("image/png", true),
        ("application/pdf", true),
        (
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            true,
        ),
        ("text/plain", true),
        ("image/svg+xml", true),
        ("application/x-7z-compressed", true),
        ("a/b", true),
        ("", false),
        ("image", false),
        ("image/", false),
        ("/png", false),
        ("Image/PNG", false),
        ("Image/png", false),
        ("image/Png", false),
        ("image/png; charset=utf-8", false),
        ("image/png ", false),
        (" image/png", false),
        ("image/png/x", false),
        ("image/.png", false),
        ("text/plain\n", false),
        ("tëxt/plain", false),
    ];

    #[test]
    fn every_content_type_case_holds() {
        for (content_type, ok) in CONTENT_TYPE_CASES {
            assert_eq!(
                is_cord_chat_attachment_content_type(content_type),
                *ok,
                "{content_type:?}"
            );
        }
    }

    #[test]
    fn a_content_type_is_bounded() {
        let longest = format!(
            "a/{}",
            "b".repeat(CORD_CHAT_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX - 2)
        );
        assert!(is_cord_chat_attachment_content_type(&longest));
        assert!(!is_cord_chat_attachment_content_type(&format!(
            "{longest}b"
        )));
    }

    #[test]
    fn only_the_raster_images_are_inline() {
        for inline in CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES {
            assert!(cord_chat_attachment_is_inline(inline));
            assert!(is_cord_chat_attachment_content_type(inline));
        }
        for download in ["image/svg+xml", "text/html", "image/bmp", "application/pdf"] {
            assert!(!cord_chat_attachment_is_inline(download), "{download}");
        }
    }

    #[test]
    fn a_file_name_follows_the_cord_name_rules() {
        assert_eq!(
            validate_cord_chat_attachment_name("  holiday photo.jpg ").unwrap(),
            "holiday photo.jpg"
        );
        let longest = "x".repeat(CORD_CHAT_ATTACHMENT_NAME_MAX);
        assert_eq!(
            validate_cord_chat_attachment_name(&longest).unwrap(),
            longest
        );
        for refused in [
            "",
            "  ",
            "a\u{0}b",
            "a\nb",
            "\u{202E}gpj.exe",
            &"x".repeat(CORD_CHAT_ATTACHMENT_NAME_MAX + 1),
        ] {
            assert!(
                validate_cord_chat_attachment_name(refused).is_err(),
                "{refused:?}"
            );
        }
    }
}
