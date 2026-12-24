//! Cord's hold verbs: reading and deciding what waits for approval
//! ([`crate::cord_approval`], [`crate::cord_hold_queries`]).
//!
//! Kind-neutral: they mount when a kind that holds is mounted, chat or the
//! forum ([`crate::cord_kinds::CordKinds::action_specs`]), and reach the kind
//! through its hooks to check words and to write what's approved.
//!
//! - `cord_hold_find`: any member. The holds of a cord, or of one of its
//!   spaces (`space_id`), that keep their words, waiting or refused, each
//!   marked by its `state`, oldest first: an owner or steward reads every
//!   one in the spaces they see, which is all of them, and anyone else their
//!   own. Answers `{holds}`.
//! - `cord_hold_approve`: an owner or steward, never of their own hold, one
//!   waiting or one refused, which undoes the refusal. Names the `revision`
//!   they read; the hold's author writes it now, through the kind's ordinary
//!   write as them, their own gate checked afresh (someone who left, was
//!   banned, or can no longer see the space is
//!   `cord_hold_author_cannot_post`), the hold taken as the last step before
//!   the write writes (one changed since, by new words or a refusal, is
//!   `cord_hold_changed`). The kind publishes what it wrote as its ordinary
//!   event, and the hold's push goes out as approved. Audited as
//!   [`CORD_HOLD_APPROVE_AUDIT_EVENT`].
//! - `cord_hold_refuse`: an owner or steward, never of their own hold, one
//!   waiting. Names the `revision` they read, as approval does: a hold at
//!   another is `cord_hold_changed`, before whether it's refused already is
//!   weighed, so a second decider reading a stale copy learns it changed
//!   rather than that it's gone; refused already at the revision named is
//!   `cord_hold_not_found`. Its words and files stay for its author to copy,
//!   change, or dismiss, until the attachment sweep erases them
//!   ([`crate::cord_hold_queries`] §A refusal keeps the words); its nonce
//!   stays, so a stale retry is `cord_post_not_approved`. Audited as
//!   [`CORD_HOLD_REFUSE_AUDIT_EVENT`], never with the words. Its author hears
//!   only that it wasn't approved, nothing of who decided.
//! - `cord_hold_withdraw`: its author, of one waiting or refused (a
//!   dismissal). Its words and files are erased at once. Not audited.
//! - `cord_hold_update`: its author. Replaces the words (`body`, the kind's
//!   rules for it, its reason the kind's, and `title` when given, under the
//!   forum's title rules, `cord_forum_thread_title_invalid` for a hold that
//!   carries none: only a held thread and a held edit of an opening post
//!   do), bumping its `revision`: a waiting one's (the same words change
//!   nothing), or a refused one's, which sends it again as waiting, under the
//!   cap. Absent, `title` stays as held. A held edit changed back to its
//!   post's own words, title included, is withdrawn instead, waiting or
//!   refused, since nothing is left to approve: it answers the hold
//!   withdrawn and pushes it (`CordKinds::hold_edit_is_written`).
//! - `cord_hold_context_find`: any member, of holds they may read, by the
//!   list's rule. What a decision on each of `hold_ids`, one to
//!   [`CORD_HOLD_CONTEXT_IDS_MAX`] of the cord's holds, each kept once, needs
//!   from the written posts ([`crate::cord_hold_queries`] §What a hold is
//!   about): `{contexts}`, each `{hold_id, thread_title, replaces, answers}`,
//!   oldest hold first. Read apart from the holds, so no list or push carries
//!   it. A hold the caller can't read, of another cord, or gone (withdrawn,
//!   approved, expired, its space deleted, its author out of the cord) is
//!   left out, as one that's about nothing written is (a new chat message, a
//!   held thread), and nothing tells those apart. Each kind reads its own,
//!   one read per table for the whole batch (`CordKinds::hold_contexts`).
//!   The reads run at READ COMMITTED, each its own snapshot, so a decision
//!   landing meanwhile may pair a hold read just before it with what it
//!   wrote; its push says the hold is gone.
//!
//! The decisions and the author's own verbs answer `{hold}`, the hold as it
//! leaves them, at the revision their change made
//! ([`crate::cord_hold_queries`] §The revision), and, when they changed it,
//! push it as
//! [`CORD_HOLD_EVENT_METHOD`] to its author and the cord's live owners and
//! stewards alone, whoever else sees the space.
//!
//! **Masks**, in order: the cord (`cord_not_found` to anyone outside it, by
//! the request's snapshot and then the role read afresh), the space
//! (`cord_space_not_found` for one that isn't a live space they see, of a
//! kind that holds), then the hold (`cord_hold_not_found` for one the space
//! doesn't hold, one whose words are erased, one already refused to a
//! refusal at the revision it names, and another member's to anyone but its
//! deciders, and to its deciders for the author's own verbs). Deciding one's
//! own hold is `cord_hold_own`, after the masks, then a decision naming
//! another revision is `cord_hold_changed`. For a decision, one's own is any
//! hold written by an actor of the caller's account; reading, withdrawing,
//! and updating one as its author go by the actor.
//!
//! **Locks.** Approval reads the hold with no lock, then locks the decider's
//! and the author's accounts `FOR KEY SHARE` in id order (lib.rs §Lock order,
//! step 4), reads the decider's role and the space afresh, then runs the kind's
//! write as the author, which takes the hold as its last step before it writes
//! ([`crate::cord_space_write`] §Approval). A refusal and the author's own
//! verbs lock their caller's account, read the gate afresh, and lock the hold
//! `FOR UPDATE` last (after step 10).
//!
//! **Credentials.** A cookie session only, every one: the list shows words
//! nobody else has read yet, which read like the cord live, and the contexts
//! stand beside them, read by the same rule; a decision
//! publishes another member's words or keeps them from everyone; and the
//! author's verbs speak in their name.
//!
//! **Budgets.** The writes charge the per-account mutation budget, the list
//! and the contexts the per-account one.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, action_handler};
use fuz_auth::actor_queries::query_actor_on_account;
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
use fuz_cell::CellError;
use fuz_http::{
    InputShape, JsonrpcError, conflict, forbidden, internal_error_with_source,
    invalid_input_params, not_found, parse_strict_params, parse_uuid_param, reject_unknown_keys,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_account_lock::query_accounts_lock;
use crate::cord_actions::{audit_cord_event, cord_not_found};
use crate::cord_attachments::CordAttachment;
use crate::cord_authz::CordRole;
use crate::cord_forum_actions::ERROR_CORD_FORUM_THREAD_TITLE_INVALID;
use crate::cord_forum_queries::validate_cord_forum_thread_title;
use crate::cord_hold_queries::{
    CordHoldAnswers, CordHoldContext, CordHoldError, CordHoldReplaces, CordHoldRow, CordHoldState,
    CordHoldTaking, cord_hold_approved, query_cord_hold_close, query_cord_hold_deciders,
    query_cord_hold_get, query_cord_hold_lock, query_cord_hold_reopen, query_cord_hold_words_set,
    query_cord_holds_for_reader,
};
use crate::cord_kinds::CordKinds;
use crate::cord_member_actions::require_member;
use crate::cord_member_queries::query_cord_member_role;
use crate::cord_sets::{CordPushAudience, CordSets};
use crate::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use crate::cord_space_queries::{CordSpaceRow, query_cord_space_get, query_cord_spaces_by_id};
use crate::cord_space_write::CordSpaceWriter;

/// Error reason: no hold the caller may read has that id in the space, or
/// it's no longer there to act on.
pub const ERROR_CORD_HOLD_NOT_FOUND: &str = "cord_hold_not_found";
/// Error reason: nobody decides their own held post.
pub const ERROR_CORD_HOLD_OWN: &str = "cord_hold_own";
/// Error reason: the held post changed since the decider read it, such as by
/// its author's new words or another decider's refusal.
pub const ERROR_CORD_HOLD_CHANGED: &str = "cord_hold_changed";
/// Error reason: the held post's author can no longer post there: they left
/// the cord, were removed or banned, or can no longer see the space.
pub const ERROR_CORD_HOLD_AUTHOR_CANNOT_POST: &str = "cord_hold_author_cannot_post";
/// Error reason: the author already has as many posts waiting in the cord as
/// they may (`CORD_HOLD_PER_AUTHOR_MAX`), so another can't wait, nor a
/// refused one be sent again.
pub const ERROR_CORD_HOLD_LIMIT_REACHED: &str = "cord_hold_limit_reached";
/// Error reason: a create repeats the nonce of a post that wasn't approved:
/// refused, or withdrawn by its author.
pub const ERROR_CORD_POST_NOT_APPROVED: &str = "cord_post_not_approved";

/// The most holds one `cord_hold_context_find` names.
///
/// Enough for a page of what waits, with room for a cap's worth of one
/// author's; a reader with more asks in batches. The TS twin is
/// `CORD_HOLD_CONTEXT_IDS_MAX` in `cord_action_specs.ts`.
pub const CORD_HOLD_CONTEXT_IDS_MAX: usize = 50;

/// The notification a hold's change pushes to its author and the cord's live
/// owners and stewards.
///
/// Its params are `{cord_id, space_id, hold}`, the hold as it stands: waiting
/// or refused with its words, or gone with them erased.
///
/// The TS twin is `cord_hold_event_action_spec` in `cord_action_specs.ts`.
pub const CORD_HOLD_EVENT_METHOD: &str = "cord_hold_event";

/// The audit event of a hold approved: `{cord_id, space_id, hold_id,
/// author_id, act, edits_id}`, never the words.
pub const CORD_HOLD_APPROVE_AUDIT_EVENT: &str = "cord_hold_approve";

/// The audit event of a hold refused, shaped as
/// [`CORD_HOLD_APPROVE_AUDIT_EVENT`]'s, never the words.
pub const CORD_HOLD_REFUSE_AUDIT_EVENT: &str = "cord_hold_refuse";

// -- Wire inputs --------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordHoldFindInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_uuid")]
    space_id: Option<Uuid>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_hold_context_find`; `hold_ids` is bounded and kept
/// once each by [`parse_cord_hold_context_find_params`].
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordHoldContextFindInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid_vec")]
    hold_ids: Vec<Uuid>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// Decode `cord_hold_context_find`'s params: one to
/// [`CORD_HOLD_CONTEXT_IDS_MAX`] holds, each kept once, in the order first
/// named.
fn parse_cord_hold_context_find_params(
    params: Value,
) -> Result<CordHoldContextFindInput, JsonrpcError> {
    let mut input: CordHoldContextFindInput = parse_strict_params(params)?;
    if !(1..=CORD_HOLD_CONTEXT_IDS_MAX).contains(&input.hold_ids.len()) {
        return Err(invalid_input_params(
            &format!("'hold_ids' names 1 to {CORD_HOLD_CONTEXT_IDS_MAX} holds"),
            None,
        ));
    }
    let mut hold_ids: Vec<Uuid> = Vec::with_capacity(input.hold_ids.len());
    for hold_id in input.hold_ids {
        if !hold_ids.contains(&hold_id) {
            hold_ids.push(hold_id);
        }
    }
    input.hold_ids = hold_ids;
    Ok(input)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordHoldApproveInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    hold_id: Uuid,
    // the twin's integer schema: any integral spelling, never negative
    #[serde(deserialize_with = "fuz_http::deserialize_wire_int")]
    revision: u32,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordHoldRefuseInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    hold_id: Uuid,
    // the twin's integer schema: any integral spelling, never negative
    #[serde(deserialize_with = "fuz_http::deserialize_wire_int")]
    revision: u32,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_hold_withdraw`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordHoldInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    hold_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_hold_update`. Decoded by hand
/// ([`parse_cord_hold_update_params`]): `body` is a string here, and the
/// kind's rules, with its reason, are applied once the hold is read; `title`
/// is checked by the forum's title rules here, as the twin's schema does, and
/// whether the hold carries one once it's read.
#[derive(Debug)]
struct CordHoldUpdateInput {
    cord_id: Uuid,
    space_id: Uuid,
    hold_id: Uuid,
    body: String,
    /// Validated and trimmed ([`validate_cord_forum_thread_title`]); `None`
    /// leaves the held title as it is.
    title: Option<String>,
}

/// The keys of `CordHoldUpdateInput`'s TS twin.
const CORD_HOLD_UPDATE_KEYS: &[&str] =
    &["cord_id", "space_id", "hold_id", "body", "title", "acting"];

fn parse_cord_hold_update_params(params: &Value) -> Result<CordHoldUpdateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_HOLD_UPDATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let hold_id = parse_uuid_param(params, "hold_id")?;
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_input_params("body must be a string", None))?
        .to_owned();
    // absent leaves it; a null is refused, as the twin's `optional` refuses it
    let title = match params.get("title") {
        None => None,
        Some(title) => {
            let invalid = |detail: &str| {
                invalid_input_params(detail, Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID))
            };
            let title = title
                .as_str()
                .ok_or_else(|| invalid("title must be a string"))?;
            Some(
                validate_cord_forum_thread_title(title)
                    .map_err(|e| invalid(&format!("the title: {e}")))?,
            )
        }
    };
    Ok(CordHoldUpdateInput {
        cord_id,
        space_id,
        hold_id,
        body,
        title,
    })
}

// -- Wire outputs -------------------------------------------------------------

/// A held post's files: `CordChatAttachmentJson`'s shape, each `{ordinal,
/// name, content_type, size}`, read through the held-file route.
fn to_cord_hold_attachments_json(attachments: &[CordAttachment]) -> Value {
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

/// A hold as its author and deciders see it: `CordHoldJson` in
/// `cord_action_specs.ts`.
#[must_use]
pub fn to_cord_hold_json(hold: &CordHoldRow) -> Value {
    json!({
        "id": hold.id,
        "cord_id": hold.cord_id,
        "space_id": hold.space_id,
        "author_id": hold.author_id,
        "act": hold.act.as_str(),
        "parent_id": hold.parent_id,
        "thread_id": hold.thread_id,
        "edits_id": hold.edits_id,
        "edits_revision": hold.edits_revision,
        "title": hold.title,
        "body": hold.body,
        "nonce": hold.nonce,
        "attachments": to_cord_hold_attachments_json(&hold.attachments),
        "revision": hold.revision,
        "state": hold.state.as_str(),
        "created_at": hold.created_at,
        "updated_at": hold.updated_at,
    })
}

/// What a hold is about, as `cord_hold_context_find` answers it:
/// `CordHoldContextJson` in `cord_action_specs.ts`.
#[must_use]
pub fn to_cord_hold_context_json(context: &CordHoldContext) -> Value {
    json!({
        "hold_id": context.hold_id,
        "thread_title": context.thread_title,
        "replaces": context.replaces.as_ref().map(|replaces: &CordHoldReplaces| json!({
            "title": replaces.title,
            "body": replaces.body,
            "attachment_count": replaces.attachment_count,
        })),
        "answers": context.answers.as_ref().map(|answers: &CordHoldAnswers| json!({
            "post_id": answers.post_id,
            "author_id": answers.author_id,
            "body": answers.body,
            "deleted": answers.deleted,
        })),
    })
}

/// Once the request's transaction commits, push `hold` as
/// [`CORD_HOLD_EVENT_METHOD`] to its author and the cord's live owners and
/// stewards (module doc). Reads the deciders now, in the transaction.
///
/// # Errors
///
/// The spine's internal error on a driver failure.
pub(crate) async fn queue_cord_hold_event<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    sets: &CordSets,
    method: &str,
    hold: &CordHoldRow,
) -> Result<(), JsonrpcError> {
    let mut audience = query_cord_hold_deciders(client, hold.cord_id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    if !audience.contains(&hold.author_id) {
        audience.push(hold.author_id);
    }
    sets.queue_publish(
        ctx.post_commit_effects,
        hold.cord_id,
        CordPushAudience::Actors(audience),
        CORD_HOLD_EVENT_METHOD,
        json!({
            "cord_id": hold.cord_id,
            "space_id": hold.space_id,
            "hold": to_cord_hold_json(hold),
        }),
    );
    Ok(())
}

// -- Helpers ------------------------------------------------------------------

pub(crate) fn hold_not_found() -> JsonrpcError {
    not_found("held post", Some(ERROR_CORD_HOLD_NOT_FOUND))
}

fn space_not_found() -> JsonrpcError {
    not_found("cord space", Some(ERROR_CORD_SPACE_NOT_FOUND))
}

/// A hold's refusal as the wire words it.
pub(crate) fn hold_error(method: &str, e: CordHoldError) -> JsonrpcError {
    match e {
        CordHoldError::NotFound => hold_not_found(),
        CordHoldError::LimitReached => conflict(
            "you have as many posts waiting as you may; wait for some to be looked at",
            Some(ERROR_CORD_HOLD_LIMIT_REACHED),
        ),
        CordHoldError::Changed => conflict(
            "the held post changed since it was read",
            Some(ERROR_CORD_HOLD_CHANGED),
        ),
        CordHoldError::Db(e) => internal_error_with_source(method, &e),
    }
}

/// A create repeating the nonce of a post that wasn't approved.
pub(crate) fn post_not_approved() -> JsonrpcError {
    conflict(
        "that post wasn't approved",
        Some(ERROR_CORD_POST_NOT_APPROVED),
    )
}

/// The approval path's refusal of an author who can no longer post there.
pub(crate) fn author_cannot_post() -> JsonrpcError {
    conflict(
        "the post's author can no longer post there",
        Some(ERROR_CORD_HOLD_AUTHOR_CANNOT_POST),
    )
}

fn own_hold() -> JsonrpcError {
    forbidden("nobody decides their own post", Some(ERROR_CORD_HOLD_OWN))
}

/// Whether `hold` is the caller's own, for a decision: whether its author is
/// an actor of the caller's account, whichever of its actors is acting. A
/// purged author is on no account. A plain read, since an actor never
/// changes accounts.
async fn is_own_hold<C: GenericClient + ?Sized>(
    client: &C,
    method: &str,
    auth: &RequestActorContext,
    hold: &CordHoldRow,
) -> Result<bool, JsonrpcError> {
    query_actor_on_account(client, &hold.author_id, &auth.account.id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))
}

/// The caller's role read afresh and the space they name, a live space they
/// see of a kind that holds: the first two masks (module doc §Masks).
async fn caller_space<C: GenericClient + ?Sized>(
    client: &C,
    method: &str,
    auth: &RequestActorContext,
    cord_id: Uuid,
    space_id: Uuid,
    kinds: &CordKinds,
) -> Result<(CordRole, CordSpaceRow), JsonrpcError> {
    let role = query_cord_member_role(client, cord_id, auth.actor.id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?
        .ok_or_else(cord_not_found)?;
    let space = query_cord_space_get(client, cord_id, space_id, auth.actor.id, kinds.mounts())
        .await
        .map_err(|e| internal_error_with_source(method, &e))?
        .filter(|space| kinds.holds(space.kind))
        .ok_or_else(space_not_found)?;
    Ok((role, space))
}

/// Lock `FOR KEY SHARE`, in id order, the accounts of `actor_ids`, answering
/// each actor's account in their order; an actor gone (purged) answers
/// `None`.
async fn lock_actor_accounts<C: GenericClient + ?Sized>(
    client: &C,
    actor_ids: &[Uuid],
) -> Result<Vec<Option<Uuid>>, CellError> {
    let rows = client
        .query(
            "SELECT id, account_id FROM actor WHERE id = ANY($1)",
            &[&actor_ids],
        )
        .await?;
    let accounts: Vec<(Uuid, Uuid)> = rows.iter().map(|row| (row.get(0), row.get(1))).collect();
    let mut account_ids: Vec<Uuid> = accounts.iter().map(|(_, account)| *account).collect();
    account_ids.sort_unstable();
    account_ids.dedup();
    let locked = query_accounts_lock(client, &account_ids).await?;
    Ok(actor_ids
        .iter()
        .map(|actor_id| {
            accounts
                .iter()
                .find(|(id, _)| id == actor_id)
                .map(|(_, account)| *account)
                .filter(|account| locked.contains(account))
        })
        .collect())
}

/// Read, then lock, the caller's account, then read the role and the space
/// afresh: the first steps of a refusal and the author's own verbs.
async fn lock_caller<C: GenericClient + ?Sized>(
    client: &C,
    method: &str,
    auth: &RequestActorContext,
    cord_id: Uuid,
    space_id: Uuid,
    kinds: &CordKinds,
) -> Result<(CordRole, CordSpaceRow), JsonrpcError> {
    let locked = lock_actor_accounts(client, &[auth.actor.id])
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    if locked.first().copied().flatten().is_none() {
        return Err(cord_not_found());
    }
    caller_space(client, method, auth, cord_id, space_id, kinds).await
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_hold_find<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordHoldFindInput,
    kinds: &CordKinds,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_hold_find";
    require_member(auth, input.cord_id)?;
    let role = match input.space_id {
        Some(space_id) => {
            caller_space(client, METHOD, auth, input.cord_id, space_id, kinds)
                .await?
                .0
        }
        None => query_cord_member_role(client, input.cord_id, auth.actor.id)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?
            .ok_or_else(cord_not_found)?,
    };
    let holds = query_cord_holds_for_reader(
        client,
        input.cord_id,
        auth.actor.id,
        role.can_decide_posts(),
        input.space_id,
        None,
        &kinds.holding_kinds(),
    )
    .await
    .map_err(|e| internal_error_with_source(METHOD, &e))?;
    let holds: Vec<Value> = holds.iter().map(to_cord_hold_json).collect();
    Ok(json!({ "holds": holds }))
}

async fn handle_cord_hold_context_find<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordHoldContextFindInput,
    kinds: &CordKinds,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_hold_context_find";
    require_member(auth, input.cord_id)?;
    let role = query_cord_member_role(client, input.cord_id, auth.actor.id)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?
        .ok_or_else(cord_not_found)?;
    // the list's own rule, over the holds named: what's left out is unreadable
    let holds = query_cord_holds_for_reader(
        client,
        input.cord_id,
        auth.actor.id,
        role.can_decide_posts(),
        None,
        Some(&input.hold_ids),
        &kinds.holding_kinds(),
    )
    .await
    .map_err(|e| internal_error_with_source(METHOD, &e))?;
    if holds.is_empty() {
        return Ok(json!({ "contexts": [] }));
    }
    let mut space_ids: Vec<Uuid> = holds.iter().map(|hold| hold.space_id).collect();
    space_ids.sort_unstable();
    space_ids.dedup();
    let spaces = query_cord_spaces_by_id(client, input.cord_id, &space_ids, kinds.mounts())
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    let contexts = kinds.hold_contexts(client, METHOD, &spaces, &holds).await?;
    let contexts: Vec<Value> = contexts.iter().map(to_cord_hold_context_json).collect();
    Ok(json!({ "contexts": contexts }))
}

/// Whether the caller may read `hold`: its author, or a decider.
fn reads(hold: &CordHoldRow, role: CordRole, actor_id: Uuid) -> bool {
    hold.author_id == actor_id || role.can_decide_posts()
}

async fn handle_cord_hold_approve<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordHoldApproveInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_hold_approve";
    require_member(auth, input.cord_id)?;
    let (role, _) =
        caller_space(client, METHOD, auth, input.cord_id, input.space_id, kinds).await?;
    let hold = query_cord_hold_get(client, input.space_id, input.hold_id)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?
        .filter(|hold| hold.keeps_words() && reads(hold, role, auth.actor.id))
        .ok_or_else(hold_not_found)?;
    if is_own_hold(client, METHOD, auth, &hold).await? {
        return Err(own_hold());
    }
    let revision = decided_revision(METHOD, &hold, input.revision)?;
    let accounts = lock_actor_accounts(client, &[auth.actor.id, hold.author_id])
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    let (Some(_), author_account) = (accounts[0], accounts[1]) else {
        return Err(cord_not_found());
    };
    // a purged author's holds went with them
    let author_account = author_account.ok_or_else(hold_not_found)?;
    // the decider afresh, under their account
    let (role, space) =
        caller_space(client, METHOD, auth, input.cord_id, input.space_id, kinds).await?;
    if !role.can_decide_posts() {
        return Err(hold_not_found());
    }
    let writer = CordSpaceWriter {
        cord_id: input.cord_id,
        space_id: space.id,
        actor_id: hold.author_id,
        account_id: author_account,
    };
    let written = kinds
        .write_hold(
            client,
            ctx,
            &space,
            &writer,
            &hold,
            &CordHoldTaking::new(hold.id, revision),
        )
        .await;
    if let Err(e) = written {
        let reason = e.data.as_ref().and_then(|data| data.get("reason"));
        if reason.and_then(Value::as_str) == Some(ERROR_CORD_HOLD_AUTHOR_CANNOT_POST) {
            // the author's gate refused them: unless the space went for
            // everyone meanwhile, which the decider's gate says first
            caller_space(client, METHOD, auth, input.cord_id, input.space_id, kinds).await?;
        }
        return Err(e);
    }
    audit_cord_event(
        client,
        ctx,
        Some(auth),
        CORD_HOLD_APPROVE_AUDIT_EVENT,
        json!({
            "cord_id": hold.cord_id,
            "space_id": hold.space_id,
            "hold_id": hold.id,
            "author_id": hold.author_id,
            "act": hold.act.as_str(),
            "edits_id": hold.edits_id,
        }),
    )
    .await?;
    let approved = cord_hold_approved(&hold);
    queue_cord_hold_event(client, ctx, sets, METHOD, &approved).await?;
    Ok(json!({ "hold": to_cord_hold_json(&approved) }))
}

/// The revision a decision names, which must be `hold`'s: any other is
/// [`CordHoldError::Changed`], as one too large to be a revision is.
fn decided_revision(method: &str, hold: &CordHoldRow, named: u32) -> Result<i32, JsonrpcError> {
    i32::try_from(named)
        .ok()
        .filter(|named| *named == hold.revision)
        .ok_or_else(|| hold_error(method, CordHoldError::Changed))
}

/// Which hold a close names, and, for a refusal, the revision its decider
/// read.
#[derive(Debug, Clone, Copy)]
struct CordHoldClosing {
    cord_id: Uuid,
    space_id: Uuid,
    hold_id: Uuid,
    /// `Some` for `cord_hold_refuse`, `None` for `cord_hold_withdraw`.
    refuse_at: Option<u32>,
}

/// `cord_hold_refuse`, by a decider, of a hold waiting, or
/// `cord_hold_withdraw`, by the author, of one waiting or refused.
async fn handle_cord_hold_close<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: CordHoldClosing,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    let refuse = input.refuse_at.is_some();
    let method = if refuse {
        "cord_hold_refuse"
    } else {
        "cord_hold_withdraw"
    };
    require_member(auth, input.cord_id)?;
    let (role, _) = lock_caller(client, method, auth, input.cord_id, input.space_id, kinds).await?;
    let hold = query_cord_hold_lock(client, input.space_id, input.hold_id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?
        .filter(|hold| hold.keeps_words() && reads(hold, role, auth.actor.id))
        .ok_or_else(hold_not_found)?;
    let state = match input.refuse_at {
        Some(named) => {
            if is_own_hold(client, method, auth, &hold).await? {
                return Err(own_hold());
            }
            // a stale copy learns it changed, before whether it's refused
            decided_revision(method, &hold, named)?;
            if !hold.is_open() {
                // refused already, at the revision named
                return Err(hold_not_found());
            }
            CordHoldState::Refused
        }
        None if hold.author_id == auth.actor.id => CordHoldState::Withdrawn,
        // a decider withdraws nothing of another's
        None => return Err(hold_not_found()),
    };
    let closed = query_cord_hold_close(client, &hold, state)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    if refuse {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            CORD_HOLD_REFUSE_AUDIT_EVENT,
            json!({
                "cord_id": hold.cord_id,
                "space_id": hold.space_id,
                "hold_id": hold.id,
                "author_id": hold.author_id,
                "act": hold.act.as_str(),
                "edits_id": hold.edits_id,
            }),
        )
        .await?;
    }
    queue_cord_hold_event(client, ctx, sets, method, &closed).await?;
    Ok(json!({ "hold": to_cord_hold_json(&closed) }))
}

async fn handle_cord_hold_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordHoldUpdateInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_hold_update";
    require_member(auth, input.cord_id)?;
    let (_, space) =
        lock_caller(client, METHOD, auth, input.cord_id, input.space_id, kinds).await?;
    let hold = query_cord_hold_lock(client, input.space_id, input.hold_id)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?
        .filter(|hold| hold.keeps_words() && hold.author_id == auth.actor.id)
        .ok_or_else(hold_not_found)?;
    let body = kinds
        .hold_draft_validate(client, &space, &hold, input.title.is_some(), &input.body)
        .await?;
    let title = input.title.as_deref().or(hold.title.as_deref());
    if kinds
        .hold_edit_is_written(client, &space, &hold, title, &body)
        .await?
    {
        // back to the post's own words: nothing is left to approve
        let withdrawn = query_cord_hold_close(client, &hold, CordHoldState::Withdrawn)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
        queue_cord_hold_event(client, ctx, sets, METHOD, &withdrawn).await?;
        return Ok(json!({ "hold": to_cord_hold_json(&withdrawn) }));
    }
    let (hold, changed) = if hold.is_open() {
        query_cord_hold_words_set(client, &hold, title, &body, None).await
    } else {
        // sent again, as waiting
        query_cord_hold_reopen(client, &hold, title, &body, None)
            .await
            .map(|hold| (hold, true))
    }
    .map_err(|e| hold_error(METHOD, e))?;
    if changed {
        queue_cord_hold_event(client, ctx, sets, METHOD, &hold).await?;
    }
    Ok(json!({ "hold": to_cord_hold_json(&hold) }))
}

// -- Specs --------------------------------------------------------------------

/// An action handler that takes the kinds and the cord sets beside its
/// params and context. Each call gets its own clones, which are cheap.
fn hold_handler<F>(kinds: &CordKinds, sets: &CordSets, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, CordKinds, CordSets) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let (kinds, sets) = (kinds.clone(), sets.clone());
    action_handler(move |params, ctx| handle(params, ctx, kinds.clone(), sets.clone()))
}

/// The hold verbs, over the mounted `kinds` and publishing to `sets`; only
/// [`CordKinds::action_specs`] mounts them, and only with a kind that holds.
pub(crate) fn cord_hold_action_specs(kinds: &CordKinds, sets: &CordSets) -> Vec<ActionSpec> {
    let hold_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
        ("hold_id", IdAccess::Bound { to: "cord_id" }),
    ];
    vec![
        ActionSpec::read_only(
            "cord_hold_find",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, _| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordHoldFindInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_hold_find(auth, &input, &kinds))
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_hold_approve",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordHoldApproveInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_hold_approve(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(hold_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_hold_refuse",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordHoldRefuseInput = parse_strict_params(params)?;
                    let closing = CordHoldClosing {
                        cord_id: input.cord_id,
                        space_id: input.space_id,
                        hold_id: input.hold_id,
                        refuse_at: Some(input.revision),
                    };
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_hold_close(auth, closing, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(hold_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_hold_withdraw",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordHoldInput = parse_strict_params(params)?;
                    let closing = CordHoldClosing {
                        cord_id: input.cord_id,
                        space_id: input.space_id,
                        hold_id: input.hold_id,
                        refuse_at: None,
                    };
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_hold_close(auth, closing, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(hold_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_hold_update",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_hold_update_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_hold_update(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(hold_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_hold_context_find",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            hold_handler(kinds, sets, |params, ctx, kinds, _| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_hold_context_find_params(params)?;
                    fuz_db::action_db_call!(
                        ctx,
                        handle_cord_hold_context_find(auth, &input, &kinds)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("hold_ids[]", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cord_hold_queries::CordHoldAct;
    use fuz_http::JsonrpcErrorCode;

    #[test]
    fn hold_json_carries_its_place_and_state() {
        let hold = CordHoldRow {
            id: Uuid::from_u128(1),
            cord_id: Uuid::from_u128(2),
            space_id: Uuid::from_u128(3),
            author_id: Uuid::from_u128(4),
            act: CordHoldAct::Create,
            parent_id: None,
            thread_id: None,
            edits_id: None,
            edits_revision: None,
            title: None,
            body: "hi".to_owned(),
            nonce: Some("n".to_owned()),
            revision: 2,
            state: CordHoldState::Waiting,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            updated_at: "2026-01-01T00:00:01Z".to_owned(),
            attachments: vec![CordAttachment {
                ordinal: 0,
                name: "a.png".to_owned(),
                content_type: "image/png".to_owned(),
                size: 3,
            }],
        };
        assert_eq!(
            to_cord_hold_json(&hold),
            json!({
                "id": Uuid::from_u128(1),
                "cord_id": Uuid::from_u128(2),
                "space_id": Uuid::from_u128(3),
                "author_id": Uuid::from_u128(4),
                "act": "create",
                "parent_id": null,
                "thread_id": null,
                "edits_id": null,
                "edits_revision": null,
                "title": null,
                "body": "hi",
                "nonce": "n",
                "attachments": [{
                    "ordinal": 0, "name": "a.png", "content_type": "image/png", "size": 3,
                }],
                "revision": 2,
                "state": "waiting",
                "created_at": "2026-01-01T00:00:00Z",
                "updated_at": "2026-01-01T00:00:01Z",
            })
        );
        let approved = to_cord_hold_json(&cord_hold_approved(&hold));
        assert_eq!(approved["state"], json!("approved"));
        // the approval is a change: one past the revision approved
        assert_eq!(approved["revision"], json!(3));
        assert_eq!(approved["body"], json!(""));
        assert_eq!(approved["attachments"], json!([]));
    }

    #[test]
    fn errors_map_to_their_reasons() {
        let reason = |e: JsonrpcError| e.data.and_then(|d| d.get("reason").cloned());
        assert_eq!(
            reason(hold_error("m", CordHoldError::NotFound)),
            Some(json!(ERROR_CORD_HOLD_NOT_FOUND))
        );
        assert_eq!(
            reason(hold_error("m", CordHoldError::LimitReached)),
            Some(json!(ERROR_CORD_HOLD_LIMIT_REACHED))
        );
        assert_eq!(
            reason(hold_error("m", CordHoldError::Changed)),
            Some(json!(ERROR_CORD_HOLD_CHANGED))
        );
        assert_eq!(reason(own_hold()), Some(json!(ERROR_CORD_HOLD_OWN)));
        assert_eq!(
            reason(author_cannot_post()),
            Some(json!(ERROR_CORD_HOLD_AUTHOR_CANNOT_POST))
        );
        assert_eq!(
            reason(post_not_approved()),
            Some(json!(ERROR_CORD_POST_NOT_APPROVED))
        );
    }

    #[test]
    fn a_context_find_names_one_to_its_bound_of_holds_once_each() {
        const CORD: &str = "11111111-1111-4111-8111-111111111111";
        // the wire's UUIDs are version 4, as the twin's schema reads them
        let id = |n: usize| format!("22222222-2222-4222-8222-{n:012}");
        let parsed = parse_cord_hold_context_find_params(
            json!({ "cord_id": CORD, "hold_ids": [id(1), id(2), id(1)] }),
        )
        .expect("parses");
        assert_eq!(
            parsed.hold_ids,
            [id(1), id(2)]
                .map(|id| id.parse::<Uuid>().expect("a uuid"))
                .to_vec(),
            "kept once each, in the order first named"
        );
        let longest: Vec<String> = (0..CORD_HOLD_CONTEXT_IDS_MAX).map(id).collect();
        assert!(
            parse_cord_hold_context_find_params(json!({ "cord_id": CORD, "hold_ids": longest }))
                .is_ok()
        );
        let too_many: Vec<String> = (0..=CORD_HOLD_CONTEXT_IDS_MAX).map(id).collect();
        for params in [
            json!({ "cord_id": CORD, "hold_ids": [] }),
            json!({ "cord_id": CORD, "hold_ids": too_many }),
            json!({ "cord_id": CORD, "hold_ids": ["not-a-uuid"] }),
            json!({ "cord_id": CORD, "hold_ids": id(1) }),
            json!({ "cord_id": CORD }),
            json!({ "cord_id": CORD, "hold_ids": [id(1)], "space_id": CORD }),
        ] {
            let err = parse_cord_hold_context_find_params(params.clone()).expect_err("refused");
            assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{params}");
            assert_eq!(err.data, None, "{params}");
        }
    }

    #[test]
    fn a_context_carries_each_part_or_null() {
        let mut context = CordHoldContext::new(Uuid::from_u128(1));
        assert!(context.is_empty());
        assert_eq!(
            to_cord_hold_context_json(&context),
            json!({
                "hold_id": Uuid::from_u128(1),
                "thread_title": null,
                "replaces": null,
                "answers": null,
            })
        );
        context.thread_title = Some("t".to_owned());
        context.replaces = Some(CordHoldReplaces {
            title: None,
            body: "b".to_owned(),
            attachment_count: 2,
        });
        context.answers = Some(CordHoldAnswers {
            post_id: Uuid::from_u128(2),
            author_id: None,
            body: String::new(),
            deleted: true,
        });
        assert!(!context.is_empty());
        assert_eq!(
            to_cord_hold_context_json(&context),
            json!({
                "hold_id": Uuid::from_u128(1),
                "thread_title": "t",
                "replaces": { "title": null, "body": "b", "attachment_count": 2 },
                "answers": {
                    "post_id": Uuid::from_u128(2),
                    "author_id": null,
                    "body": "",
                    "deleted": true,
                },
            })
        );
    }

    #[test]
    fn an_update_takes_a_string_body() {
        const ID: &str = "11111111-1111-4111-8111-111111111111";
        let parsed = parse_cord_hold_update_params(
            &json!({ "cord_id": ID, "space_id": ID, "hold_id": ID, "body": " x " }),
        )
        .expect("parses");
        // the kind trims and checks it once the hold is read
        assert_eq!(parsed.body, " x ");
        assert_eq!(parsed.title, None);
        let titled = parse_cord_hold_update_params(
            &json!({ "cord_id": ID, "space_id": ID, "hold_id": ID, "body": "x", "title": " t " }),
        )
        .expect("parses");
        assert_eq!(titled.title.as_deref(), Some("t"));
        for title in [json!(null), json!(7), json!(""), json!("a\nb")] {
            let err = parse_cord_hold_update_params(
                &json!({ "cord_id": ID, "space_id": ID, "hold_id": ID, "body": "x", "title": title }),
            )
            .expect_err("refused");
            assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{title}");
            assert_eq!(
                err.data.and_then(|d| d.get("reason").cloned()),
                Some(json!(ERROR_CORD_FORUM_THREAD_TITLE_INVALID)),
                "{title}"
            );
        }
        for params in [
            json!({ "cord_id": ID, "space_id": ID, "hold_id": ID }),
            json!({ "cord_id": ID, "space_id": ID, "hold_id": ID, "body": 7 }),
            json!({ "cord_id": ID, "space_id": ID, "hold_id": ID, "body": "x", "nonce": "n" }),
            json!({ "cord_id": ID, "space_id": ID, "body": "x" }),
        ] {
            let err = parse_cord_hold_update_params(&params).expect_err("refused");
            assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{params}");
            assert_eq!(err.data, None, "{params}");
        }
    }
}
