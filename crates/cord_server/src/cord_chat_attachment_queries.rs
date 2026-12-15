//! The files a chat message carries, over the `cord_chat_attachment` table
//! ([`crate::migrations`]) and the spine's fact store (`fuz_fact`).
//!
//! A file's bytes are a fact: the upload route
//! ([`crate::cord_chat_attachment_routes`]) streams them into the store under
//! the uploading actor's name (a `fact_holder` row, the possession record),
//! outside any message, and answers their hash. A message create then names
//! each file by its hash, with the name and content type its author's client
//! declares ([`CordAttachmentDraft`]); at most
//! [`crate::cord_attachments::CORD_ATTACHMENT_MAX`] of them, each fixed
//! once written: an edit never changes a message's files, and a delete drops
//! its rows (the bytes stay in the store, unreachable through cord, until
//! the attachment sweep erases them: [`crate::cord_chat_attachment_sweep`]).
//! The rules a file follows, and possession, are every kind's
//! ([`crate::cord_attachments`]).
//!
//! **Possession.** A message may name only files its author holds
//! (`crate::cord_attachments::query_cord_attachments_admit`): the author's
//! actor put those bytes itself. Without it, a member who saw a hash in one
//! space could attach it in another, wider one, and widen who can read the
//! file. A hash with no stored fact reads the same as one the author never
//! put ([`CordChatError::AttachmentNotHeld`]), so the refusal says nothing
//! about what the store holds.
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

use crate::cord_attachments::{CordAttachment, CordAttachmentDraft, CordAttachmentFile};
use crate::cord_chat_queries::{CordChatError, CordChatMessageRow};
use crate::cord_space_gate::query_cord_space_for_member;
use crate::cord_space_queries::CordSpaceKind;

/// `cord_chat_attachment`'s columns.
pub const CORD_CHAT_ATTACHMENT_COLUMNS: [&str; 6] = [
    "message_id",
    "ordinal",
    "hash",
    "name",
    "content_type",
    "size",
];

/// Write the rows of `attachments` on the new message `message_id`, in
/// order, each `size` read from its fact, and answer them.
///
/// The facts are locked and possessed already
/// (`crate::cord_attachments::query_cord_attachments_admit`).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_attachments_insert<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
    attachments: &[CordAttachmentDraft],
) -> Result<Vec<CordAttachment>, CellError> {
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
        written.push(CordAttachment {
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
            message.attachments.push(CordAttachment {
                ordinal: row.get(1),
                name: row.get(2),
                content_type: row.get(3),
                size: row.get(4),
            });
        }
    }
    Ok(())
}

/// Whether the message `message_id` carries a file: whether an edit of it may
/// leave it blank. A plain read; a message's files are fixed once written,
/// and only its delete drops them.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_message_attached<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
) -> Result<bool, CellError> {
    Ok(client
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM cord_chat_attachment WHERE message_id = $1)",
            &[&message_id],
        )
        .await?
        .get(0))
}

/// The body of the message `message_id`, `None` once it's deleted or for no
/// such message. A plain read, for a held edit's comparison with what's
/// written.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_chat_message_written_body<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
) -> Result<Option<String>, CellError> {
    Ok(client
        .query_opt(
            "SELECT body FROM cord_chat_message WHERE id = $1 AND deleted_at IS NULL",
            &[&message_id],
        )
        .await?
        .map(|row| row.get(0)))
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
/// The gate's refusals ([`query_cord_space_for_member`]), or a driver
/// failure. A message the space doesn't hold, a deleted one, and an ordinal
/// it has no file at are `Ok(None)`.
pub async fn query_cord_chat_attachment_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    message_id: Uuid,
    ordinal: i32,
    actor_id: Uuid,
) -> Result<Option<CordAttachmentFile>, CordChatError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Chat).await?;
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
    Ok(row.map(|row| CordAttachmentFile {
        hash: row.get(0),
        name: row.get(1),
        content_type: row.get(2),
        size: row.get(3),
    }))
}
