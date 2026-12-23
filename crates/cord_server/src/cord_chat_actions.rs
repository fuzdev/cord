//! Cord's chat actions, mounted with the chat kind ([`CordChat`], on
//! [`crate::cord_kinds::CordKinds`]).
//!
//! - `cord_chat_message_create`: any member who sees the space, over a cookie
//!   session only. Writes a message to a chat space, numbered next in the space
//!   ([`crate::cord_chat_queries`]), and answers it; once it commits, publishes
//!   it to the cord's presence set as [`CORD_CHAT_EVENT_METHOD`] (`{cord_id,
//!   space_id, message}`, the message as the list answers it), so every tab
//!   subscribed to the cord hears it, the author's included, or, in a
//!   restricted space, only its viewers' tabs ([`crate::cord_sets`] §Restricted
//!   spaces). It takes the client's `nonce`: a create repeating a nonce its
//!   author already used in the space answers that message and publishes
//!   nothing. The body's `@username`s are resolved against the cord's members
//!   who see the space as it's written and answered as the message's
//!   `mentions`, actor ids, sorted ([`crate::cord_chat_queries`] §Mentions);
//!   output only, no input names them. Every message answered or pushed carries
//!   its `reactions` and `reaction_revision` too (§Reactions there), and its
//!   `attachments`, the files it carries (`{ordinal, name, content_type,
//!   size}`, by ordinal; [`crate::cord_chat_attachment_queries`]). A create may
//!   name up to [`CORD_ATTACHMENT_MAX`] files the upload route stored
//!   (`attachments`, each `{hash, name, content_type}`), each one its author
//!   holds, else `cord_chat_attachment_not_held`; with one, the body may be
//!   blank, kept as `''`. Not audited: a message is the record of itself, with
//!   its author.
//! - `cord_chat_message_list`: any member who sees the space, any credential. A
//!   page of a chat space's messages by their `seq`: the newest first, below
//!   `before_seq` when given, or, given `after_seq`, the ones after it oldest
//!   first (a reader catching up), below `before_seq` too when both are given;
//!   with `has_more` saying whether more lie past the page's last message in
//!   that direction. At most `limit` messages
//!   ([`CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT`] when absent, at most
//!   [`CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`]).
//! - `cord_chat_message_update`: the message's author, over a cookie session
//!   only. Replaces its body (the create's rules), keeping the one it
//!   replaced, bumping its `revision`, and stamping `edited_at`; answers the
//!   message and publishes it as [`CORD_CHAT_EVENT_METHOD`], so readers
//!   holding the older copy keep the higher revision. Its mentions are
//!   resolved afresh from the new body, and its files stay as written; a
//!   blank body is refused unless the message carries one. Nobody edits another's
//!   message, a purged author's included (`cord_chat_message_forbidden`),
//!   and a deleted one is `cord_chat_message_not_found`. An edit that
//!   changes nothing (written, the body it has reaching the same mentions;
//!   where it waits, the body alone) writes nothing and answers the message
//!   as it stands, publishing only the withdrawal of any edit of the message
//!   held, waiting or refused. Not audited.
//! - `cord_chat_message_delete`: the message's author, or an owner or
//!   steward whose role may remove its author's (`CordRole::can_remove`,
//!   against the author's role now, or a former author's newest grant's;
//!   any owner or steward once the author is purged), over a cookie session
//!   only. Empties the body, drops its revisions, bumps `revision`, and records
//!   whether the author deleted it (`deleted_by_author`, the only word on the
//!   wire of who did), and drops its mentions; answers the tombstone and
//!   publishes it as the edit
//!   does. A message already deleted changes nothing for anyone who may
//!   delete it, and anyone else is refused as for a live one. Audited as
//!   [`CORD_CHAT_MESSAGE_DELETE_AUDIT_EVENT`] only when the deleter isn't the
//!   author, with ids and never the body.
//! - `cord_chat_reaction_add` and `cord_chat_reaction_remove`: any member who
//!   sees the space, over a cookie session only. Add or take back the caller's
//!   reaction to a live message, `emoji` one of the palette
//!   ([`crate::cord_reactions::CORD_REACTION_EMOJIS`], anything else refused at
//!   params with no reason, as the twin's picklist does), bumping the message's
//!   `reaction_revision`; each answers `{message_id, seq, reaction_revision,
//!   reactions}`, the message's whole set as it now stands, and publishes it
//!   with `cord_id` and `space_id` as [`CORD_CHAT_REACTION_EVENT_METHOD`]. A
//!   reaction the caller has, added again, or one they don't, removed, changes
//!   and publishes nothing and answers the set as it stands. A deleted message
//!   is `cord_chat_message_not_found` to both. Not audited, and never unread.
//! - `cord_chat_read_set`: any member who sees the space, any credential. Moves
//!   the caller's read marker in a chat space forward to `seq`, never past the
//!   space's newest message, and answers it as stored (`read_seq`); a marker
//!   already past `seq` stays. Private to the caller, so not audited.
//! - `cord_chat_unread_list`: any member, any credential. For each live chat
//!   space of a cord they see, its newest `seq` (`last_seq`), the caller's
//!   marker (`read_seq`, `0` with none), how many messages past it someone else
//!   wrote and nobody deleted (`unread`, at most
//!   [`crate::cord_chat_queries::CORD_CHAT_UNREAD_COUNT_MAX`]), and how many of
//!   those mention the caller (`mentions`, under the same cap).
//!
//! **Approval.** Where approval is asked ([`crate::cord_approval`]), a
//! member's create and edit wait for an owner's or steward's approval
//! ([`crate::cord_chat_queries`] §Approval). Both answer a tagged outcome:
//! `{outcome: 'written', message}`, pushed as above, or `{outcome:
//! 'waiting', hold}`, the hold as `cord_hold_list` answers it, pushed only
//! to its author and the cord's owners and stewards as `cord_hold_event`
//! ([`crate::cord_hold_actions`]). A create repeating the nonce of a hold
//! answers it again while it waits, and `cord_post_not_approved` once it was
//! refused or withdrawn; one past its author's cap of open holds is
//! `cord_hold_limit_reached`. A delete, an edit written rather than held, or
//! an edit back to the message's own body drops its held edit, pushed to its
//! author and deciders as withdrawn. An approval writes as the author
//! through these same writes and pushes `cord_chat_event` as they do, the
//! written message carrying the hold's nonce.
//!
//! The message verbs and the read set name the cord and the space, the edit,
//! the delete, and the reaction verbs a message too; the unread list names the
//! cord. Anyone outside the cord gets `cord_not_found`, as for a cord that
//! doesn't exist, before any space is looked up; a member naming a space that
//! isn't a live chat space of the cord they see gets `cord_space_not_found`,
//! and one naming a message the space doesn't hold gets
//! `cord_chat_message_not_found`. The request's role-grant snapshot answers
//! `cord_not_found` early; each verb then passes the gate pair every chat read
//! and write goes through, which reads membership afresh
//! ([`crate::cord_space_gate::query_cord_space_for_member`], and
//! [`crate::cord_space_gate::query_cord_spaces_for_member`] for the unread
//! list).
//!
//! **Credentials.** A message goes out in its author's name to everyone in the
//! space, so create and edit take a cookie session only
//! ([`CredentialGate::SESSION_ONLY`]), as the verbs that confer a role do: a
//! leaked API token can't speak for anyone. So do the reaction verbs, which
//! speak in the reactor's name too, and delete, since a moderator's delete
//! takes down another member's words. A token gets the
//! spine's `credential_type_required`. The list takes any credential: reading
//! is what a member's token may do anywhere else in the cord. So do the read
//! set, which confers nothing and touches only the caller's own marker, and the
//! unread list.
//!
//! **Budgets.** Create, edit, delete, the reaction verbs, and the read set
//! charge the per-account mutation budget, as the space writes do; the list
//! and the unread list charge the per-account budget, since each reads the
//! database and a client pages as it scrolls.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionSpec, action_handler};
use fuz_auth::{
    AuthSpec, CredentialGate, IdAccess, IdAccessGrain, RateLimitClass, RequestActorContext,
};
use fuz_http::{
    InputShape, JsonrpcError, forbidden, internal_error_with_source, invalid_input_params,
    not_found, parse_strict_params, parse_uuid_param, reject_unknown_keys,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::{
    audit_cord_event, cord_not_found, parse_limit_param, parse_nonce_param, parse_seq_param,
};
use crate::cord_attachments::{
    CORD_ATTACHMENT_MAX, is_cord_attachment_content_type, validate_cord_attachment_name,
};
use crate::cord_attachments::{CordAttachment, CordAttachmentDraft};
use crate::cord_chat_attachment_queries::{
    query_cord_chat_message_attached, query_cord_chat_message_written_body,
};
use crate::cord_chat_queries::{
    CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT, CORD_CHAT_MESSAGE_LIST_LIMIT_MAX, CordChatBodyError,
    CordChatError, CordChatMessageCreated, CordChatMessageDraft, CordChatMessageEdited,
    CordChatMessagePage, CordChatMessageRow, CordChatMessageTarget, CordChatReaction,
    CordChatUnread, query_cord_chat_hold_write, query_cord_chat_message_create,
    query_cord_chat_message_delete, query_cord_chat_message_list, query_cord_chat_message_update,
    query_cord_chat_reaction_set, query_cord_chat_read_set, query_cord_chat_unread_list,
    validate_cord_chat_message_body,
};
use crate::cord_hold_actions::{
    author_cannot_post, hold_error, hold_not_found, post_not_approved, queue_cord_hold_event,
    to_cord_hold_json,
};
use crate::cord_hold_queries::{
    CordHoldRow, CordHoldTaking, CordPostSent, query_cord_hold_attachment_drafts,
};
use crate::cord_member_actions::require_member;
use crate::cord_reactions::cord_reaction_emoji;
use crate::cord_sets::{CordPushAudience, CordSets};
use crate::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use crate::cord_space_write::CordSpaceWriter;

/// Error reason: the message body is missing, not a string, too long, or
/// blank on a message that carries no file — every refusal of `body` on
/// `cord_chat_message_create` and `cord_chat_message_update`.
pub const ERROR_CORD_CHAT_MESSAGE_BODY_INVALID: &str = "cord_chat_message_body_invalid";

/// Error reason: a create's `attachments`, or the upload's file, is refused.
///
/// `attachments` must be a list of 1 to [`CORD_ATTACHMENT_MAX`] files,
/// each `{hash, name, content_type}` with a fact hash, a file name under the
/// cord name rules, and a content type; the upload route refuses its `name`
/// or `content_type` with it too.
pub const ERROR_CORD_CHAT_ATTACHMENT_INVALID: &str = "cord_chat_attachment_invalid";

/// Error reason: a create names a file its author doesn't hold, or one the
/// store doesn't have; the two read the same.
pub const ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD: &str = "cord_chat_attachment_not_held";

/// Error reason: no message of the chat space has that id, or, for an edit or a
/// reaction, it's deleted.
pub const ERROR_CORD_CHAT_MESSAGE_NOT_FOUND: &str = "cord_chat_message_not_found";

/// Error reason: the message isn't the caller's to edit, or its author's
/// role in the cord is beyond the caller's to delete.
pub const ERROR_CORD_CHAT_MESSAGE_FORBIDDEN: &str = "cord_chat_message_forbidden";

/// The audit event of a message deleted by someone other than its author.
///
/// Its metadata is `{cord_id, space_id, message_id, seq, author_id}`, never
/// the body. An author's own delete and every edit aren't audited, as a
/// create isn't.
pub const CORD_CHAT_MESSAGE_DELETE_AUDIT_EVENT: &str = "cord_chat_message_delete";

/// The notification a chat message written, edited, or deleted publishes to its
/// cord's presence set: `{cord_id, space_id, message}`. The TS twin is
/// `cord_chat_event_action_spec` in `cord_action_specs.ts`.
pub const CORD_CHAT_EVENT_METHOD: &str = "cord_chat_event";

/// The notification a reaction added or removed publishes to its cord's
/// presence set.
///
/// Its params are `{cord_id, space_id, message_id, seq, reaction_revision,
/// reactions}`, the message's whole set of reactions as it now stands. The
/// TS twin is `cord_chat_reaction_event_action_spec` in
/// `cord_action_specs.ts`.
pub const CORD_CHAT_REACTION_EVENT_METHOD: &str = "cord_chat_reaction_event";

/// The chat kind's state on [`crate::cord_kinds::CordKinds`], present when
/// chat is mounted: the cords' presence sets its messages publish to.
///
/// Its tables are the database's, and its verbs ([`Self::action_specs`])
/// mount with it.
///
/// `Clone` is cheap ([`CordSets`]).
#[derive(Clone, Debug)]
pub struct CordChat {
    sets: CordSets,
}

impl CordChat {
    /// Chat, publishing to `sets`.
    #[must_use]
    pub const fn new(sets: CordSets) -> Self {
        Self { sets }
    }

    /// The chat verbs.
    #[must_use]
    pub fn action_specs(&self) -> Vec<ActionSpec> {
        cord_chat_action_specs(&self.sets)
    }

    /// Write the open `hold` as its author `writer` names, approving it
    /// ([`query_cord_chat_hold_write`]), and queue what it wrote as
    /// [`CORD_CHAT_EVENT_METHOD`]: chat's arm of
    /// [`crate::cord_kinds::CordKinds::write_hold`].
    ///
    /// # Errors
    ///
    /// `cord_hold_author_cannot_post` when the author's own gate refuses
    /// them now, the hold's refusals, or the write's.
    pub(crate) async fn write_hold<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        ctx: &ActionContext<'_>,
        writer: &CordSpaceWriter,
        hold: &CordHoldRow,
        taking: &CordHoldTaking,
    ) -> Result<(), JsonrpcError> {
        const METHOD: &str = "cord_hold_approve";
        let attachments = query_cord_hold_attachment_drafts(client, hold.id)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
        let written = query_cord_chat_hold_write(client, writer, hold, &attachments, taking)
            .await
            .map_err(|e| match e {
                // the author's own gate, or their files, as they stand now
                CordChatError::CordNotFound
                | CordChatError::SpaceNotFound
                | CordChatError::AttachmentNotHeld
                | CordChatError::MessageForbidden => author_cannot_post(),
                // the message the edit was for is gone, and its edit with it
                CordChatError::MessageNotFound => hold_not_found(),
                e => chat_error(METHOD, e),
            })?;
        if let Some(audience) = written.audience {
            self.sets.queue_publish(
                ctx.post_commit_effects,
                writer.cord_id,
                audience,
                CORD_CHAT_EVENT_METHOD,
                to_cord_chat_event_params(writer.cord_id, &written.message),
            );
        }
        Ok(())
    }
}

// -- Wire inputs --------------------------------------------------------------

/// The input of `cord_chat_message_create`. Decoded by hand
/// ([`parse_cord_chat_message_create_params`]), so every refusal of `body`
/// can carry its reason.
#[derive(Debug)]
struct CordChatMessageCreateInput {
    cord_id: Uuid,
    space_id: Uuid,
    /// Validated and trimmed ([`validate_cord_chat_message_body`]), `''`
    /// only with a file.
    body: String,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    nonce: String,
    /// Validated; empty when the create names none.
    attachments: Vec<CordAttachmentDraft>,
}

/// The input of `cord_chat_message_update`. Decoded by hand
/// ([`parse_cord_chat_message_update_params`]), as a create's is.
#[derive(Debug)]
struct CordChatMessageUpdateInput {
    cord_id: Uuid,
    space_id: Uuid,
    message_id: Uuid,
    /// Validated and trimmed ([`validate_cord_chat_message_body`]), `''`
    /// when blank, which the query refuses for a message with no file.
    body: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordChatMessageDeleteInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    message_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_chat_reaction_add` and `cord_chat_reaction_remove`,
/// its `emoji` checked against the palette after decoding
/// ([`parse_cord_chat_reaction_params`]).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordChatReactionInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    message_id: Uuid,
    emoji: String,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordChatMessageListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    // the twin's integer schemas: any integral spelling, never negative
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    before_seq: Option<u64>,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    after_seq: Option<u64>,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    limit: Option<u32>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordChatReadSetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    // the twin's integer schema: any integral spelling, never negative
    #[serde(deserialize_with = "fuz_http::deserialize_wire_int")]
    seq: u64,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordChatUnreadListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

// -- Wire outputs -------------------------------------------------------------

/// A message as the space's readers see it: `CordChatMessageJson` in
/// `cord_action_specs.ts`. Who deleted it isn't shown, only whether its
/// author did (`deleted_by_author`, `null` while it stands). Its nonce is,
/// to everyone: an opaque key, which tells its author's client the message
/// is the one it sent.
fn to_cord_chat_message_json(message: &CordChatMessageRow) -> Value {
    json!({
        "id": message.id,
        "space_id": message.space_id,
        "seq": message.seq,
        "author_id": message.author_id,
        "body": message.body,
        "created_at": message.created_at,
        "edited_at": message.edited_at,
        "deleted_at": message.deleted_at,
        "nonce": message.nonce,
        "revision": message.revision,
        "deleted_by_author": message.deleted_by_author,
        "mentions": message.mentions,
        "reaction_revision": message.reaction_revision,
        "reactions": to_cord_chat_reactions_json(&message.reactions),
        "attachments": to_cord_chat_attachments_json(&message.attachments),
    })
}

/// A message's files: `CordChatAttachmentJson` in `cord_action_specs.ts`,
/// each `{ordinal, name, content_type, size}`. A reader's URL for one is the
/// serve route's, by the message and the ordinal
/// ([`crate::cord_chat_attachment_routes`]).
fn to_cord_chat_attachments_json(attachments: &[CordAttachment]) -> Value {
    attachments
        .iter()
        .map(|attachment| {
            json!({
                "ordinal": attachment.ordinal,
                "name": attachment.name,
                "content_type": attachment.content_type,
                "size": attachment.size,
            })
        })
        .collect()
}

/// A message's reactions: `CordChatReactionJson` in `cord_action_specs.ts`,
/// each `{emoji, actor_ids}`.
fn to_cord_chat_reactions_json(reactions: &[CordChatReaction]) -> Value {
    reactions
        .iter()
        .map(|reaction| json!({ "emoji": reaction.emoji, "actor_ids": reaction.actor_ids }))
        .collect()
}

/// What a reaction verb answers: `CordChatReactionOutput` in
/// `cord_action_specs.ts`, the message's reactions as they now stand.
fn to_cord_chat_reaction_output(message: &CordChatMessageRow) -> Value {
    json!({
        "message_id": message.id,
        "seq": message.seq,
        "reaction_revision": message.reaction_revision,
        "reactions": to_cord_chat_reactions_json(&message.reactions),
    })
}

/// The params of [`CORD_CHAT_REACTION_EVENT_METHOD`]:
/// `CordChatReactionEventParams` in `cord_action_specs.ts`.
fn to_cord_chat_reaction_event_params(cord_id: Uuid, message: &CordChatMessageRow) -> Value {
    let mut params = to_cord_chat_reaction_output(message);
    params["cord_id"] = json!(cord_id);
    params["space_id"] = json!(message.space_id);
    params
}

/// The params of [`CORD_CHAT_EVENT_METHOD`]: `CordChatEventParams` in
/// `cord_action_specs.ts`.
fn to_cord_chat_event_params(cord_id: Uuid, message: &CordChatMessageRow) -> Value {
    json!({
        "cord_id": cord_id,
        "space_id": message.space_id,
        "message": to_cord_chat_message_json(message),
    })
}

/// What's left to read in one chat space: `CordChatUnreadJson` in
/// `cord_action_specs.ts`.
fn to_cord_chat_unread_json(unread: &CordChatUnread) -> Value {
    json!({
        "space_id": unread.space_id,
        "last_seq": unread.last_seq,
        "read_seq": unread.read_seq,
        "unread": unread.unread,
        "mentions": unread.mentions,
    })
}

// -- Helpers ------------------------------------------------------------------

fn chat_error(method: &str, e: CordChatError) -> JsonrpcError {
    match e {
        CordChatError::CordNotFound => cord_not_found(),
        CordChatError::SpaceNotFound => not_found("cord space", Some(ERROR_CORD_SPACE_NOT_FOUND)),
        CordChatError::MessageNotFound => {
            not_found("chat message", Some(ERROR_CORD_CHAT_MESSAGE_NOT_FOUND))
        }
        CordChatError::MessageForbidden => forbidden(
            "that message isn't yours to change",
            Some(ERROR_CORD_CHAT_MESSAGE_FORBIDDEN),
        ),
        CordChatError::BodyBlank => invalid_input_params(
            &CordChatBodyError::Blank.to_string(),
            Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
        ),
        CordChatError::AttachmentNotHeld => forbidden(
            "a file the message names isn't yours to attach",
            Some(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD),
        ),
        CordChatError::NotApproved => post_not_approved(),
        CordChatError::Hold(e) => hold_error(method, e),
        CordChatError::Db(e) => internal_error_with_source(method, &e),
        CordChatError::Fact(e) => internal_error_with_source(method, &e),
    }
}

/// A create's or an edit's answer: `{outcome: 'written', message}` or
/// `{outcome: 'waiting', hold}` (module doc §Approval).
fn to_cord_chat_sent_json<W: CordChatWrite>(sent: &CordPostSent<W>) -> Value {
    match sent {
        CordPostSent::Written(written) => json!({
            "outcome": "written",
            "message": to_cord_chat_message_json(written.message()),
        }),
        CordPostSent::Waiting(held) => {
            json!({ "outcome": "waiting", "hold": to_cord_hold_json(&held.hold) })
        }
    }
}

/// Check and trim an author's new words for a chat hold, waiting or
/// refused: a create's rules, with a blank body allowed only for a message
/// that carries a file, the held create's own or the edited message's
/// ([`validate_cord_chat_message_body`]), every refusal carrying
/// [`ERROR_CORD_CHAT_MESSAGE_BODY_INVALID`].
///
/// # Errors
///
/// The body's refusal, with its reason, or the spine's internal error on a
/// driver failure.
pub(crate) async fn cord_chat_hold_body_validate<C: GenericClient + ?Sized>(
    client: &C,
    hold: &CordHoldRow,
    body: &str,
) -> Result<String, JsonrpcError> {
    let invalid =
        |detail: &str| invalid_input_params(detail, Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
    let body = validate_cord_chat_message_body(body, true).map_err(|e| invalid(&e.to_string()))?;
    if !body.is_empty() {
        return Ok(body);
    }
    let attached = match hold.edits_id {
        Some(message_id) => query_cord_chat_message_attached(client, message_id)
            .await
            .map_err(|e| internal_error_with_source("cord_hold_update", &e))?,
        None => !hold.attachments.is_empty(),
    };
    if !attached {
        return Err(invalid(&CordChatBodyError::Blank.to_string()));
    }
    Ok(body)
}

/// Whether a held edit of the message `message_id` with `body` as its new
/// words is back to the message's own (`CordKinds::hold_edit_is_written`).
pub(crate) async fn cord_chat_hold_edit_is_written<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
    body: &str,
) -> Result<bool, JsonrpcError> {
    let written = query_cord_chat_message_written_body(client, message_id)
        .await
        .map_err(|e| internal_error_with_source("cord_hold_update", &e))?;
    Ok(written.as_deref() == Some(body))
}

// -- Params validation --------------------------------------------------------
//
// `cord_chat_message_create` decodes by hand, checking what the declared TS
// spec's schema refuses before the handler runs, in its issue order: an
// unknown key, then each field as the twin lists it, then the input's own
// check that a message with no file has a body. Every field but `body` and
// `attachments` is refused with no reason, as the twin declares none for
// them; `nonce` comes after `body`, so a bad body's reason wins, and
// `attachments` after `nonce`. The list
// decodes through serde, then bounds its `limit`, every refusal reasonless.
// `acting` is declared on both, but the dispatcher's authorization phase
// reads and checks it, not these parsers.

/// The keys of `CordChatMessageCreateInput`'s TS twin.
const CORD_CHAT_MESSAGE_CREATE_KEYS: &[&str] = &[
    "cord_id",
    "space_id",
    "body",
    "nonce",
    "attachments",
    "acting",
];

/// The keys of `CordChatAttachmentInput`, one file a create names.
const CORD_CHAT_ATTACHMENT_KEYS: &[&str] = &["hash", "name", "content_type"];

fn parse_cord_chat_message_create_params(
    params: &Value,
) -> Result<CordChatMessageCreateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_CHAT_MESSAGE_CREATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let body = parse_body_param(params)?;
    let nonce = parse_nonce_param(params)?;
    let attachments = parse_attachments_param(params)?;
    if body.is_empty() && attachments.is_empty() {
        return Err(invalid_input_params(
            &CordChatBodyError::Blank.to_string(),
            Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
        ));
    }
    Ok(CordChatMessageCreateInput {
        cord_id,
        space_id,
        body,
        nonce,
        attachments,
    })
}

/// Read and validate `params.body`, every refusal carrying
/// [`ERROR_CORD_CHAT_MESSAGE_BODY_INVALID`]: blank, it reads as `''`, which
/// a create refuses without a file and an edit's query refuses on a message
/// with none.
fn parse_body_param(params: &Value) -> Result<String, JsonrpcError> {
    let invalid =
        |detail: &str| invalid_input_params(detail, Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("body must be a string"))?;
    validate_cord_chat_message_body(body, true).map_err(|e| invalid(&e.to_string()))
}

/// Read and validate `params.attachments`, absent reading as none, every
/// refusal carrying [`ERROR_CORD_CHAT_ATTACHMENT_INVALID`].
fn parse_attachments_param(params: &Value) -> Result<Vec<CordAttachmentDraft>, JsonrpcError> {
    let invalid =
        |detail: &str| invalid_input_params(detail, Some(ERROR_CORD_CHAT_ATTACHMENT_INVALID));
    let Some(attachments) = params.get("attachments") else {
        return Ok(Vec::new());
    };
    let attachments = attachments
        .as_array()
        .filter(|list| (1..=CORD_ATTACHMENT_MAX).contains(&list.len()))
        .ok_or_else(|| {
            invalid(&format!(
                "attachments must be a list of 1 to {CORD_ATTACHMENT_MAX} files"
            ))
        })?;
    attachments
        .iter()
        .map(|attachment| {
            let fields = attachment
                .as_object()
                .filter(|fields| {
                    fields
                        .keys()
                        .all(|key| CORD_CHAT_ATTACHMENT_KEYS.contains(&key.as_str()))
                })
                .ok_or_else(|| invalid("a file is {hash, name, content_type}"))?;
            let field = |key: &str| fields.get(key).and_then(Value::as_str);
            let hash = field("hash")
                .filter(|hash| fuz_crypto::ContentHash::parse_fact_hash(hash).is_ok())
                .ok_or_else(|| invalid("a file's hash must be a fact hash"))?;
            let name = field("name")
                .ok_or_else(|| invalid("a file's name must be a string"))
                .and_then(|name| {
                    validate_cord_attachment_name(name)
                        .map_err(|e| invalid(&format!("a file's {e}")))
                })?;
            let content_type = field("content_type")
                .filter(|content_type| is_cord_attachment_content_type(content_type))
                .ok_or_else(|| invalid("a file's content_type must be a lowercase type/subtype"))?;
            Ok(CordAttachmentDraft {
                hash: hash.to_owned(),
                name,
                content_type: content_type.to_owned(),
            })
        })
        .collect()
}

/// The keys of `CordChatMessageUpdateInput`'s TS twin.
const CORD_CHAT_MESSAGE_UPDATE_KEYS: &[&str] =
    &["cord_id", "space_id", "message_id", "body", "acting"];

fn parse_cord_chat_message_update_params(
    params: &Value,
) -> Result<CordChatMessageUpdateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_CHAT_MESSAGE_UPDATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let message_id = parse_uuid_param(params, "message_id")?;
    let body = parse_body_param(params)?;
    Ok(CordChatMessageUpdateInput {
        cord_id,
        space_id,
        message_id,
        body,
    })
}

/// Decode `cord_chat_message_list`'s params and read them as a page.
fn parse_cord_chat_message_list_params(
    params: Value,
) -> Result<(CordChatMessageListInput, CordChatMessagePage), JsonrpcError> {
    let input: CordChatMessageListInput = parse_strict_params(params)?;
    let page = CordChatMessagePage {
        before_seq: input.before_seq.map(parse_seq_param).transpose()?,
        after_seq: input.after_seq.map(parse_seq_param).transpose()?,
        limit: parse_limit_param(
            input.limit,
            CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT,
            CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
        )?,
    };
    Ok((input, page))
}

/// Decode a reaction verb's params and read its `emoji` as the palette's,
/// refusing any other with no reason, as the twin's picklist does.
fn parse_cord_chat_reaction_params(
    params: Value,
) -> Result<(CordChatReactionInput, &'static str), JsonrpcError> {
    let input: CordChatReactionInput = parse_strict_params(params)?;
    let emoji = cord_reaction_emoji(&input.emoji)
        .ok_or_else(|| invalid_input_params("emoji must be one of the reaction palette's", None))?;
    Ok((input, emoji))
}

/// Decode `cord_chat_read_set`'s params and read its `seq`.
fn parse_cord_chat_read_set_params(
    params: Value,
) -> Result<(CordChatReadSetInput, i64), JsonrpcError> {
    let input: CordChatReadSetInput = parse_strict_params(params)?;
    let seq = parse_seq_param(input.seq)?;
    Ok((input, seq))
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_chat_message_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordChatMessageCreateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let created = query_cord_chat_message_create(
        client,
        &CordChatMessageDraft {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            body: &input.body,
            nonce: &input.nonce,
            attachments: &input.attachments,
        },
    )
    .await
    .map_err(|e| chat_error("cord_chat_message_create", e))?;
    publish_sent(
        client,
        ctx,
        input.cord_id,
        sets,
        "cord_chat_message_create",
        created,
    )
    .await
}

/// Publish what a create or an edit did, then answer it: what it wrote as
/// [`CORD_CHAT_EVENT_METHOD`] to the space's audience, and any held edit it
/// dropped as that hold's push, or what it held as the hold's push; each hold
/// push goes to its author and deciders. A repeat, or a change that changed
/// nothing, publishes nothing but what it dropped.
async fn publish_sent<C: GenericClient + ?Sized, W: CordChatWrite>(
    client: &C,
    ctx: &ActionContext<'_>,
    cord_id: Uuid,
    sets: &CordSets,
    method: &str,
    sent: CordPostSent<W>,
) -> Result<Value, JsonrpcError> {
    let answer = to_cord_chat_sent_json(&sent);
    match sent {
        CordPostSent::Written(written) => {
            let (message, audience, dropped_holds) = written.into_parts();
            if let Some(audience) = audience {
                sets.queue_publish(
                    ctx.post_commit_effects,
                    cord_id,
                    audience,
                    CORD_CHAT_EVENT_METHOD,
                    to_cord_chat_event_params(cord_id, &message),
                );
            }
            for hold in &dropped_holds {
                queue_cord_hold_event(client, ctx, sets, method, hold).await?;
            }
        }
        CordPostSent::Waiting(held) => {
            if held.changed {
                queue_cord_hold_event(client, ctx, sets, method, &held.hold).await?;
            }
        }
    }
    Ok(answer)
}

/// A create's or an edit's written outcome: the message, who its push may
/// reach, and the held edits it dropped.
trait CordChatWrite {
    fn message(&self) -> &CordChatMessageRow;
    fn into_parts(
        self,
    ) -> (
        CordChatMessageRow,
        Option<CordPushAudience>,
        Vec<CordHoldRow>,
    );
}

impl CordChatWrite for CordChatMessageCreated {
    fn message(&self) -> &CordChatMessageRow {
        &self.message
    }

    fn into_parts(
        self,
    ) -> (
        CordChatMessageRow,
        Option<CordPushAudience>,
        Vec<CordHoldRow>,
    ) {
        (self.message, self.written, Vec::new())
    }
}

impl CordChatWrite for CordChatMessageEdited {
    fn message(&self) -> &CordChatMessageRow {
        &self.message
    }

    fn into_parts(
        self,
    ) -> (
        CordChatMessageRow,
        Option<CordPushAudience>,
        Vec<CordHoldRow>,
    ) {
        (self.message, self.written, self.dropped_holds)
    }
}

async fn handle_cord_chat_message_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordChatMessageUpdateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let updated = query_cord_chat_message_update(
        client,
        &CordChatMessageTarget {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            message_id: input.message_id,
        },
        &input.body,
    )
    .await
    .map_err(|e| chat_error("cord_chat_message_update", e))?;
    publish_sent(
        client,
        ctx,
        input.cord_id,
        sets,
        "cord_chat_message_update",
        updated,
    )
    .await
}

async fn handle_cord_chat_message_delete<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordChatMessageDeleteInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let deleted = query_cord_chat_message_delete(
        client,
        &CordChatMessageTarget {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            message_id: input.message_id,
        },
    )
    .await
    .map_err(|e| chat_error("cord_chat_message_delete", e))?;
    let message = &deleted.message;
    if let Some(written) = deleted.written {
        if written.moderated {
            audit_cord_event(
                client,
                ctx,
                Some(auth),
                CORD_CHAT_MESSAGE_DELETE_AUDIT_EVENT,
                json!({
                    "cord_id": input.cord_id,
                    "space_id": message.space_id,
                    "message_id": message.id,
                    "seq": message.seq,
                    "author_id": message.author_id,
                }),
            )
            .await?;
        }
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            written.audience,
            CORD_CHAT_EVENT_METHOD,
            to_cord_chat_event_params(input.cord_id, message),
        );
        for hold in &written.dropped_holds {
            queue_cord_hold_event(client, ctx, sets, "cord_chat_message_delete", hold).await?;
        }
    }
    Ok(json!({ "message": to_cord_chat_message_json(message) }))
}

async fn handle_cord_chat_reaction_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordChatReactionInput,
    emoji: &'static str,
    add: bool,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    let method = if add {
        "cord_chat_reaction_add"
    } else {
        "cord_chat_reaction_remove"
    };
    require_member(auth, input.cord_id)?;
    let set = query_cord_chat_reaction_set(
        client,
        &CordChatMessageTarget {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            message_id: input.message_id,
        },
        emoji,
        add,
    )
    .await
    .map_err(|e| chat_error(method, e))?;
    if let Some(audience) = set.written {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            audience,
            CORD_CHAT_REACTION_EVENT_METHOD,
            to_cord_chat_reaction_event_params(input.cord_id, &set.message),
        );
    }
    Ok(to_cord_chat_reaction_output(&set.message))
}

async fn handle_cord_chat_message_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordChatMessageListInput,
    page: CordChatMessagePage,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let listed =
        query_cord_chat_message_list(client, input.cord_id, input.space_id, auth.actor.id, page)
            .await
            .map_err(|e| chat_error("cord_chat_message_list", e))?;
    let messages: Vec<Value> = listed
        .messages
        .iter()
        .map(to_cord_chat_message_json)
        .collect();
    Ok(json!({ "messages": messages, "has_more": listed.has_more }))
}

async fn handle_cord_chat_read_set<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordChatReadSetInput,
    seq: i64,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let read_seq = query_cord_chat_read_set(
        client,
        &CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
        seq,
    )
    .await
    .map_err(|e| chat_error("cord_chat_read_set", e))?;
    Ok(json!({ "read_seq": read_seq }))
}

async fn handle_cord_chat_unread_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordChatUnreadListInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let unread = query_cord_chat_unread_list(client, input.cord_id, auth.actor.id)
        .await
        .map_err(|e| chat_error("cord_chat_unread_list", e))?;
    let spaces: Vec<Value> = unread.iter().map(to_cord_chat_unread_json).collect();
    Ok(json!({ "spaces": spaces }))
}

// -- Specs --------------------------------------------------------------------

/// The chat action specs, the create publishing to `sets`.
fn cord_chat_action_specs(sets: &CordSets) -> Vec<ActionSpec> {
    let update_sets = sets.clone();
    let delete_sets = sets.clone();
    let reaction_add_sets = sets.clone();
    let reaction_remove_sets = sets.clone();
    let sets = sets.clone();
    let space_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
    ];
    let message_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
        ("message_id", IdAccess::Bound { to: "cord_id" }),
    ];
    vec![
        ActionSpec::with_side_effects(
            "cord_chat_message_create",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_chat_message_create_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_chat_message_create(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
            ("attachments[].hash", IdAccess::Own(IdAccessGrain::Actor)),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_chat_message_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, page) = parse_cord_chat_message_list_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_chat_message_list(auth, &input, page))
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_chat_message_update",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = update_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_chat_message_update_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_chat_message_update(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(message_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_chat_message_delete",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = delete_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordChatMessageDeleteInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_chat_message_delete(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(message_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_chat_reaction_add",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = reaction_add_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, emoji) = parse_cord_chat_reaction_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_chat_reaction_set(auth, &input, emoji, true, &sets)
                    )
                })
            }),
        )
        .with_id_access(message_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_chat_reaction_remove",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = reaction_remove_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, emoji) = parse_cord_chat_reaction_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_chat_reaction_set(auth, &input, emoji, false, &sets)
                    )
                })
            }),
        )
        .with_id_access(message_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_chat_read_set",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, seq) = parse_cord_chat_read_set_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_chat_read_set(auth, &input, seq))
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_chat_unread_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordChatUnreadListInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_chat_unread_list(auth, &input))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Member)])
        .with_rate_limit(RateLimitClass::Account),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cord_attachments::CORD_ATTACHMENT_NAME_MAX;
    use crate::cord_chat_queries::CORD_CHAT_MESSAGE_MAX;
    use crate::cord_reactions::CORD_REACTION_EMOJIS;
    use fuz_http::{INVALID_PARAMS_MESSAGE, JsonrpcErrorCode};

    const CORD_ID: &str = "11111111-1111-4111-8111-111111111111";
    const SPACE_ID: &str = "33333333-3333-4333-8333-333333333333";
    const NONCE: &str = "44444444-4444-4444-8444-444444444444";

    #[test]
    fn specs_declare_their_auth_effects_and_budgets() {
        let specs = CordChat::new(CordSets::detached()).action_specs();
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(
            methods,
            [
                "cord_chat_message_create",
                "cord_chat_message_list",
                "cord_chat_message_update",
                "cord_chat_message_delete",
                "cord_chat_reaction_add",
                "cord_chat_reaction_remove",
                "cord_chat_read_set",
                "cord_chat_unread_list",
            ]
        );
        let [
            create,
            list,
            update,
            delete,
            reaction_add,
            reaction_remove,
            read_set,
            unread_list,
        ] = specs.as_slice()
        else {
            panic!("the chat specs");
        };
        for write in [create, update, delete, reaction_add, reaction_remove] {
            assert!(write.side_effects, "{}", write.method);
            assert_eq!(
                write.auth.credentials,
                CredentialGate::SESSION_ONLY,
                "{}",
                write.method
            );
            assert_eq!(
                write.rate_limit,
                Some(RateLimitClass::Mutation),
                "{}",
                write.method
            );
        }
        assert!(!list.side_effects);
        assert_eq!(list.auth.credentials, CredentialGate::Any);
        assert_eq!(list.rate_limit, Some(RateLimitClass::Account));
        assert!(read_set.side_effects);
        assert_eq!(read_set.auth.credentials, CredentialGate::Any);
        assert_eq!(read_set.rate_limit, Some(RateLimitClass::Mutation));
        assert!(!unread_list.side_effects);
        assert_eq!(unread_list.auth.credentials, CredentialGate::Any);
        assert_eq!(unread_list.rate_limit, Some(RateLimitClass::Account));
        for spec in &specs {
            assert_eq!(spec.auth.roles, None, "{}", spec.method);
            assert!(spec.auth.needs_actor(), "{}", spec.method);
        }
    }

    fn assert_refused(
        result: Result<impl std::fmt::Debug, JsonrpcError>,
        reason: Option<&str>,
        case: &str,
    ) {
        let err = result.expect_err(case);
        assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{case}");
        assert_eq!(err.message, INVALID_PARAMS_MESSAGE, "{case}");
        assert_eq!(
            err.data,
            reason.map(|reason| json!({ "reason": reason })),
            "{case}"
        );
    }

    /// Every refusal of `body`: missing, `null`, a non-string, and too long,
    /// whatever follows it; and blank, with no file, once every field has
    /// passed.
    #[test]
    fn every_body_refusal_carries_its_reason() {
        let too_long = "x".repeat(CORD_CHAT_MESSAGE_MAX + 1);
        let cases = [
            ("missing", None),
            ("null", Some(Value::Null)),
            ("a number", Some(json!(42))),
            ("too long", Some(json!(too_long))),
        ];
        for (case, body) in cases {
            let mut params = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "nonce": "?" });
            if let Some(body) = body {
                params["body"] = body;
            }
            assert_refused(
                parse_cord_chat_message_create_params(&params),
                Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
                case,
            );
        }
        for body in ["", " \n ", "\u{200B}\u{200D}"] {
            let params =
                json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": body, "nonce": NONCE });
            assert_refused(
                parse_cord_chat_message_create_params(&params),
                Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
                body,
            );
            // the blank check comes after the fields, as the twin's input check
            // runs once they pass: a bad nonce or file list wins
            for bad in [json!({ "nonce": "?" }), json!({ "attachments": [] })] {
                let mut params = params.clone();
                for (key, value) in bad.as_object().expect("an object") {
                    params[key] = value.clone();
                }
                let reason = params
                    .get("attachments")
                    .map(|_| ERROR_CORD_CHAT_ATTACHMENT_INVALID);
                assert_refused(
                    parse_cord_chat_message_create_params(&params),
                    reason,
                    &params.to_string(),
                );
            }
        }
    }

    const HASH: &str = "blake3:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262";

    fn attachment() -> Value {
        json!({ "hash": HASH, "name": "photo.jpg", "content_type": "image/jpeg" })
    }

    /// A file list: 1 to the cap, each file's three fields valid; with one, a
    /// blank body is the empty string.
    #[test]
    fn a_create_takes_files_and_then_a_blank_body() {
        let parsed = parse_cord_chat_message_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "body": " \u{200B} ",
            "nonce": NONCE,
            "attachments": vec![attachment(); CORD_ATTACHMENT_MAX],
        }))
        .expect("parses");
        assert_eq!(parsed.body, "");
        assert_eq!(parsed.attachments.len(), CORD_ATTACHMENT_MAX);
        assert_eq!(
            parsed.attachments[0],
            CordAttachmentDraft {
                hash: HASH.to_owned(),
                name: "photo.jpg".to_owned(),
                content_type: "image/jpeg".to_owned(),
            }
        );
        let named = parse_cord_chat_message_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "body": "look",
            "nonce": NONCE,
            "attachments": [{ "hash": HASH, "name": "  notes.pdf ", "content_type": "application/pdf" }],
        }))
        .expect("parses");
        assert_eq!(named.attachments[0].name, "notes.pdf");
    }

    /// Every refusal of `attachments` carries its reason.
    #[test]
    fn every_attachment_refusal_carries_its_reason() {
        let with = |field: &str, value: Value| {
            let mut file = attachment();
            file[field] = value;
            json!([file])
        };
        let mut extra = attachment();
        extra["size"] = json!(1);
        for attachments in [
            Value::Null,
            json!({}),
            json!([]),
            json!(vec![attachment(); CORD_ATTACHMENT_MAX + 1]),
            json!(["x"]),
            json!([extra]),
            json!([{ "name": "a", "content_type": "a/b" }]),
            with(
                "hash",
                json!("blake3:AF1349B9F5F9A1A6A0404DEA36DCC9499BCB25C9ADC112B7CC9A93CAE41F3262"),
            ),
            with(
                "hash",
                json!("sha256:af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"),
            ),
            with("hash", json!(7)),
            with("name", json!("")),
            with("name", json!("a\u{202E}b")),
            with("name", json!("x".repeat(CORD_ATTACHMENT_NAME_MAX + 1))),
            with("content_type", json!("Image/JPEG")),
            with("content_type", json!("image/jpeg; q=1")),
            with("content_type", Value::Null),
        ] {
            let params = json!({
                "cord_id": CORD_ID,
                "space_id": SPACE_ID,
                "body": "x",
                "nonce": NONCE,
                "attachments": attachments,
            });
            assert_refused(
                parse_cord_chat_message_create_params(&params),
                Some(ERROR_CORD_CHAT_ATTACHMENT_INVALID),
                &params.to_string(),
            );
        }
    }

    /// An unknown key, or a bad field ahead of `body` in the twin's order, is
    /// refused with no reason, whatever the body; so is a bad `nonce` behind
    /// a good body (a bad body's reason wins over it: the body cases above
    /// carry a bad nonce).
    #[test]
    fn fields_but_the_body_refuse_with_no_reason() {
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x", "nonce": NONCE, "extra": 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "", "extra": 1 }),
            json!({ "space_id": SPACE_ID, "body": "" }),
            json!({ "cord_id": CORD_ID, "body": "x" }),
            json!({ "cord_id": CORD_ID, "space_id": "not-a-uuid", "body": "" }),
            // a valid body, then a missing or bad nonce
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x", "nonce": null }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x", "nonce": 7 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x", "nonce": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "x", "nonce": "a b" }),
        ] {
            assert_refused(
                parse_cord_chat_message_create_params(&params),
                None,
                &params.to_string(),
            );
        }
    }

    #[test]
    fn every_edit_body_refusal_carries_its_reason() {
        const MESSAGE_ID: &str = "55555555-5555-4555-8555-555555555555";
        let too_long = "x".repeat(CORD_CHAT_MESSAGE_MAX + 1);
        for body in [Value::Null, json!(42), json!(too_long)] {
            assert_refused(
                parse_cord_chat_message_update_params(&json!({
                    "cord_id": CORD_ID,
                    "space_id": SPACE_ID,
                    "message_id": MESSAGE_ID,
                    "body": body,
                })),
                Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
                &body.to_string(),
            );
        }
        // the fields ahead of `body`, and an unknown key, carry none
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "message_id": "x", "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "message_id": MESSAGE_ID, "body": "", "nonce": "n" }),
        ] {
            assert_refused(
                parse_cord_chat_message_update_params(&params),
                None,
                &params.to_string(),
            );
        }
        let parsed = parse_cord_chat_message_update_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "message_id": MESSAGE_ID,
            "body": "  edited \n",
        }))
        .expect("parses");
        assert_eq!(parsed.body, "edited");
        // a blank body reads as empty, which the query allows only on a
        // message with a file
        for blank in [" \n ", "\u{200B}"] {
            let parsed = parse_cord_chat_message_update_params(&json!({
                "cord_id": CORD_ID,
                "space_id": SPACE_ID,
                "message_id": MESSAGE_ID,
                "body": blank,
            }))
            .expect("parses");
            assert_eq!(parsed.body, "");
        }
        assert_eq!(
            parsed.message_id,
            Uuid::from_u128(0x5555_5555_5555_4555_8555_5555_5555_5555)
        );
    }

    #[test]
    fn a_valid_create_parses_trimmed() {
        let parsed = parse_cord_chat_message_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "body": "  hello\nthere  ",
            "nonce": NONCE,
            "acting": "22222222-2222-4222-9222-222222222222",
        }))
        .expect("parses");
        assert_eq!(parsed.body, "hello\nthere");
        assert_eq!(parsed.nonce, NONCE);
        assert_eq!(
            parsed.space_id,
            Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333)
        );
    }

    #[test]
    fn a_list_reads_its_page() {
        let (_, page) = parse_cord_chat_message_list_params(json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
        }))
        .expect("parses");
        assert_eq!(
            page,
            CordChatMessagePage {
                before_seq: None,
                after_seq: None,
                limit: CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT,
            }
        );
        let (_, page) = parse_cord_chat_message_list_params(json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "before_seq": 40,
            "after_seq": 0,
            "limit": CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
        }))
        .expect("parses");
        assert_eq!(
            page,
            CordChatMessagePage {
                before_seq: Some(40),
                after_seq: Some(0),
                limit: CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
            }
        );
    }

    #[test]
    fn a_bad_list_input_refuses_with_no_reason() {
        let max = CORD_CHAT_MESSAGE_LIST_LIMIT_MAX;
        for params in [
            json!({ "cord_id": CORD_ID }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "extra": 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "limit": 0 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "limit": max + 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "limit": 1.5 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "before_seq": -1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "after_seq": null }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "after_seq": "3" }),
        ] {
            assert_refused(
                parse_cord_chat_message_list_params(params.clone()),
                None,
                &params.to_string(),
            );
        }
    }

    #[test]
    fn a_read_set_reads_its_seq() {
        let (input, seq) = parse_cord_chat_read_set_params(json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "seq": 12,
        }))
        .expect("parses");
        assert_eq!(seq, 12);
        assert_eq!(
            input.space_id,
            Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333)
        );
        let (_, seq) = parse_cord_chat_read_set_params(json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "seq": 0,
        }))
        .expect("parses");
        assert_eq!(seq, 0);
    }

    #[test]
    fn a_bad_read_set_input_refuses_with_no_reason() {
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID }),
            json!({ "cord_id": CORD_ID, "seq": 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "seq": 1, "extra": 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "seq": -1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "seq": 1.5 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "seq": null }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "seq": "3" }),
        ] {
            assert_refused(
                parse_cord_chat_read_set_params(params.clone()),
                None,
                &params.to_string(),
            );
        }
    }

    #[test]
    fn unread_json_carries_the_marker_and_count() {
        assert_eq!(
            to_cord_chat_unread_json(&CordChatUnread {
                space_id: Uuid::from_u128(2),
                last_seq: 9,
                read_seq: 4,
                unread: 3,
                mentions: 1,
            }),
            json!({
                "space_id": Uuid::from_u128(2),
                "last_seq": 9,
                "read_seq": 4,
                "unread": 3,
                "mentions": 1,
            })
        );
    }

    #[test]
    fn errors_map_to_their_reasons() {
        let reason = |e| {
            chat_error("m", e)
                .data
                .and_then(|d| d.get("reason").cloned())
        };
        assert_eq!(
            reason(CordChatError::CordNotFound),
            Some(json!("cord_not_found"))
        );
        assert_eq!(
            reason(CordChatError::SpaceNotFound),
            Some(json!(ERROR_CORD_SPACE_NOT_FOUND))
        );
        assert_eq!(
            reason(CordChatError::MessageNotFound),
            Some(json!(ERROR_CORD_CHAT_MESSAGE_NOT_FOUND))
        );
        assert_eq!(
            reason(CordChatError::MessageForbidden),
            Some(json!(ERROR_CORD_CHAT_MESSAGE_FORBIDDEN))
        );
        assert_eq!(
            reason(CordChatError::BodyBlank),
            Some(json!(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID))
        );
        assert_eq!(
            chat_error("m", CordChatError::BodyBlank).code,
            JsonrpcErrorCode::InvalidParams
        );
        assert_eq!(
            reason(CordChatError::AttachmentNotHeld),
            Some(json!(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD))
        );
    }

    #[test]
    fn message_json_carries_its_place_and_author() {
        let message = CordChatMessageRow {
            id: Uuid::from_u128(1),
            space_id: Uuid::from_u128(2),
            seq: 7,
            author_id: None,
            body: "hi".to_owned(),
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            edited_at: None,
            deleted_at: None,
            deleted_by: Some(Uuid::from_u128(3)),
            nonce: "n".to_owned(),
            revision: 2,
            deleted_by_author: Some(false),
            mentions: vec![Uuid::from_u128(4), Uuid::from_u128(5)],
            reaction_revision: 3,
            reactions: vec![CordChatReaction {
                emoji: CORD_REACTION_EMOJIS[1],
                actor_ids: vec![Uuid::from_u128(6), Uuid::from_u128(4)],
            }],
            attachments: vec![CordAttachment {
                ordinal: 0,
                name: "photo.jpg".to_owned(),
                content_type: "image/jpeg".to_owned(),
                size: 1234,
            }],
        };
        let reactions = json!([{
            "emoji": "\u{2764}\u{FE0F}",
            "actor_ids": [Uuid::from_u128(6), Uuid::from_u128(4)],
        }]);
        assert_eq!(
            to_cord_chat_message_json(&message),
            json!({
                "id": Uuid::from_u128(1),
                "space_id": Uuid::from_u128(2),
                "seq": 7,
                "author_id": null,
                "body": "hi",
                "created_at": "2026-01-01T00:00:00Z",
                "edited_at": null,
                "deleted_at": null,
                "nonce": "n",
                "revision": 2,
                "deleted_by_author": false,
                "mentions": [Uuid::from_u128(4), Uuid::from_u128(5)],
                "reaction_revision": 3,
                "reactions": reactions,
                "attachments": [{
                    "ordinal": 0,
                    "name": "photo.jpg",
                    "content_type": "image/jpeg",
                    "size": 1234,
                }],
            })
        );
        assert_eq!(
            to_cord_chat_event_params(Uuid::from_u128(9), &message),
            json!({
                "cord_id": Uuid::from_u128(9),
                "space_id": Uuid::from_u128(2),
                "message": to_cord_chat_message_json(&message),
            })
        );
        assert_eq!(
            to_cord_chat_reaction_event_params(Uuid::from_u128(9), &message),
            json!({
                "cord_id": Uuid::from_u128(9),
                "space_id": Uuid::from_u128(2),
                "message_id": Uuid::from_u128(1),
                "seq": 7,
                "reaction_revision": 3,
                "reactions": reactions,
            })
        );
    }

    #[test]
    fn a_reaction_takes_only_the_palettes_emoji() {
        const MESSAGE_ID: &str = "55555555-5555-4555-8555-555555555555";
        let params = |emoji: Value| {
            json!({
                "cord_id": CORD_ID,
                "space_id": SPACE_ID,
                "message_id": MESSAGE_ID,
                "emoji": emoji,
            })
        };
        for emoji in CORD_REACTION_EMOJIS {
            let (input, parsed) =
                parse_cord_chat_reaction_params(params(json!(emoji))).expect("parses");
            assert_eq!(parsed, emoji);
            assert_eq!(
                input.message_id,
                Uuid::from_u128(0x5555_5555_5555_4555_8555_5555_5555_5555)
            );
        }
        // the heart without its variation selector, another emoji, text,
        // padding, and a non-string, each with no reason
        for emoji in [
            json!("\u{2764}"),
            json!("\u{1F44E}"),
            json!("+1"),
            json!(" \u{1F44D}"),
            json!(""),
            json!(1),
            Value::Null,
        ] {
            assert_refused(
                parse_cord_chat_reaction_params(params(emoji.clone())),
                None,
                &emoji.to_string(),
            );
        }
        let mut extra = params(json!(CORD_REACTION_EMOJIS[0]));
        extra["body"] = json!("x");
        assert_refused(
            parse_cord_chat_reaction_params(extra),
            None,
            "an unknown key",
        );
    }
}
