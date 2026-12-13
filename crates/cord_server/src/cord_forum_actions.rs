//! Cord's forum actions, mounted with the forum kind
//! ([`crate::cord_kinds::CordKinds::action_specs`]).
//!
//! - `cord_forum_thread_create`: any member who sees the space, over a
//!   cookie session only. Starts a thread (`title`, under the cord name
//!   rules) with its opening post (`body`, under `cord_text`'s rules), both
//!   numbered next in the space ([`crate::cord_forum_queries`]), and answers
//!   `{thread, post}`; once it commits, publishes them as
//!   [`CORD_FORUM_EVENT_METHOD`] (§Pushes). It takes the client's `nonce`: a
//!   create repeating a nonce its author already used in the space for a
//!   thread answers that thread and post, writing and publishing nothing; one
//!   its author used for a reply is refused as invalid params, with no reason.
//! - `cord_forum_post_create`: any member who sees the space, over a cookie
//!   session only. Replies to a post of the space (`parent_id`), below it in
//!   its thread, moving the thread's activity and reply count, and answers
//!   `{post}`; once it commits, publishes the post with its thread as it now
//!   stands, as a thread create does. A nonce its author already used for a
//!   reply answers that reply, writing and publishing nothing; one used for a
//!   thread is refused as invalid params.
//! - `cord_forum_thread_list`: any member who sees the space, any
//!   credential. A page of the space's threads, each with its opening post's
//!   author: by `order` `activity` (pinned threads first, then the most
//!   recently active, past `before_pinned` and `before_activity_seq`, the
//!   last thread of the page before) or `new` (the newest first, below
//!   `before_seq`), at most `limit`
//!   ([`CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT`] when absent, at most
//!   [`CORD_FORUM_THREAD_LIST_LIMIT_MAX`]), with `has_more`.
//! - `cord_forum_post_list`: any member who sees the space, any credential.
//!   A thread and a page of its posts, oldest first, after `after_seq` when
//!   given, at most `limit` ([`CORD_FORUM_POST_LIST_LIMIT_DEFAULT`] when
//!   absent, at most [`CORD_FORUM_POST_LIST_LIMIT_MAX`]), with `has_more`; a
//!   parent always comes before its replies.
//!
//! Every verb names the cord and the space, and a reply and the post list a
//! post or a thread too. Anyone outside the cord gets `cord_not_found`, as
//! for a cord that doesn't exist, before any space is looked up; a member
//! naming a space that isn't a live forum space of the cord they see gets
//! `cord_space_not_found`; and a thread or post the space doesn't hold
//! (missing, or another space's or cord's) gets `cord_forum_thread_not_found`
//! or `cord_forum_post_not_found`. The request's role-grant snapshot answers
//! `cord_not_found` early; each verb then passes the gate, which reads
//! membership afresh ([`crate::cord_space_gate::query_cord_space_for_member`]).
//!
//! **Credentials.** A thread or a reply goes out in its author's name to
//! everyone who sees the space, so the two writes take a cookie session only
//! ([`CredentialGate::SESSION_ONLY`]), as chat's do; a token gets the spine's
//! `credential_type_required`. The lists take any credential.
//!
//! **Budgets.** The writes charge the per-account mutation budget, the lists
//! the per-account budget, as chat's do.
//!
//! **Pushes.** A thread create and a reply each publish one
//! [`CORD_FORUM_EVENT_METHOD`], `{cord_id, space_id, thread, post}`: the
//! thread as the write left it and the post it wrote, each as the lists
//! answer it. It goes to the cord's presence set, behind its publish fence,
//! so every tab subscribed to the cord hears it, the author's included, and
//! a restricted space's only to the viewers read under the space's counter
//! lock ([`crate::cord_sets`] §Restricted spaces). Two writes' pushes may
//! arrive out of order, so a reader keeps, of two copies of a thread, the one
//! with the higher `activity_seq`, which every reply moves and `reply_count`
//! moves with, and of two copies of a post the one with the higher
//! `revision`. A purge that nulls an author moves neither: a push written
//! before it names them still, as a page read before it does. A purge only
//! ever nulls an author, so of two copies of one thread or post a null
//! `author_id` wins, whichever is newer.
//!
//! Nothing here is audited: a post is the record of itself, with its author.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionSpec, action_handler};
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
use fuz_http::{
    InputShape, JsonrpcError, internal_error_with_source, invalid_input_params, not_found,
    parse_strict_params, parse_uuid_param, reject_unknown_keys,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::cord_not_found;
use crate::cord_forum_queries::{
    CORD_FORUM_POST_LIST_LIMIT_DEFAULT, CORD_FORUM_POST_LIST_LIMIT_MAX,
    CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT, CORD_FORUM_THREAD_LIST_LIMIT_MAX,
    CordForumActivityCursor, CordForumAuthor, CordForumError, CordForumPostPage, CordForumPostRow,
    CordForumReplyDraft, CordForumThreadDraft, CordForumThreadOrder, CordForumThreadPage,
    CordForumThreadRow, query_cord_forum_post_list, query_cord_forum_reply_create,
    query_cord_forum_thread_create, query_cord_forum_thread_list, validate_cord_forum_post_body,
    validate_cord_forum_thread_title,
};
use crate::cord_member_actions::require_member;
use crate::cord_nonce::{CORD_NONCE_LENGTH_MAX, is_cord_nonce};
use crate::cord_sets::CordSets;
use crate::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;

/// Error reason: the thread title is missing, not a string, empty, too long,
/// or has a forbidden or misplaced character — every refusal of `title` on
/// `cord_forum_thread_create`.
pub const ERROR_CORD_FORUM_THREAD_TITLE_INVALID: &str = "cord_forum_thread_title_invalid";

/// Error reason: the post body is missing, not a string, blank, or too long
/// — every refusal of `body` on `cord_forum_thread_create` and
/// `cord_forum_post_create`.
pub const ERROR_CORD_FORUM_POST_BODY_INVALID: &str = "cord_forum_post_body_invalid";

/// Error reason: no thread of the forum space has that id.
pub const ERROR_CORD_FORUM_THREAD_NOT_FOUND: &str = "cord_forum_thread_not_found";

/// Error reason: no post of the forum space has that id.
pub const ERROR_CORD_FORUM_POST_NOT_FOUND: &str = "cord_forum_post_not_found";

/// The notification a new thread or a reply publishes to its cord's presence
/// set.
///
/// Its params are `{cord_id, space_id, thread, post}`: the thread as it now
/// stands and the post just written, a new thread's its opening post. The TS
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
    /// Validated ([`is_cord_nonce`]).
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
    /// Validated ([`is_cord_nonce`]).
    nonce: String,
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

// -- Wire outputs -------------------------------------------------------------

/// A thread as the space's readers see it: `CordForumThreadJson` in
/// `cord_action_specs.ts`, its author its opening post's.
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
    })
}

/// A post as the space's readers see it: `CordForumPostJson` in
/// `cord_action_specs.ts`. Who deleted it isn't shown, only whether its
/// author did; its nonce is, to everyone, as a chat message's is.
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
    })
}

/// The params of [`CORD_FORUM_EVENT_METHOD`]: `CordForumEventParams` in
/// `cord_action_specs.ts`, the thread and the post as the lists answer them.
fn to_cord_forum_event_params(
    cord_id: Uuid,
    thread: &CordForumThreadRow,
    post: &CordForumPostRow,
) -> Value {
    json!({
        "cord_id": cord_id,
        "space_id": post.space_id,
        "thread": to_cord_forum_thread_json(thread),
        "post": to_cord_forum_post_json(post),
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
        CordForumError::Db(e) => internal_error_with_source(method, &e),
    }
}

// -- Params validation --------------------------------------------------------
//
// The two creates decode by hand, checking what the declared TS spec's schema
// refuses before the handler runs, in its issue order: an unknown key, then
// each field as the twin lists it. `title` and `body` carry their reasons;
// every other field is refused with no reason, as the twin declares none for
// them. The lists decode through serde, then check their cursors and bound
// their `limit`, every refusal reasonless. `acting` is declared on each, but
// the dispatcher's authorization phase reads and checks it.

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

/// Read and validate `params.nonce`, refused with no reason.
fn parse_nonce_param(params: &Value) -> Result<String, JsonrpcError> {
    params
        .get("nonce")
        .and_then(Value::as_str)
        .filter(|nonce| is_cord_nonce(nonce))
        .map(str::to_owned)
        .ok_or_else(|| {
            invalid_input_params(
                &format!(
                    "nonce must be 1 to {CORD_NONCE_LENGTH_MAX} ASCII letters, \
                     digits, '-', and '_'"
                ),
                None,
            )
        })
}

/// A list's `limit`, `default` when absent, else from 1 to `max`.
fn parse_limit(limit: Option<u32>, default: usize, max: usize) -> Result<usize, JsonrpcError> {
    limit.map_or(Ok(default), |limit| {
        usize::try_from(limit)
            .ok()
            .filter(|limit| (1..=max).contains(limit))
            .ok_or_else(|| invalid_input_params(&format!("limit must be from 1 to {max}"), None))
    })
}

/// A wire `seq`, which is at most `Number.MAX_SAFE_INTEGER`, so it fits.
fn parse_seq(seq: Option<u64>) -> Result<Option<i64>, JsonrpcError> {
    seq.map(i64::try_from)
        .transpose()
        .map_err(|_| invalid_input_params("a seq is out of range", None))
}

/// Decode `cord_forum_thread_list`'s params and read them as a page: the
/// activity order's cursor is `before_pinned` and `before_activity_seq`,
/// both or neither, and the new order's `before_seq`, and neither order
/// takes the other's.
fn parse_cord_forum_thread_list_params(
    params: Value,
) -> Result<(CordForumThreadListInput, CordForumThreadPage), JsonrpcError> {
    let input: CordForumThreadListInput = parse_strict_params(params)?;
    let limit = parse_limit(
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
            let before = match (input.before_pinned, parse_seq(input.before_activity_seq)?) {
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
                before_seq: parse_seq(input.before_seq)?,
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
        after_seq: parse_seq(input.after_seq)?,
        limit: parse_limit(
            input.limit,
            CORD_FORUM_POST_LIST_LIMIT_DEFAULT,
            CORD_FORUM_POST_LIST_LIMIT_MAX,
        )?,
    };
    Ok((input, page))
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_forum_thread_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumThreadCreateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let created = query_cord_forum_thread_create(
        client,
        &CordForumThreadDraft {
            author: CordForumAuthor {
                cord_id: input.cord_id,
                space_id: input.space_id,
                author_id: auth.actor.id,
                author_account_id: auth.account.id,
            },
            title: &input.title,
            body: &input.body,
            nonce: &input.nonce,
        },
    )
    .await
    .map_err(|e| forum_error("cord_forum_thread_create", e))?;
    // a repeat was published when it was written
    if created.created {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            created.audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &created.thread, &created.post),
        );
    }
    Ok(json!({
        "thread": to_cord_forum_thread_json(&created.thread),
        "post": to_cord_forum_post_json(&created.post),
    }))
}

async fn handle_cord_forum_post_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordForumPostCreateInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let created = query_cord_forum_reply_create(
        client,
        &CordForumReplyDraft {
            author: CordForumAuthor {
                cord_id: input.cord_id,
                space_id: input.space_id,
                author_id: auth.actor.id,
                author_account_id: auth.account.id,
            },
            parent_id: input.parent_id,
            body: &input.body,
            nonce: &input.nonce,
        },
    )
    .await
    .map_err(|e| forum_error("cord_forum_post_create", e))?;
    // a repeat was published when it was written
    if let Some(written) = created.written {
        sets.queue_publish(
            ctx.post_commit_effects,
            input.cord_id,
            written.audience,
            CORD_FORUM_EVENT_METHOD,
            to_cord_forum_event_params(input.cord_id, &written.thread, &created.post),
        );
    }
    Ok(json!({ "post": to_cord_forum_post_json(&created.post) }))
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
    let threads: Vec<Value> = listed
        .threads
        .iter()
        .map(to_cord_forum_thread_json)
        .collect();
    Ok(json!({ "threads": threads, "has_more": listed.has_more }))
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
    let posts: Vec<Value> = listed.posts.iter().map(to_cord_forum_post_json).collect();
    Ok(json!({
        "thread": to_cord_forum_thread_json(&listed.thread),
        "posts": posts,
        "has_more": listed.has_more,
    }))
}

// -- Specs --------------------------------------------------------------------

/// The forum's action specs, its writes publishing to `sets`.
fn cord_forum_action_specs(sets: &CordSets) -> Vec<ActionSpec> {
    let reply_sets = sets.clone();
    let sets = sets.clone();
    let space_access: &[(&str, IdAccess)] = &[
        ("cord_id", IdAccess::Member),
        ("space_id", IdAccess::Bound { to: "cord_id" }),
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
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
            ("thread_id", IdAccess::Bound { to: "cord_id" }),
        ])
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
            ]
        );
        let [thread_create, thread_list, post_create, post_list] = specs.as_slice() else {
            panic!("the forum specs");
        };
        for write in [thread_create, post_create] {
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
        for read in [thread_list, post_list] {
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
            if let Some(body) = body {
                thread["body"] = body.clone();
                reply["body"] = body;
            }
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
    }

    #[test]
    fn thread_and_post_json_carry_their_places() {
        let thread = CordForumThreadRow {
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
            author_id: None,
        };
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
            })
        );
        // the push carries each as its list answers it
        assert_eq!(
            to_cord_forum_event_params(Uuid::from_u128(9), &thread, &post),
            json!({
                "cord_id": Uuid::from_u128(9),
                "space_id": Uuid::from_u128(2),
                "thread": to_cord_forum_thread_json(&thread),
                "post": to_cord_forum_post_json(&post),
            })
        );
    }
}
