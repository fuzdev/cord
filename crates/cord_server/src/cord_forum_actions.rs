//! Cord's forum actions, mounted with the forum kind
//! ([`crate::cord_kinds::CordKinds::action_specs`]).
//!
//! - `cord_forum_thread_create`: any member who sees the space, over a
//!   cookie session only. Starts a thread (`title`, under the cord name
//!   rules) with its opening post (`body`, under `cord_text`'s rules), both
//!   numbered next in the space ([`crate::cord_forum_queries`]), and answers
//!   `{outcome: 'written', thread, post}`; once it commits, publishes them as
//!   [`CORD_FORUM_EVENT_METHOD`] (§Pushes). Or it waits (§Approval). It takes
//!   the client's `nonce`: a create repeating a nonce its author already used
//!   in the space for a thread answers that thread and post, writing and
//!   publishing nothing; one its author used for a reply, written or held, is
//!   refused as invalid params, with no reason.
//! - `cord_forum_post_create`: any member who sees the space, over a cookie
//!   session only. Replies to a post of the space (`parent_id`), below it in
//!   its thread, moving the thread's activity and reply count, and answers
//!   `{outcome: 'written', post}`; once it commits, publishes the post with
//!   its thread as it now stands, as a thread create does. Or it waits
//!   (§Approval). A nonce its author already used for a reply answers that
//!   reply, writing and publishing nothing; one used for a thread, written or
//!   held, is refused as invalid params.
//!   A deleted post is answered like any other while its thread has a post
//!   left. In a locked thread only an owner or steward replies; anyone else is
//!   refused [`ERROR_CORD_FORUM_THREAD_LOCKED`].
//! - `cord_forum_post_update`: the post's author, over a cookie session only.
//!   Replaces its `body`, and its `title` when one is given, which only a
//!   thread's opening post has (a title for a reply is refused as an invalid
//!   title), keeps what they replaced as a revision, and answers `{outcome:
//!   'written', thread, post}`, publishing both. Or it waits (§Approval):
//!   a new edit replaces what waits, its title included, an absent title
//!   keeping the post's as a written edit's does (`cord_hold_update`, the
//!   author's change of what waits, keeps the held title when it names
//!   none). An edit that changes nothing, its title unchanged or the one it
//!   has, answers them as they stand, writes nothing, and withdraws any edit
//!   of the post held, waiting or refused. A deleted post is
//!   [`ERROR_CORD_FORUM_POST_NOT_FOUND`], someone else's
//!   [`ERROR_CORD_FORUM_POST_FORBIDDEN`], and one in a locked thread, for
//!   anyone but an owner or steward, [`ERROR_CORD_FORUM_THREAD_LOCKED`].
//! - `cord_forum_post_delete`: the post's author, or an owner or steward by
//!   the tiers a chat delete weighs (else
//!   [`ERROR_CORD_FORUM_POST_FORBIDDEN`]), over a cookie session only, in a
//!   locked thread too. Erases its words, every earlier version of them, and
//!   an opening post's title, leaving a tombstone in its place with the replies
//!   below it, and answers `{thread, post}`, publishing both, and drops an edit
//!   of it that waits (§Approval). One already deleted changes nothing for
//!   anyone who may delete it. Never waits. Audited as
//!   [`CORD_FORUM_POST_DELETE_AUDIT_EVENT`] only when the deleter isn't its
//!   author.
//! - `cord_forum_thread_update`: an owner or steward (else
//!   [`ERROR_CORD_FORUM_THREAD_FORBIDDEN`]), over a cookie session only. Sets
//!   `pinned`, `locked`, or both, at least one, and answers `{thread}`,
//!   publishing it with a null `post`. Flags already as asked change nothing.
//!   Audited as [`CORD_FORUM_THREAD_UPDATE_AUDIT_EVENT`].
//! - `cord_forum_thread_list`: any member who sees the space, any
//!   credential. A page of the space's threads, each with its opening post's
//!   author: by `order` `activity` (pinned threads first, then the most
//!   recently active, past `before_pinned` and `before_activity_seq`, the
//!   last thread of the page before) or `new` (the newest first, below
//!   `before_seq`), at most `limit`
//!   ([`CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT`] when absent, at most
//!   [`CORD_FORUM_THREAD_LIST_LIMIT_MAX`]), with `has_more`; beside them,
//!   `last_change`, the forum's newest change number as of the page, to read
//!   later changes from (the first page's when reading several, since a later
//!   page's is past changes to the pages before it), and `unread`, what the
//!   caller has left to read in each of the page's threads that has anything,
//!   in `cord_forum_unread_list`'s shape. A thread with no post left isn't
//!   listed.
//! - `cord_forum_thread_change_list`: any member who sees the space, any
//!   credential. The threads that changed past `after_changed_seq`, in the
//!   order they changed, answered as `cord_forum_thread_list` answers them
//!   with the same `limit`s, a thread with no post left among them
//!   (`live_count` `0`). A client reads on from the last one's `changed_seq`
//!   while `has_more`, and is caught up to `last_change` once it's false.
//! - `cord_forum_post_list`: any member who sees the space, any credential.
//!   A thread and a page of its posts, oldest first, after `after_seq` when
//!   given, at most `limit` ([`CORD_FORUM_POST_LIST_LIMIT_DEFAULT`] when
//!   absent, at most [`CORD_FORUM_POST_LIST_LIMIT_MAX`]), with `has_more`; a
//!   parent always comes before its replies. Beside them, `last_change`, as
//!   the thread list answers it, the first page's again the one to read later
//!   changes from, and `unread`, the `seq`s of the page's posts the caller
//!   hasn't read. A thread with no post left is
//!   [`ERROR_CORD_FORUM_THREAD_NOT_FOUND`].
//! - `cord_forum_post_change_list`: any member who sees the space, any
//!   credential. The thread and its posts that changed past
//!   `after_changed_seq`, in the order they changed, tombstones among them,
//!   answered as `cord_forum_post_list` answers them with the same `limit`s. A
//!   reply may come before its parent here, when the parent changed after it.
//! - `cord_forum_read_set`: any member who sees the space, any credential.
//!   Marks posts of a thread read for the caller (`seqs`, 1 to
//!   [`CORD_FORUM_READ_SEQS_MAX`]) and answers `{ok: true}`. A number the
//!   thread holds no post under is ignored, as is one already read.
//! - `cord_forum_read_through`: any member who sees the space, any credential.
//!   Marks the whole forum read for the caller through `seq`, the newest
//!   number their client knows of, never past the newest written, and answers
//!   how far it's read as stored (`read_seq`). What's posted meanwhile stays
//!   unread.
//! - `cord_forum_thread_read_through`: any member who sees the space, any
//!   credential. The same for one thread, its `seq` the newest of its posts
//!   the client knows of. A verb of its own, not the forum's with an optional
//!   thread: a client that dropped the thread's id by mistake would mark the
//!   whole forum read, which nothing undoes.
//! - `cord_forum_unread_list`: any member, any credential. For each live forum
//!   space of a cord they see, its newest number (`last_seq`) and the threads
//!   with something unread, the most recently active first (`threads`, at most
//!   [`crate::cord_forum_read_queries::CORD_FORUM_UNREAD_THREADS_MAX`], with
//!   `has_more`), each with the `seq`s of what's unread, the lowest first
//!   (`seqs`, at most
//!   [`crate::cord_forum_read_queries::CORD_FORUM_UNREAD_SEQS_MAX`], with
//!   `has_more`). The numbers, not a count, so a reader merges them with what
//!   it hears and what it marks.
//!
//! **Approval.** Where approval is asked ([`crate::cord_approval`]), a
//! member's thread, reply, and edit wait for an owner's or steward's approval
//! ([`crate::cord_forum_queries`] §Approval), each asked only once the
//! forum's own rules pass, so what waits could have been written. Each then
//! answers `{outcome: 'waiting', hold}`, the hold as `cord_hold_list` answers
//! it, pushed only to its author and the cord's owners and stewards as
//! `cord_hold_event` ([`crate::cord_hold_actions`]), and takes no number, so
//! it's in no list, no change list, and nobody's unread. A create repeating the
//! nonce of a hold answers it again while it waits, and
//! `cord_post_not_approved` once it was refused or withdrawn; one past its
//! author's cap of open holds is `cord_hold_limit_reached`. A delete, a pin, a
//! lock, and the read marks never wait. A delete, an edit written rather
//! than held, or an edit back to the post's own words drops the post's held
//! edit, pushed to its author and deciders as withdrawn. An approval writes
//! as the author through these same writes, under the forum's rules as they
//! stand then (a reply or edit in a thread locked since is
//! `cord_forum_thread_locked`, a reply in a thread with no post left
//! `cord_forum_thread_not_found`, either leaving the hold as it is), and
//! pushes `cord_forum_event` as they do, the written post carrying the hold's
//! nonce.
//!
//! **Mentions.** Every post a verb or a push answers carries its `mentions`,
//! the actors its body's `@username`s reached among the members who see the
//! space, resolved as it's written or edited, never from its title, sorted,
//! and empty once it's deleted ([`crate::cord_forum_queries`] §Mentions). An
//! edit whose words reach a different set is a change, written and pushed;
//! one that waits for approval is decided by its words alone, and a held post
//! mentions no one until approval writes it. What's unread in a thread names,
//! beside its posts' `seq`s, those whose posts mention the caller
//! (`mentions`), in the unread list and both thread lists.
//!
//! **What's unread** to a caller is every post another actor wrote that they
//! haven't read and nobody deleted, a thread's opening post among them
//! ([`crate::cord_forum_read_queries`]). It's private to them: no verb shows
//! another member's, and marking pushes nothing.
//!
//! The unread list names the cord; every other verb names the cord and the
//! space, and one about a thread or a post names it too. Anyone outside the
//! cord gets `cord_not_found`, as for a cord that doesn't exist, before any
//! space is looked up; a member naming a space that isn't a live forum space of
//! the cord they see gets `cord_space_not_found`; and a thread or post the
//! space doesn't hold (missing, or another space's or cord's) gets
//! `cord_forum_thread_not_found` or `cord_forum_post_not_found`, before who may
//! change it is said. The request's role-grant snapshot answers
//! `cord_not_found` early; each verb then passes the gate, which reads
//! membership afresh ([`crate::cord_space_gate::query_cord_space_for_member`]).
//!
//! **Credentials.** A thread, a reply, or an edit goes out in its author's name
//! to everyone who sees the space, a delete takes what they wrote down for
//! everyone, and a pin or a lock changes the thread for everyone, so each takes
//! a cookie session only ([`CredentialGate::SESSION_ONLY`]), as chat's do; a
//! token gets the spine's `credential_type_required`. The lists take any
//! credential, and so do the verbs that mark posts read, which change what the
//! caller alone sees.
//!
//! **Budgets.** The writes, the read marks among them, charge the per-account
//! mutation budget, the lists the per-account budget, as chat's do.
//!
//! **Pushes.** Every write that changes something publishes one
//! [`CORD_FORUM_EVENT_METHOD`], `{cord_id, space_id, thread, post}`: the
//! thread as the write left it and the post it wrote, edited, or deleted, each
//! as the lists answer it, `post` null when only the thread changed (a pin or
//! a lock). It goes to the cord's presence set, behind its publish fence, so
//! every tab subscribed to the cord hears it, the writer's included, and a
//! restricted space's only to the viewers read under the space's counter lock
//! ([`crate::cord_sets`] §Restricted spaces). Two writes' pushes may arrive out
//! of order, so a reader keeps, of two copies of a thread or of a post, the one
//! with the higher `changed_seq`, which every write to it raises. A purge that
//! nulls an author raises none: a push written before it names them still, as a
//! page read before it does. A purge only ever nulls an author, so of two
//! copies of one thread or post a null `author_id` wins, whichever is newer. A
//! thread whose `live_count` is `0` is gone, and a reader lets it go.
//!
//! **Audit.** What an owner or steward does to what isn't theirs is audited, in
//! the write's transaction: a delete of someone else's post, and a pin or a
//! lock. Only ids, numbers, and flags, never a title or a word of a post. What
//! someone does with their own posts isn't: a post is the record of itself,
//! with its author.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionSpec, action_handler};
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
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
use crate::cord_forum_queries::{
    CORD_FORUM_POST_LIST_LIMIT_DEFAULT, CORD_FORUM_POST_LIST_LIMIT_MAX,
    CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT, CORD_FORUM_THREAD_LIST_LIMIT_MAX,
    CordForumActivityCursor, CordForumChangePage, CordForumError, CordForumPostChanged,
    CordForumPostPage, CordForumPostRow, CordForumPostTarget, CordForumPosts, CordForumReplyDraft,
    CordForumThreadDraft, CordForumThreadFlags, CordForumThreadOrder, CordForumThreadPage,
    CordForumThreadRow, CordForumThreads, query_cord_forum_post_change_list,
    query_cord_forum_post_delete, query_cord_forum_post_list, query_cord_forum_post_update,
    query_cord_forum_reply_create, query_cord_forum_thread_change_list,
    query_cord_forum_thread_create, query_cord_forum_thread_list, query_cord_forum_thread_update,
    validate_cord_forum_post_body, validate_cord_forum_thread_title,
};
use crate::cord_forum_queries::{
    query_cord_forum_hold_write, query_cord_forum_post_opens_thread,
    query_cord_forum_post_written_words,
};
use crate::cord_forum_read_queries::{
    CORD_FORUM_READ_SEQS_MAX, CordForumThreadUnread, CordForumUnread, query_cord_forum_read_set,
    query_cord_forum_read_through, query_cord_forum_thread_read_through,
    query_cord_forum_unread_list,
};
use crate::cord_hold_actions::{
    author_cannot_post, hold_error, post_not_approved, queue_cord_hold_event, to_cord_hold_json,
};
use crate::cord_hold_queries::{
    CordHoldAct, CordHoldRow, CordHoldTaking, CordPostHeld, CordPostSent,
};
use crate::cord_member_actions::require_member;
use crate::cord_sets::CordSets;
use crate::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use crate::cord_space_write::CordSpaceWriter;

/// Error reason: the thread title is missing, not a string, empty, too long,
/// has a forbidden or misplaced character, or is given for a post that has
/// none.
///
/// A reply has none, nor, in `cord_hold_update`, does a held chat message.
///
/// Every refusal of `title` on `cord_forum_thread_create`,
/// `cord_forum_post_update`, and `cord_hold_update`.
pub const ERROR_CORD_FORUM_THREAD_TITLE_INVALID: &str = "cord_forum_thread_title_invalid";

/// Error reason: the post body is missing, not a string, blank, or too long
/// — every refusal of `body` on `cord_forum_thread_create`,
/// `cord_forum_post_create`, and `cord_forum_post_update`.
pub const ERROR_CORD_FORUM_POST_BODY_INVALID: &str = "cord_forum_post_body_invalid";

/// Error reason: no thread of the forum space has that id, or every post of
/// the one that does is deleted.
pub const ERROR_CORD_FORUM_THREAD_NOT_FOUND: &str = "cord_forum_thread_not_found";

/// Error reason: no post of the forum space has that id, or, for an edit, it's
/// deleted.
pub const ERROR_CORD_FORUM_POST_NOT_FOUND: &str = "cord_forum_post_not_found";

/// Error reason: the post isn't the caller's to edit, or its author's role in
/// the cord is beyond the caller's to delete.
pub const ERROR_CORD_FORUM_POST_FORBIDDEN: &str = "cord_forum_post_forbidden";

/// Error reason: only an owner or steward pins or locks a thread.
pub const ERROR_CORD_FORUM_THREAD_FORBIDDEN: &str = "cord_forum_thread_forbidden";

/// Error reason: the thread is locked, where only an owner or steward replies
/// or edits.
pub const ERROR_CORD_FORUM_THREAD_LOCKED: &str = "cord_forum_thread_locked";

/// Audit event: an owner or steward deleted a post someone else wrote.
pub const CORD_FORUM_POST_DELETE_AUDIT_EVENT: &str = "cord_forum_post_delete";

/// Audit event: an owner or steward pinned, unpinned, locked, or unlocked a
/// thread.
pub const CORD_FORUM_THREAD_UPDATE_AUDIT_EVENT: &str = "cord_forum_thread_update";

/// The notification every write to a forum publishes to its cord's presence
/// set.
///
/// Its params are `{cord_id, space_id, thread, post}`: the thread as it now
/// stands and the post written, edited, or deleted, a new thread's its opening
/// post, or null when only the thread changed. The TS
/// twin is `cord_forum_event_action_spec` in `cord_action_specs.ts`.
pub const CORD_FORUM_EVENT_METHOD: &str = "cord_forum_event";

/// The forum kind's state on [`crate::cord_kinds::CordKinds`], present when
/// the forum is mounted: the cords' presence sets its posts publish to.
///
/// Its tables are the database's ([`crate::cord_forum_queries`]), and its
/// verbs ([`Self::action_specs`]) mount with it.
///
/// `Clone` is cheap ([`CordSets`]).
#[derive(Clone, Debug)]
pub struct CordForum {
    sets: CordSets,
}

impl CordForum {
    /// The forum, publishing to `sets`.
    #[must_use]
    pub const fn new(sets: CordSets) -> Self {
        Self { sets }
    }

    /// The forum verbs.
    #[must_use]
    pub fn action_specs(&self) -> Vec<ActionSpec> {
        cord_forum_action_specs(&self.sets)
    }

    /// Write the open `hold` as its author `writer` names, approving it
    /// ([`query_cord_forum_hold_write`]), and queue what it wrote as
    /// [`CORD_FORUM_EVENT_METHOD`]: the forum's arm of
    /// [`crate::cord_kinds::CordKinds::write_hold`].
    ///
    /// # Errors
    ///
    /// `cord_hold_author_cannot_post` when the author's own gate refuses
    /// them now; the forum's own refusals as the author's write meets them
    /// now (`cord_forum_thread_locked`, `cord_forum_thread_not_found`,
    /// `cord_forum_post_not_found`), which leave the hold as it is; the
    /// hold's refusals; or the write's.
    pub(crate) async fn write_hold<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        ctx: &ActionContext<'_>,
        writer: &CordSpaceWriter,
        hold: &CordHoldRow,
        taking: &CordHoldTaking,
    ) -> Result<(), JsonrpcError> {
        const METHOD: &str = "cord_hold_approve";
        let written = query_cord_forum_hold_write(client, writer, hold, taking)
            .await
            .map_err(|e| match e {
                // the author's own gate, as it stands now
                CordForumError::CordNotFound
                | CordForumError::SpaceNotFound
                | CordForumError::PostForbidden => author_cannot_post(),
                e => forum_error(METHOD, e),
            })?;
        if let Some(audience) = written.audience {
            self.sets.queue_publish(
                ctx.post_commit_effects,
                writer.cord_id,
                audience,
                CORD_FORUM_EVENT_METHOD,
                to_cord_forum_event_params(writer.cord_id, &written.thread, Some(&written.post)),
            );
        }
        Ok(())
    }
}

// -- Wire inputs --------------------------------------------------------------

/// The input of `cord_forum_thread_create`. Decoded by hand
/// ([`parse_cord_forum_thread_create_params`]), so every refusal of `title`
/// and `body` can carry its reason.
#[derive(Debug)]
struct CordForumThreadCreateInput {
    cord_id: Uuid,
    space_id: Uuid,
    /// Validated and trimmed ([`validate_cord_forum_thread_title`]).
    title: String,
    /// Validated and trimmed ([`validate_cord_forum_post_body`]).
    body: String,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    nonce: String,
}

/// The input of `cord_forum_post_create`. Decoded by hand
/// ([`parse_cord_forum_post_create_params`]), as a thread create's is.
#[derive(Debug)]
struct CordForumPostCreateInput {
    cord_id: Uuid,
    space_id: Uuid,
    parent_id: Uuid,
    /// Validated and trimmed ([`validate_cord_forum_post_body`]).
    body: String,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    nonce: String,
}

/// The input of `cord_forum_post_update`. Decoded by hand
/// ([`parse_cord_forum_post_update_params`]), as a thread create's is.
#[derive(Debug)]
struct CordForumPostUpdateInput {
    cord_id: Uuid,
    space_id: Uuid,
    post_id: Uuid,
    /// Validated and trimmed ([`validate_cord_forum_post_body`]).
    body: String,
    /// Validated and trimmed ([`validate_cord_forum_thread_title`]); `None`
    /// leaves the title as it is.
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumPostDeleteInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    post_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumThreadUpdateInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    thread_id: Uuid,
    // at least one of the two ([`parse_cord_forum_thread_update_params`])
    #[serde(default, deserialize_with = "deserialize_optional_bool")]
    pinned: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_optional_bool")]
    locked: Option<bool>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumThreadChangeListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_int")]
    after_changed_seq: u64,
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
struct CordForumPostChangeListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    thread_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_int")]
    after_changed_seq: u64,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    limit: Option<u32>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The order a thread list names, its wire spelling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CordForumThreadListOrder {
    Activity,
    New,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumThreadListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    order: CordForumThreadListOrder,
    #[serde(default, deserialize_with = "deserialize_optional_bool")]
    before_pinned: Option<bool>,
    // the twin's integer schemas: any integral spelling, never negative
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    before_activity_seq: Option<u64>,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    before_seq: Option<u64>,
    #[serde(default, deserialize_with = "fuz_http::deserialize_optional_wire_int")]
    limit: Option<u32>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// An optional boolean the way the twin's `optional(boolean)` reads it:
/// absent is `None` (the field's `default`), and a present `null` is refused.
fn deserialize_optional_bool<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    bool::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumPostListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    thread_id: Uuid,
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

/// A post's number on the wire: the twin's safe integer, from `1` once
/// [`parse_cord_forum_read_set_params`] has read it.
#[derive(Debug, Deserialize)]
#[serde(transparent)]
struct CordForumSeq(#[serde(deserialize_with = "fuz_http::deserialize_wire_int")] u64);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumReadSetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    thread_id: Uuid,
    /// Bounded by [`parse_cord_forum_read_set_params`].
    seqs: Vec<CordForumSeq>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordForumReadThroughInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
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
struct CordForumThreadReadThroughInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    thread_id: Uuid,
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
struct CordForumUnreadListInput {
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

/// A thread as the space's readers see it: `CordForumThreadJson` in
/// `cord_action_specs.ts`, its author and title its opening post's.
fn to_cord_forum_thread_json(thread: &CordForumThreadRow) -> Value {
    json!({
        "id": thread.id,
        "space_id": thread.space_id,
        "seq": thread.seq,
        "title": thread.title,
        "author_id": thread.author_id,
        "created_at": thread.created_at,
        "activity_seq": thread.activity_seq,
        "activity_at": thread.activity_at,
        "reply_count": thread.reply_count,
        "pinned": thread.pinned,
        "locked": thread.locked,
        "changed_seq": thread.changed_seq,
        "live_count": thread.live_count,
    })
}

/// A post as the space's readers see it: `CordForumPostJson` in
/// `cord_action_specs.ts`. Who deleted it isn't shown, only whether its
/// author did; its nonce is, to everyone, as a chat message's is. An opening
/// post's title is its thread's to show.
fn to_cord_forum_post_json(post: &CordForumPostRow) -> Value {
    json!({
        "id": post.id,
        "space_id": post.space_id,
        "thread_id": post.thread_id,
        "parent_id": post.parent_id,
        "depth": post.depth,
        "seq": post.seq,
        "author_id": post.author_id,
        "body": post.body,
        "created_at": post.created_at,
        "edited_at": post.edited_at,
        "deleted_at": post.deleted_at,
        "nonce": post.nonce,
        "revision": post.revision,
        "deleted_by_author": post.deleted_by_author,
        "changed_seq": post.changed_seq,
        "mentions": post.mentions,
    })
}

/// The params of [`CORD_FORUM_EVENT_METHOD`]: `CordForumEventParams` in
/// `cord_action_specs.ts`, the thread and the post as the lists answer them,
/// no post when only the thread changed.
fn to_cord_forum_event_params(
    cord_id: Uuid,
    thread: &CordForumThreadRow,
    post: Option<&CordForumPostRow>,
) -> Value {
    json!({
        "cord_id": cord_id,
        "space_id": thread.space_id,
        "thread": to_cord_forum_thread_json(thread),
        "post": post.map(to_cord_forum_post_json),
    })
}

/// What an edit and a delete answer: the thread and the post as they stand.
fn to_cord_forum_post_changed_json(changed: &CordForumPostChanged) -> Value {
    json!({
        "thread": to_cord_forum_thread_json(&changed.thread),
        "post": to_cord_forum_post_json(&changed.post),
    })
}

/// What each list of threads answers: `CordForumThreadListOutput` in
/// `cord_action_specs.ts`.
fn to_cord_forum_threads_json(listed: &CordForumThreads) -> Value {
    let threads: Vec<Value> = listed
        .threads
        .iter()
        .map(to_cord_forum_thread_json)
        .collect();
    let unread: Vec<Value> = listed
        .unread
        .iter()
        .map(to_cord_forum_thread_unread_json)
        .collect();
    json!({
        "threads": threads,
        "has_more": listed.has_more,
        "last_change": listed.last_change,
        "unread": unread,
    })
}

/// What each list of a thread's posts answers: `CordForumPostListOutput` in
/// `cord_action_specs.ts`.
fn to_cord_forum_posts_json(listed: &CordForumPosts) -> Value {
    let posts: Vec<Value> = listed.posts.iter().map(to_cord_forum_post_json).collect();
    json!({
        "thread": to_cord_forum_thread_json(&listed.thread),
        "posts": posts,
        "has_more": listed.has_more,
        "last_change": listed.last_change,
        "unread": listed.unread,
    })
}

/// What the caller has left to read in one thread: `CordForumThreadUnreadJson`
/// in `cord_action_specs.ts`.
fn to_cord_forum_thread_unread_json(unread: &CordForumThreadUnread) -> Value {
    json!({
        "thread_id": unread.thread_id,
        "seqs": unread.seqs,
        "has_more": unread.has_more,
        "mentions": unread.mentions,
    })
}

/// What the caller has left to read in one forum space: `CordForumUnreadJson`
/// in `cord_action_specs.ts`.
fn to_cord_forum_unread_json(unread: &CordForumUnread) -> Value {
    let threads: Vec<Value> = unread
        .threads
        .iter()
        .map(to_cord_forum_thread_unread_json)
        .collect();
    json!({
        "space_id": unread.space_id,
        "last_seq": unread.last_seq,
        "threads": threads,
        "has_more": unread.has_more,
    })
}

// -- Helpers ------------------------------------------------------------------

fn forum_error(method: &str, e: CordForumError) -> JsonrpcError {
    match e {
        CordForumError::CordNotFound => cord_not_found(),
        CordForumError::SpaceNotFound => not_found("cord space", Some(ERROR_CORD_SPACE_NOT_FOUND)),
        CordForumError::ThreadNotFound => {
            not_found("forum thread", Some(ERROR_CORD_FORUM_THREAD_NOT_FOUND))
        }
        CordForumError::PostNotFound => {
            not_found("forum post", Some(ERROR_CORD_FORUM_POST_NOT_FOUND))
        }
        CordForumError::NonceTaken => {
            invalid_input_params("the nonce was used for a post of the other kind", None)
        }
        CordForumError::PostForbidden => forbidden(
            "this post isn't yours to change",
            Some(ERROR_CORD_FORUM_POST_FORBIDDEN),
        ),
        CordForumError::ThreadForbidden => forbidden(
            "only an owner or steward pins or locks a thread",
            Some(ERROR_CORD_FORUM_THREAD_FORBIDDEN),
        ),
        CordForumError::ThreadLocked => {
            forbidden("the thread is locked", Some(ERROR_CORD_FORUM_THREAD_LOCKED))
        }
        CordForumError::ReplyTitle => cord_hold_title_refused("a reply has no title"),
        CordForumError::NotApproved => post_not_approved(),
        CordForumError::Hold(e) => hold_error(method, e),
        CordForumError::Db(e) => internal_error_with_source(method, &e),
    }
}

/// A title refused for a post that carries none, a reply's or, held, a
/// chat message's, with [`ERROR_CORD_FORUM_THREAD_TITLE_INVALID`].
pub(crate) fn cord_hold_title_refused(detail: &str) -> JsonrpcError {
    invalid_input_params(detail, Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID))
}

/// Check and trim an author's new words for a forum hold, waiting or
/// refused: a post's body rules, every refusal carrying
/// [`ERROR_CORD_FORUM_POST_BODY_INVALID`], and, when `titled`, that the hold
/// carries a title, a held thread's or a held edit of an opening post's, else
/// [`ERROR_CORD_FORUM_THREAD_TITLE_INVALID`]. The forum's arm of
/// [`crate::cord_kinds::CordKinds::hold_draft_validate`].
///
/// # Errors
///
/// The draft's refusal, with its reason, or the spine's internal error on a
/// driver failure.
pub(crate) async fn cord_forum_hold_draft_validate<C: GenericClient + ?Sized>(
    client: &C,
    hold: &CordHoldRow,
    titled: bool,
    body: &str,
) -> Result<String, JsonrpcError> {
    let body = validate_cord_forum_post_body(body).map_err(|e| {
        invalid_input_params(&e.to_string(), Some(ERROR_CORD_FORUM_POST_BODY_INVALID))
    })?;
    if !titled {
        return Ok(body);
    }
    let carries = match (hold.act, hold.edits_id) {
        (CordHoldAct::Create, _) => hold.parent_id.is_none(),
        (CordHoldAct::Edit, Some(post_id)) => {
            query_cord_forum_post_opens_thread(client, hold.space_id, post_id)
                .await
                .map_err(|e| internal_error_with_source("cord_hold_update", &e))?
                .unwrap_or(false)
        }
        (CordHoldAct::Edit, None) => false,
    };
    if !carries {
        return Err(cord_hold_title_refused("a reply has no title"));
    }
    Ok(body)
}

/// Whether a held edit of the post `post_id` in the forum space `space_id`,
/// with `title` and `body` as its new words, is back to the post's own
/// (`CordKinds::hold_edit_is_written`): its body the post's, and its title,
/// when it names one, the post's too.
pub(crate) async fn cord_forum_hold_edit_is_written<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    post_id: Uuid,
    title: Option<&str>,
    body: &str,
) -> Result<bool, JsonrpcError> {
    let written = query_cord_forum_post_written_words(client, space_id, post_id)
        .await
        .map_err(|e| internal_error_with_source("cord_hold_update", &e))?;
    Ok(written.is_some_and(|(written_title, written_body)| {
        written_body == body && title.is_none_or(|title| written_title.as_deref() == Some(title))
    }))
}

// -- Params validation --------------------------------------------------------
//
// The creates and the post edit decode by hand, checking what the declared TS spec's schema
// refuses before the handler runs, in its issue order: an unknown key, then
// each field as the twin lists it. `title` and `body` carry their reasons;
// every other field is refused with no reason, as the twin declares none for
// them. The rest decode through serde, then check their cursors and flags and
// bound their numbers, every refusal reasonless. `acting` is
// declared on each, but the dispatcher's authorization phase reads and checks
// it.

/// The keys of `CordForumThreadCreateInput`'s TS twin.
const CORD_FORUM_THREAD_CREATE_KEYS: &[&str] =
    &["cord_id", "space_id", "title", "body", "nonce", "acting"];

/// The keys of `CordForumPostCreateInput`'s TS twin.
const CORD_FORUM_POST_CREATE_KEYS: &[&str] = &[
    "cord_id",
    "space_id",
    "parent_id",
    "body",
    "nonce",
    "acting",
];

/// The keys of `CordForumPostUpdateInput`'s TS twin.
const CORD_FORUM_POST_UPDATE_KEYS: &[&str] =
    &["cord_id", "space_id", "post_id", "body", "title", "acting"];

fn parse_cord_forum_thread_create_params(
    params: &Value,
) -> Result<CordForumThreadCreateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_FORUM_THREAD_CREATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let title = parse_title_param(params)?;
    let body = parse_body_param(params)?;
    let nonce = parse_nonce_param(params)?;
    Ok(CordForumThreadCreateInput {
        cord_id,
        space_id,
        title,
        body,
        nonce,
    })
}

fn parse_cord_forum_post_create_params(
    params: &Value,
) -> Result<CordForumPostCreateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_FORUM_POST_CREATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let parent_id = parse_uuid_param(params, "parent_id")?;
    let body = parse_body_param(params)?;
    let nonce = parse_nonce_param(params)?;
    Ok(CordForumPostCreateInput {
        cord_id,
        space_id,
        parent_id,
        body,
        nonce,
    })
}

fn parse_cord_forum_post_update_params(
    params: &Value,
) -> Result<CordForumPostUpdateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_FORUM_POST_UPDATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let post_id = parse_uuid_param(params, "post_id")?;
    let body = parse_body_param(params)?;
    // absent leaves it; a null is refused, as the twin's `optional` refuses it
    let title = match params.get("title") {
        None => None,
        Some(_) => Some(parse_title_param(params)?),
    };
    Ok(CordForumPostUpdateInput {
        cord_id,
        space_id,
        post_id,
        body,
        title,
    })
}

/// Decode `cord_forum_thread_update`'s params, which name at least one flag.
fn parse_cord_forum_thread_update_params(
    params: Value,
) -> Result<CordForumThreadUpdateInput, JsonrpcError> {
    let input: CordForumThreadUpdateInput = parse_strict_params(params)?;
    if input.pinned.is_none() && input.locked.is_none() {
        return Err(invalid_input_params("name pinned, locked, or both", None));
    }
    Ok(input)
}

/// Read a change list's cursor and `limit` as a page, the limit's default and
/// most those of the ordinary list beside it.
fn parse_change_page(
    after_changed_seq: u64,
    limit: Option<u32>,
    limit_default: usize,
    limit_max: usize,
) -> Result<CordForumChangePage, JsonrpcError> {
    Ok(CordForumChangePage {
        after_changed_seq: parse_seq_param(after_changed_seq)?,
        limit: parse_limit_param(limit, limit_default, limit_max)?,
    })
}

/// Decode `cord_forum_thread_change_list`'s params and read them as a page.
fn parse_cord_forum_thread_change_list_params(
    params: Value,
) -> Result<(CordForumThreadChangeListInput, CordForumChangePage), JsonrpcError> {
    let input: CordForumThreadChangeListInput = parse_strict_params(params)?;
    let page = parse_change_page(
        input.after_changed_seq,
        input.limit,
        CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT,
        CORD_FORUM_THREAD_LIST_LIMIT_MAX,
    )?;
    Ok((input, page))
}

/// Decode `cord_forum_post_change_list`'s params and read them as a page.
fn parse_cord_forum_post_change_list_params(
    params: Value,
) -> Result<(CordForumPostChangeListInput, CordForumChangePage), JsonrpcError> {
    let input: CordForumPostChangeListInput = parse_strict_params(params)?;
    let page = parse_change_page(
        input.after_changed_seq,
        input.limit,
        CORD_FORUM_POST_LIST_LIMIT_DEFAULT,
        CORD_FORUM_POST_LIST_LIMIT_MAX,
    )?;
    Ok((input, page))
}

/// Read and validate `params.title`, every refusal carrying
/// [`ERROR_CORD_FORUM_THREAD_TITLE_INVALID`].
fn parse_title_param(params: &Value) -> Result<String, JsonrpcError> {
    let invalid =
        |detail: &str| invalid_input_params(detail, Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID));
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("title must be a string"))?;
    validate_cord_forum_thread_title(title).map_err(|e| invalid(&format!("the title: {e}")))
}

/// Read and validate `params.body`, every refusal carrying
/// [`ERROR_CORD_FORUM_POST_BODY_INVALID`].
fn parse_body_param(params: &Value) -> Result<String, JsonrpcError> {
    let invalid =
        |detail: &str| invalid_input_params(detail, Some(ERROR_CORD_FORUM_POST_BODY_INVALID));
    let body = params
        .get("body")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("body must be a string"))?;
    validate_cord_forum_post_body(body).map_err(|e| invalid(&e.to_string()))
}

/// Decode `cord_forum_thread_list`'s params and read them as a page: the
/// activity order's cursor is `before_pinned` and `before_activity_seq`,
/// both or neither, and the new order's `before_seq`, and neither order
/// takes the other's.
fn parse_cord_forum_thread_list_params(
    params: Value,
) -> Result<(CordForumThreadListInput, CordForumThreadPage), JsonrpcError> {
    let input: CordForumThreadListInput = parse_strict_params(params)?;
    let limit = parse_limit_param(
        input.limit,
        CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT,
        CORD_FORUM_THREAD_LIST_LIMIT_MAX,
    )?;
    let order = match input.order {
        CordForumThreadListOrder::Activity => {
            if input.before_seq.is_some() {
                return Err(invalid_input_params(
                    "before_seq is the new order's cursor",
                    None,
                ));
            }
            let before = match (
                input.before_pinned,
                input.before_activity_seq.map(parse_seq_param).transpose()?,
            ) {
                (None, None) => None,
                (Some(pinned), Some(activity_seq)) => Some(CordForumActivityCursor {
                    pinned,
                    activity_seq,
                }),
                _ => {
                    return Err(invalid_input_params(
                        "before_pinned and before_activity_seq come together",
                        None,
                    ));
                }
            };
            CordForumThreadOrder::Activity { before }
        }
        CordForumThreadListOrder::New => {
            if input.before_pinned.is_some() || input.before_activity_seq.is_some() {
                return Err(invalid_input_params(
                    "before_pinned and before_activity_seq are the activity order's cursor",
                    None,
                ));
            }
            CordForumThreadOrder::New {
                before_seq: input.before_seq.map(parse_seq_param).transpose()?,
            }
        }
    };
    Ok((input, CordForumThreadPage { order, limit }))
}

/// Decode `cord_forum_post_list`'s params and read them as a page.
fn parse_cord_forum_post_list_params(
    params: Value,
) -> Result<(CordForumPostListInput, CordForumPostPage), JsonrpcError> {
    let input: CordForumPostListInput = parse_strict_params(params)?;
    let page = CordForumPostPage {
        after_seq: input.after_seq.map(parse_seq_param).transpose()?,
        limit: parse_limit_param(
            input.limit,
            CORD_FORUM_POST_LIST_LIMIT_DEFAULT,
            CORD_FORUM_POST_LIST_LIMIT_MAX,
        )?,
    };
    Ok((input, page))
}

/// Decode `cord_forum_read_set`'s params and read its `seqs`, 1 to
/// [`CORD_FORUM_READ_SEQS_MAX`] of them.
fn parse_cord_forum_read_set_params(
    params: Value,
) -> Result<(CordForumReadSetInput, Vec<i64>), JsonrpcError> {
    let input: CordForumReadSetInput = parse_strict_params(params)?;
    if !(1..=CORD_FORUM_READ_SEQS_MAX).contains(&input.seqs.len()) {
        return Err(invalid_input_params(
            &format!("seqs must name 1 to {CORD_FORUM_READ_SEQS_MAX} posts"),
            None,
        ));
    }
    let seqs = input
        .seqs
        .iter()
        .map(|seq| match seq.0 {
            0 => Err(invalid_input_params("a post's seq is at least 1", None)),
            seq => parse_seq_param(seq),
        })
        .collect::<Result<_, _>>()?;
    Ok((input, seqs))
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_forum_thread_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumThreadCreateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_forum_thread_create";
    require_member(auth, input.cord_id)?;
    let sent = query_cord_forum_thread_create(
        client,
        &CordForumThreadDraft {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            title: &input.title,
            body: &input.body,
            nonce: &input.nonce,
        },
    )
    .await
    .map_err(|e| forum_error(METHOD, e))?;
    let created = match sent {
        CordPostSent::Written(created) => created,
        CordPostSent::Waiting(held) => {
            return answer_waiting(client, ctx, sets, METHOD, &held).await;
        }
    };
    // a repeat was published when it was written
    if let Some(audience) = created.written {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &created.thread, Some(&created.post)),
        );
    }
    Ok(json!({
        "outcome": "written",
        "thread": to_cord_forum_thread_json(&created.thread),
        "post": to_cord_forum_post_json(&created.post),
    }))
}

/// A create's or an edit's answer once it waits: `{outcome: 'waiting', hold}`,
/// the hold pushed to its author and deciders when this call held it or
/// changed its words (module doc §Approval).
async fn answer_waiting<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    sets: &CordSets,
    method: &str,
    held: &CordPostHeld,
) -> Result<Value, JsonrpcError> {
    if held.changed {
        queue_cord_hold_event(client, ctx, sets, method, &held.hold).await?;
    }
    Ok(json!({ "outcome": "waiting", "hold": to_cord_hold_json(&held.hold) }))
}

/// Push each held edit a delete or a written edit dropped, as withdrawn, to
/// its author and deciders.
async fn queue_dropped_holds<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    sets: &CordSets,
    method: &str,
    dropped: &[CordHoldRow],
) -> Result<(), JsonrpcError> {
    for hold in dropped {
        queue_cord_hold_event(client, ctx, sets, method, hold).await?;
    }
    Ok(())
}

async fn handle_cord_forum_post_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumPostCreateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_forum_post_create";
    require_member(auth, input.cord_id)?;
    let sent = query_cord_forum_reply_create(
        client,
        &CordForumReplyDraft {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            parent_id: input.parent_id,
            body: &input.body,
            nonce: &input.nonce,
        },
    )
    .await
    .map_err(|e| forum_error(METHOD, e))?;
    let created = match sent {
        CordPostSent::Written(created) => created,
        CordPostSent::Waiting(held) => {
            return answer_waiting(client, ctx, sets, METHOD, &held).await;
        }
    };
    // a repeat was published when it was written
    if let Some(written) = created.written {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            written.audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &written.thread, Some(&created.post)),
        );
    }
    Ok(json!({ "outcome": "written", "post": to_cord_forum_post_json(&created.post) }))
}

async fn handle_cord_forum_post_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumPostUpdateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_forum_post_update";
    require_member(auth, input.cord_id)?;
    let sent = query_cord_forum_post_update(
        client,
        &CordForumPostTarget {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            post_id: input.post_id,
        },
        &input.body,
        input.title.as_deref(),
    )
    .await
    .map_err(|e| forum_error(METHOD, e))?;
    let mut changed = match sent {
        CordPostSent::Written(changed) => changed,
        CordPostSent::Waiting(held) => {
            return answer_waiting(client, ctx, sets, METHOD, &held).await;
        }
    };
    if let Some(audience) = changed.written.take() {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &changed.thread, Some(&changed.post)),
        );
    }
    queue_dropped_holds(client, ctx, sets, METHOD, &changed.dropped_holds).await?;
    let mut answer = to_cord_forum_post_changed_json(&changed);
    answer["outcome"] = json!("written");
    Ok(answer)
}

async fn handle_cord_forum_post_delete<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumPostDeleteInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let mut changed = query_cord_forum_post_delete(
        client,
        &CordForumPostTarget {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            post_id: input.post_id,
        },
    )
    .await
    .map_err(|e| forum_error("cord_forum_post_delete", e))?;
    if let Some(audience) = changed.written.take() {
        let post = &changed.post;
        if post.deleted_by_author == Some(false) {
            audit_cord_event(
                client,
                ctx,
                Some(auth),
                CORD_FORUM_POST_DELETE_AUDIT_EVENT,
                json!({
                    "cord_id": input.cord_id,
                    "space_id": post.space_id,
                    "thread_id": post.thread_id,
                    "post_id": post.id,
                    "seq": post.seq,
                    "author_id": post.author_id,
                }),
            )
            .await?;
        }
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &changed.thread, Some(post)),
        );
    }
    queue_dropped_holds(
        client,
        ctx,
        sets,
        "cord_forum_post_delete",
        &changed.dropped_holds,
    )
    .await?;
    Ok(to_cord_forum_post_changed_json(&changed))
}

async fn handle_cord_forum_thread_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumThreadUpdateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let updated = query_cord_forum_thread_update(
        client,
        &CordForumThreadFlags {
            writer: CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
            thread_id: input.thread_id,
            pinned: input.pinned,
            locked: input.locked,
        },
    )
    .await
    .map_err(|e| forum_error("cord_forum_thread_update", e))?;
    let thread = &updated.thread;
    if let Some(written) = updated.written {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            CORD_FORUM_THREAD_UPDATE_AUDIT_EVENT,
            to_cord_forum_thread_update_audit(
                input.cord_id,
                thread,
                written.pinned,
                written.locked,
            ),
        )
        .await?;
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            written.audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, thread, None),
        );
    }
    Ok(json!({ "thread": to_cord_forum_thread_json(thread) }))
}

/// What [`CORD_FORUM_THREAD_UPDATE_AUDIT_EVENT`] records: the thread, and each
/// flag that changed as it now is, one that didn't left out.
fn to_cord_forum_thread_update_audit(
    cord_id: Uuid,
    thread: &CordForumThreadRow,
    pinned: Option<bool>,
    locked: Option<bool>,
) -> Value {
    let mut metadata = json!({
        "cord_id": cord_id,
        "space_id": thread.space_id,
        "thread_id": thread.id,
        "seq": thread.seq,
    });
    for (flag, changed) in [("pinned", pinned), ("locked", locked)] {
        if let Some(now) = changed {
            metadata[flag] = json!(now);
        }
    }
    metadata
}

async fn handle_cord_forum_thread_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumThreadListInput,
    page: CordForumThreadPage,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let listed =
        query_cord_forum_thread_list(client, input.cord_id, input.space_id, auth.actor.id, page)
            .await
            .map_err(|e| forum_error("cord_forum_thread_list", e))?;
    Ok(to_cord_forum_threads_json(&listed))
}

async fn handle_cord_forum_thread_change_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumThreadChangeListInput,
    page: CordForumChangePage,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let listed = query_cord_forum_thread_change_list(
        client,
        input.cord_id,
        input.space_id,
        auth.actor.id,
        page,
    )
    .await
    .map_err(|e| forum_error("cord_forum_thread_change_list", e))?;
    Ok(to_cord_forum_threads_json(&listed))
}

async fn handle_cord_forum_post_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumPostListInput,
    page: CordForumPostPage,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let listed = query_cord_forum_post_list(
        client,
        input.cord_id,
        input.space_id,
        input.thread_id,
        auth.actor.id,
        page,
    )
    .await
    .map_err(|e| forum_error("cord_forum_post_list", e))?;
    Ok(to_cord_forum_posts_json(&listed))
}

async fn handle_cord_forum_post_change_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumPostChangeListInput,
    page: CordForumChangePage,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let listed = query_cord_forum_post_change_list(
        client,
        input.cord_id,
        input.space_id,
        input.thread_id,
        auth.actor.id,
        page,
    )
    .await
    .map_err(|e| forum_error("cord_forum_post_change_list", e))?;
    Ok(to_cord_forum_posts_json(&listed))
}

async fn handle_cord_forum_read_set<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumReadSetInput,
    seqs: &[i64],
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    query_cord_forum_read_set(
        client,
        &CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
        input.thread_id,
        seqs,
    )
    .await
    .map_err(|e| forum_error("cord_forum_read_set", e))?;
    Ok(json!({ "ok": true }))
}

async fn handle_cord_forum_read_through<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumReadThroughInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let read_seq = query_cord_forum_read_through(
        client,
        &CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
        parse_seq_param(input.seq)?,
    )
    .await
    .map_err(|e| forum_error("cord_forum_read_through", e))?;
    Ok(json!({ "read_seq": read_seq }))
}

async fn handle_cord_forum_thread_read_through<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumThreadReadThroughInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let read_seq = query_cord_forum_thread_read_through(
        client,
        &CordSpaceWriter::of_request(auth, input.cord_id, input.space_id),
        input.thread_id,
        parse_seq_param(input.seq)?,
    )
    .await
    .map_err(|e| forum_error("cord_forum_thread_read_through", e))?;
    Ok(json!({ "read_seq": read_seq }))
}

async fn handle_cord_forum_unread_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordForumUnreadListInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let unread = query_cord_forum_unread_list(client, input.cord_id, auth.actor.id)
        .await
        .map_err(|e| forum_error("cord_forum_unread_list", e))?;
    let spaces: Vec<Value> = unread.iter().map(to_cord_forum_unread_json).collect();
    Ok(json!({ "spaces": spaces }))
}

// -- Specs --------------------------------------------------------------------

/// The forum's action specs, its writes publishing to `sets`.
fn cord_forum_action_specs(sets: &CordSets) -> Vec<ActionSpec> {
    let [sets, reply_sets, update_sets, delete_sets, flag_sets] =
        std::array::from_fn(|_| sets.clone());
    let space_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
    ];
    let thread_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
        ("thread_id", IdAccess::Bound { to: "cord_id" }),
    ];
    let post_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
        ("post_id", IdAccess::Bound { to: "cord_id" }),
    ];
    vec![
        ActionSpec::with_side_effects(
            "cord_forum_thread_create",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_forum_thread_create_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_forum_thread_create(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_forum_thread_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, page) = parse_cord_forum_thread_list_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_forum_thread_list(auth, &input, page))
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_forum_post_create",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = reply_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_forum_post_create_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_forum_post_create(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
            ("parent_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_forum_post_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, page) = parse_cord_forum_post_list_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_forum_post_list(auth, &input, page))
                })
            }),
        )
        .with_id_access(thread_access)
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_forum_post_update",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = update_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_forum_post_update_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_forum_post_update(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(post_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_forum_post_delete",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = delete_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordForumPostDeleteInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_forum_post_delete(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(post_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_forum_thread_update",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let sets = flag_sets.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_forum_thread_update_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_forum_thread_update(auth, &input, &sets)
                    )
                })
            }),
        )
        .with_id_access(thread_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_forum_thread_change_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, page) = parse_cord_forum_thread_change_list_params(params)?;
                    fuz_db::action_db_call!(
                        ctx,
                        handle_cord_forum_thread_change_list(auth, &input, page)
                    )
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::read_only(
            "cord_forum_post_change_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, page) = parse_cord_forum_post_change_list_params(params)?;
                    fuz_db::action_db_call!(
                        ctx,
                        handle_cord_forum_post_change_list(auth, &input, page)
                    )
                })
            }),
        )
        .with_id_access(thread_access)
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_forum_read_set",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let (input, seqs) = parse_cord_forum_read_set_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_forum_read_set(auth, &input, &seqs))
                })
            }),
        )
        .with_id_access(thread_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_forum_read_through",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordForumReadThroughInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_forum_read_through(auth, &input))
                })
            }),
        )
        .with_id_access(space_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_forum_thread_read_through",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordForumThreadReadThroughInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(
                        ctx,
                        handle_cord_forum_thread_read_through(auth, &input)
                    )
                })
            }),
        )
        .with_id_access(thread_access)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_forum_unread_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordForumUnreadListInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_forum_unread_list(auth, &input))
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
    use crate::cord_forum_queries::{CORD_FORUM_POST_MAX, CORD_FORUM_THREAD_TITLE_LENGTH_MAX};
    use fuz_http::{INVALID_PARAMS_MESSAGE, JsonrpcErrorCode};

    const CORD_ID: &str = "11111111-1111-4111-8111-111111111111";
    const SPACE_ID: &str = "33333333-3333-4333-8333-333333333333";
    const PARENT_ID: &str = "55555555-5555-4555-8555-555555555555";
    const NONCE: &str = "44444444-4444-4444-8444-444444444444";

    #[test]
    fn specs_declare_their_auth_effects_and_budgets() {
        let specs = CordForum::new(CordSets::detached()).action_specs();
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(
            methods,
            [
                "cord_forum_thread_create",
                "cord_forum_thread_list",
                "cord_forum_post_create",
                "cord_forum_post_list",
                "cord_forum_post_update",
                "cord_forum_post_delete",
                "cord_forum_thread_update",
                "cord_forum_thread_change_list",
                "cord_forum_post_change_list",
                "cord_forum_read_set",
                "cord_forum_read_through",
                "cord_forum_thread_read_through",
                "cord_forum_unread_list",
            ]
        );
        let [
            thread_create,
            thread_list,
            post_create,
            post_list,
            post_update,
            post_delete,
            thread_update,
            thread_change_list,
            post_change_list,
            read_set,
            read_through,
            thread_read_through,
            unread_list,
        ] = specs.as_slice()
        else {
            panic!("the forum specs");
        };
        // marking posts read changes what the caller alone sees, so a token may
        for (write, credentials) in [
            (thread_create, CredentialGate::SESSION_ONLY),
            (post_create, CredentialGate::SESSION_ONLY),
            (post_update, CredentialGate::SESSION_ONLY),
            (post_delete, CredentialGate::SESSION_ONLY),
            (thread_update, CredentialGate::SESSION_ONLY),
            (read_set, CredentialGate::Any),
            (read_through, CredentialGate::Any),
            (thread_read_through, CredentialGate::Any),
        ] {
            assert!(write.side_effects, "{}", write.method);
            assert_eq!(write.auth.credentials, credentials, "{}", write.method);
            assert_eq!(
                write.rate_limit,
                Some(RateLimitClass::Mutation),
                "{}",
                write.method
            );
        }
        for read in [
            thread_list,
            post_list,
            thread_change_list,
            post_change_list,
            unread_list,
        ] {
            assert!(!read.side_effects, "{}", read.method);
            assert_eq!(
                read.auth.credentials,
                CredentialGate::Any,
                "{}",
                read.method
            );
            assert_eq!(
                read.rate_limit,
                Some(RateLimitClass::Account),
                "{}",
                read.method
            );
        }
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

    #[test]
    fn a_valid_thread_create_parses_trimmed() {
        let parsed = parse_cord_forum_thread_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "title": "  the plan ",
            "body": "  first, \n then  ",
            "nonce": NONCE,
            "acting": "22222222-2222-4222-9222-222222222222",
        }))
        .expect("parses");
        assert_eq!(parsed.title, "the plan");
        assert_eq!(parsed.body, "first, \n then");
        assert_eq!(parsed.nonce, NONCE);
        let longest = "🌙".repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX);
        let parsed = parse_cord_forum_thread_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "title": longest,
            "body": "x".repeat(CORD_FORUM_POST_MAX),
            "nonce": NONCE,
        }))
        .expect("parses at the caps");
        assert_eq!(parsed.title, longest);
    }

    /// Every refusal of `title`, then `body`, carries its reason, in the
    /// twin's field order: a bad title's wins over a bad body's, and a bad
    /// body's over a bad nonce.
    #[test]
    fn every_title_and_body_refusal_carries_its_reason() {
        let base = || json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "nonce": "?" });
        for title in [
            None,
            Some(Value::Null),
            Some(json!(7)),
            Some(json!("")),
            Some(json!(" \u{200B} ")),
            Some(json!("two\nlines")),
            Some(json!("x".repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX + 1))),
        ] {
            let mut params = base();
            params["body"] = json!("");
            if let Some(title) = title {
                params["title"] = title;
            }
            assert_refused(
                parse_cord_forum_thread_create_params(&params),
                Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID),
                &params.to_string(),
            );
        }
        for body in [
            None,
            Some(Value::Null),
            Some(json!(7)),
            Some(json!("")),
            Some(json!(" \n\u{200B} ")),
            Some(json!("x".repeat(CORD_FORUM_POST_MAX + 1))),
        ] {
            let mut thread = base();
            thread["title"] = json!("t");
            let mut reply = base();
            reply["parent_id"] = json!(PARENT_ID);
            // an edit's bad title comes after its bad body
            let mut edit = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "post_id": PARENT_ID, "title": "" });
            if let Some(body) = body {
                thread["body"] = body.clone();
                reply["body"] = body.clone();
                edit["body"] = body;
            }
            assert_refused(
                parse_cord_forum_post_update_params(&edit),
                Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
                &edit.to_string(),
            );
            assert_refused(
                parse_cord_forum_thread_create_params(&thread),
                Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
                &thread.to_string(),
            );
            assert_refused(
                parse_cord_forum_post_create_params(&reply),
                Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
                &reply.to_string(),
            );
        }
    }

    /// An unknown key, a bad field ahead of the reasoned ones, or a bad nonce
    /// behind them, is refused with no reason.
    #[test]
    fn fields_but_the_title_and_body_refuse_with_no_reason() {
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "title": "t", "body": "b", "nonce": NONCE, "extra": 1 }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "title": "", "body": "", "parent_id": PARENT_ID }),
            json!({ "space_id": SPACE_ID, "title": "", "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": "not-a-uuid", "title": "", "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "title": "t", "body": "b" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "title": "t", "body": "b", "nonce": "a b" }),
        ] {
            assert_refused(
                parse_cord_forum_thread_create_params(&params),
                None,
                &params.to_string(),
            );
        }
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "parent_id": PARENT_ID, "body": "b", "nonce": NONCE, "title": "t" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "parent_id": "x", "body": "" }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "parent_id": PARENT_ID, "body": "b", "nonce": 7 }),
        ] {
            assert_refused(
                parse_cord_forum_post_create_params(&params),
                None,
                &params.to_string(),
            );
        }
        let parsed = parse_cord_forum_post_create_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "parent_id": PARENT_ID,
            "body": " a reply ",
            "nonce": NONCE,
        }))
        .expect("parses");
        assert_eq!(parsed.body, "a reply");
        assert_eq!(
            parsed.parent_id,
            Uuid::from_u128(0x5555_5555_5555_4555_8555_5555_5555_5555)
        );
    }

    #[test]
    fn a_post_edit_reads_a_title_only_when_given() {
        let with = |title: Option<Value>| {
            let mut params = json!({
                "cord_id": CORD_ID,
                "space_id": SPACE_ID,
                "post_id": PARENT_ID,
                "body": " a body ",
            });
            if let Some(title) = title {
                params["title"] = title;
            }
            params
        };
        let parsed = parse_cord_forum_post_update_params(&with(None)).expect("parses");
        assert_eq!((parsed.body.as_str(), parsed.title), ("a body", None));
        let parsed =
            parse_cord_forum_post_update_params(&with(Some(json!(" a title ")))).expect("parses");
        assert_eq!(parsed.title.as_deref(), Some("a title"));
        for title in [Value::Null, json!(""), json!(7), json!("two\nlines")] {
            assert_refused(
                parse_cord_forum_post_update_params(&with(Some(title.clone()))),
                Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID),
                &title.to_string(),
            );
        }
        let mut extra = with(None);
        extra["nonce"] = json!(NONCE);
        assert_refused(
            parse_cord_forum_post_update_params(&extra),
            None,
            "an extra key",
        );
    }

    #[test]
    fn a_thread_update_names_a_flag() {
        let with = |extra: Value| {
            let mut params =
                json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "thread_id": PARENT_ID });
            for (key, value) in extra.as_object().expect("an object") {
                params[key] = value.clone();
            }
            params
        };
        for (extra, flags) in [
            (json!({ "pinned": true }), (Some(true), None)),
            (json!({ "locked": false }), (None, Some(false))),
            (
                json!({ "pinned": false, "locked": true }),
                (Some(false), Some(true)),
            ),
        ] {
            let parsed = parse_cord_forum_thread_update_params(with(extra)).expect("parses");
            assert_eq!((parsed.pinned, parsed.locked), flags);
        }
        for extra in [
            json!({}),
            json!({ "pinned": null }),
            json!({ "pinned": true, "locked": null }),
            json!({ "locked": "yes" }),
            json!({ "pinned": true, "title": "t" }),
        ] {
            assert_refused(
                parse_cord_forum_thread_update_params(with(extra.clone())),
                None,
                &extra.to_string(),
            );
        }
    }

    #[test]
    fn a_change_list_reads_its_page() {
        let threads = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID });
        let mut posts = threads.clone();
        posts["thread_id"] = json!(PARENT_ID);
        let with = |params: &Value, extra: &Value| {
            let mut params = params.clone();
            for (key, value) in extra.as_object().expect("an object") {
                params[key] = value.clone();
            }
            params
        };
        let cursor = json!({ "after_changed_seq": 0 });
        let (_, page) =
            parse_cord_forum_thread_change_list_params(with(&threads, &cursor)).expect("parses");
        assert_eq!(
            (page.after_changed_seq, page.limit),
            (0, CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT)
        );
        let (_, page) =
            parse_cord_forum_post_change_list_params(with(&posts, &cursor)).expect("parses");
        assert_eq!(
            (page.after_changed_seq, page.limit),
            (0, CORD_FORUM_POST_LIST_LIMIT_DEFAULT)
        );
        for extra in [
            json!({}),
            json!({ "after_changed_seq": null }),
            json!({ "after_changed_seq": -1 }),
            json!({ "after_changed_seq": 1, "limit": 0 }),
            json!({ "after_changed_seq": 1, "limit": CORD_FORUM_POST_LIST_LIMIT_MAX + 1 }),
            json!({ "after_changed_seq": 1, "after_seq": 1 }),
        ] {
            assert_refused(
                parse_cord_forum_thread_change_list_params(with(&threads, &extra)),
                None,
                &extra.to_string(),
            );
            assert_refused(
                parse_cord_forum_post_change_list_params(with(&posts, &extra)),
                None,
                &extra.to_string(),
            );
        }
    }

    /// Only ids, the thread's number, and the flags that changed: never its
    /// title.
    #[test]
    fn a_thread_updates_audit_names_what_changed() {
        let thread = a_thread();
        let ids = json!({
            "cord_id": Uuid::from_u128(9),
            "space_id": thread.space_id,
            "thread_id": thread.id,
            "seq": thread.seq,
        });
        for (pinned, locked, flags) in [
            (Some(true), None, json!({ "pinned": true })),
            (None, Some(false), json!({ "locked": false })),
            (
                Some(false),
                Some(true),
                json!({ "pinned": false, "locked": true }),
            ),
        ] {
            let mut expected = ids.clone();
            for (key, value) in flags.as_object().expect("an object") {
                expected[key] = value.clone();
            }
            assert_eq!(
                to_cord_forum_thread_update_audit(Uuid::from_u128(9), &thread, pinned, locked),
                expected
            );
        }
    }

    #[test]
    fn a_thread_list_reads_its_order_and_cursor() {
        let ids = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID });
        let with = |extra: Value| {
            let mut params = ids.clone();
            for (key, value) in extra.as_object().expect("an object") {
                params[key] = value.clone();
            }
            params
        };
        for (params, page) in [
            (
                with(json!({ "order": "activity" })),
                CordForumThreadPage {
                    order: CordForumThreadOrder::Activity { before: None },
                    limit: CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT,
                },
            ),
            (
                with(json!({
                    "order": "activity",
                    "before_pinned": true,
                    "before_activity_seq": 9,
                    "limit": CORD_FORUM_THREAD_LIST_LIMIT_MAX,
                })),
                CordForumThreadPage {
                    order: CordForumThreadOrder::Activity {
                        before: Some(CordForumActivityCursor {
                            pinned: true,
                            activity_seq: 9,
                        }),
                    },
                    limit: CORD_FORUM_THREAD_LIST_LIMIT_MAX,
                },
            ),
            (
                with(json!({ "order": "new", "before_seq": 4, "limit": 1 })),
                CordForumThreadPage {
                    order: CordForumThreadOrder::New {
                        before_seq: Some(4),
                    },
                    limit: 1,
                },
            ),
        ] {
            let (_, parsed) = parse_cord_forum_thread_list_params(params.clone()).expect("parses");
            assert_eq!(parsed, page, "{params}");
        }
        let max = CORD_FORUM_THREAD_LIST_LIMIT_MAX;
        for params in [
            ids.clone(),
            with(json!({ "order": "top" })),
            with(json!({ "order": null })),
            with(json!({ "order": "activity", "before_pinned": true })),
            with(json!({ "order": "activity", "before_activity_seq": 3 })),
            with(json!({ "order": "activity", "before_seq": 3 })),
            with(json!({ "order": "activity", "before_pinned": "yes", "before_activity_seq": 3 })),
            with(json!({ "order": "activity", "before_pinned": null, "before_activity_seq": 3 })),
            with(json!({ "order": "new", "before_pinned": false })),
            with(json!({ "order": "new", "before_activity_seq": 3 })),
            with(json!({ "order": "new", "before_seq": -1 })),
            with(json!({ "order": "new", "limit": 0 })),
            with(json!({ "order": "new", "limit": max + 1 })),
            with(json!({ "order": "new", "extra": 1 })),
        ] {
            assert_refused(
                parse_cord_forum_thread_list_params(params.clone()),
                None,
                &params.to_string(),
            );
        }
    }

    #[test]
    fn a_post_list_reads_its_page() {
        let ids = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "thread_id": PARENT_ID });
        let (_, page) = parse_cord_forum_post_list_params(ids.clone()).expect("parses");
        assert_eq!(
            page,
            CordForumPostPage {
                after_seq: None,
                limit: CORD_FORUM_POST_LIST_LIMIT_DEFAULT,
            }
        );
        let mut params = ids.clone();
        params["after_seq"] = json!(0);
        params["limit"] = json!(CORD_FORUM_POST_LIST_LIMIT_MAX);
        let (input, page) = parse_cord_forum_post_list_params(params).expect("parses");
        assert_eq!(
            page,
            CordForumPostPage {
                after_seq: Some(0),
                limit: CORD_FORUM_POST_LIST_LIMIT_MAX,
            }
        );
        assert_eq!(
            input.thread_id,
            Uuid::from_u128(0x5555_5555_5555_4555_8555_5555_5555_5555)
        );
        for (key, value) in [
            ("after_seq", json!(-1)),
            ("after_seq", json!(1.5)),
            ("limit", json!(0)),
            ("limit", json!(CORD_FORUM_POST_LIST_LIMIT_MAX + 1)),
            ("before_seq", json!(1)),
            ("thread_id", json!("x")),
        ] {
            let mut params = ids.clone();
            params[key] = value;
            assert_refused(
                parse_cord_forum_post_list_params(params.clone()),
                None,
                &params.to_string(),
            );
        }
    }

    /// The twin's `CordForumReadSetInput` cases, in
    /// `cord_action_specs.test.ts`.
    #[test]
    fn a_read_set_reads_its_seqs() {
        let with = |seqs: Value| {
            json!({
                "cord_id": CORD_ID,
                "space_id": SPACE_ID,
                "thread_id": PARENT_ID,
                "seqs": seqs,
            })
        };
        let full: Vec<usize> = (1..=CORD_FORUM_READ_SEQS_MAX).collect();
        for (seqs, read) in [
            (json!([1]), vec![1]),
            (json!([7, 7.0, 3]), vec![7, 7, 3]),
            (
                json!(full),
                full.iter()
                    .map(|seq| i64::try_from(*seq).expect("a seq"))
                    .collect(),
            ),
        ] {
            let (_, parsed) = parse_cord_forum_read_set_params(with(seqs)).expect("parses");
            assert_eq!(parsed, read);
        }
        let over: Vec<usize> = (1..=CORD_FORUM_READ_SEQS_MAX + 1).collect();
        for seqs in [
            json!([]),
            json!(over),
            json!([0]),
            json!([-1]),
            json!([1.5]),
            json!(["1"]),
            json!([null]),
            json!(1),
            Value::Null,
        ] {
            assert_refused(
                parse_cord_forum_read_set_params(with(seqs.clone())),
                None,
                &seqs.to_string(),
            );
        }
        let mut extra = with(json!([1]));
        extra["seq"] = json!(1);
        assert_refused(
            parse_cord_forum_read_set_params(extra),
            None,
            "an extra key",
        );
    }

    #[test]
    fn unread_json_names_its_threads_and_posts() {
        assert_eq!(
            to_cord_forum_unread_json(&CordForumUnread {
                space_id: Uuid::from_u128(1),
                last_seq: 9,
                threads: vec![CordForumThreadUnread {
                    thread_id: Uuid::from_u128(2),
                    seqs: vec![3, 8],
                    has_more: true,
                    mentions: vec![8],
                }],
                has_more: false,
            }),
            json!({
                "space_id": Uuid::from_u128(1),
                "last_seq": 9,
                "threads": [{
                    "thread_id": Uuid::from_u128(2),
                    "seqs": [3, 8],
                    "has_more": true,
                    "mentions": [8],
                }],
                "has_more": false,
            })
        );
    }

    #[test]
    fn errors_map_to_their_reasons() {
        let refusal = |e| {
            let err = forum_error("m", e);
            (err.code, err.data.and_then(|d| d.get("reason").cloned()))
        };
        assert_eq!(
            refusal(CordForumError::CordNotFound).1,
            Some(json!("cord_not_found"))
        );
        assert_eq!(
            refusal(CordForumError::SpaceNotFound).1,
            Some(json!(ERROR_CORD_SPACE_NOT_FOUND))
        );
        assert_eq!(
            refusal(CordForumError::ThreadNotFound).1,
            Some(json!(ERROR_CORD_FORUM_THREAD_NOT_FOUND))
        );
        assert_eq!(
            refusal(CordForumError::PostNotFound).1,
            Some(json!(ERROR_CORD_FORUM_POST_NOT_FOUND))
        );
        assert_eq!(
            refusal(CordForumError::NonceTaken),
            (JsonrpcErrorCode::InvalidParams, None)
        );
        for (error, reason) in [
            (
                CordForumError::PostForbidden,
                ERROR_CORD_FORUM_POST_FORBIDDEN,
            ),
            (
                CordForumError::ThreadForbidden,
                ERROR_CORD_FORUM_THREAD_FORBIDDEN,
            ),
            (CordForumError::ThreadLocked, ERROR_CORD_FORUM_THREAD_LOCKED),
        ] {
            assert_eq!(
                refusal(error),
                (JsonrpcErrorCode::Forbidden, Some(json!(reason)))
            );
        }
        assert_eq!(
            refusal(CordForumError::ReplyTitle),
            (
                JsonrpcErrorCode::InvalidParams,
                Some(json!(ERROR_CORD_FORUM_THREAD_TITLE_INVALID))
            )
        );
    }

    /// A pinned thread with replies, one of them deleted.
    fn a_thread() -> CordForumThreadRow {
        CordForumThreadRow {
            id: Uuid::from_u128(1),
            space_id: Uuid::from_u128(2),
            seq: 3,
            title: "the plan".to_owned(),
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            activity_seq: 7,
            activity_at: "2026-01-02T00:00:00Z".to_owned(),
            reply_count: 4,
            pinned: true,
            locked: false,
            changed_seq: 11,
            live_count: 4,
            author_id: None,
        }
    }

    #[test]
    fn thread_and_post_json_carry_their_places() {
        let thread = a_thread();
        assert_eq!(
            to_cord_forum_thread_json(&thread),
            json!({
                "id": Uuid::from_u128(1),
                "space_id": Uuid::from_u128(2),
                "seq": 3,
                "title": "the plan",
                "author_id": null,
                "created_at": "2026-01-01T00:00:00Z",
                "activity_seq": 7,
                "activity_at": "2026-01-02T00:00:00Z",
                "reply_count": 4,
                "pinned": true,
                "locked": false,
                "changed_seq": 11,
                "live_count": 4,
            })
        );
        let post = CordForumPostRow {
            id: Uuid::from_u128(5),
            space_id: Uuid::from_u128(2),
            thread_id: Uuid::from_u128(1),
            parent_id: Some(Uuid::from_u128(6)),
            depth: 2,
            seq: 7,
            author_id: Some(Uuid::from_u128(8)),
            body: "hi".to_owned(),
            nonce: "n".to_owned(),
            created_at: "2026-01-02T00:00:00Z".to_owned(),
            edited_at: None,
            deleted_at: None,
            deleted_by: Some(Uuid::from_u128(9)),
            revision: 0,
            deleted_by_author: None,
            title: None,
            changed_seq: 10,
            mentions: vec![Uuid::from_u128(11), Uuid::from_u128(12)],
        };
        assert_eq!(
            to_cord_forum_post_json(&post),
            json!({
                "id": Uuid::from_u128(5),
                "space_id": Uuid::from_u128(2),
                "thread_id": Uuid::from_u128(1),
                "parent_id": Uuid::from_u128(6),
                "depth": 2,
                "seq": 7,
                "author_id": Uuid::from_u128(8),
                "body": "hi",
                "created_at": "2026-01-02T00:00:00Z",
                "edited_at": null,
                "deleted_at": null,
                "nonce": "n",
                "revision": 0,
                "deleted_by_author": null,
                "changed_seq": 10,
                "mentions": [Uuid::from_u128(11), Uuid::from_u128(12)],
            })
        );
        // the push carries each as its list answers it
        assert_eq!(
            to_cord_forum_event_params(Uuid::from_u128(9), &thread, Some(&post)),
            json!({
                "cord_id": Uuid::from_u128(9),
                "space_id": Uuid::from_u128(2),
                "thread": to_cord_forum_thread_json(&thread),
                "post": to_cord_forum_post_json(&post),
            })
        );
        // a pin or a lock wrote no post
        assert_eq!(
            to_cord_forum_event_params(Uuid::from_u128(9), &thread, None)["post"],
            Value::Null
        );
    }
}
