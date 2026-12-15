//! The chat attachment routes, mounted with the chat kind: the upload that
//! stores a file's bytes, and the read that serves a message's file back.
//!
//! - `POST /api/attachments?cord_id=&space_id=&name=&content_type=` (and
//!   an optional `acting`): the body is the file's raw bytes, sent as
//!   `application/octet-stream`, at most
//!   [`CORD_ATTACHMENT_SIZE_MAX`]. A live member of the cord who may
//!   see that chat space, over a cookie session only, streams it into the
//!   fact store as its acting actor's ([`crate::cord_chat_attachment_queries`]
//!   §Possession), and is answered `{hash, size}`: what a message create then
//!   names. Nothing else is written; the file belongs to no message until one
//!   names it.
//! - `GET /api/attachments/{cord_id}/{space_id}/{message_id}/{ordinal}`
//!   (and an optional `acting`): any credential a member's
//!   `cord_chat_message_list` takes, but a scope-narrowed API token. The file
//!   at `ordinal` of a live message of that chat space, to a live member of
//!   the cord who may see it, read afresh on every request.
//! - `GET /api/attachments/{cord_id}/{space_id}/holds/{hold_id}/{ordinal}`
//!   (and an optional `acting`): over a cookie session only, as the hold
//!   verbs are, since a held file is read by nobody else yet. For a post
//!   waiting for approval, or refused and still kept
//!   ([`crate::cord_hold_queries`]): the file at `ordinal` of such a hold of
//!   that chat space, to its author, or to an owner or steward of the cord,
//!   who sees every space, read afresh on every request. The bytes are held
//!   with the hold, which keeps their fact from the sweep.
//!
//! Neither is a JSON-RPC verb: the bodies are raw bytes. Each checks the
//! request at the server's front door itself (`fuz_auth::AuthGate`: the
//! origin, then the credential walk), resolves the acting actor, and passes
//! the chat gate (`crate::cord_space_gate::query_cord_space_for_member`)
//! as the chat verbs do, so per-space visibility applies to both. The fact
//! store's own serving routes are never mounted: its bare-hash read would
//! hand an instance admin any file, a restricted space's included.
//!
//! ## The upload's phases
//!
//! The content type first (`415 unsupported_content_type` for anything but
//! `application/octet-stream`, so no body a browser sends cross-origin
//! without a preflight is ever read; the group refuses those too), then the
//! query (`400 invalid_query_params` for an unknown key, a missing one, or an
//! id off the wire grammar, and `400 cord_chat_attachment_invalid` for a
//! `name` or `content_type` a message create would refuse), the credential
//! (`401 authentication_required`; `403 credential_type_required` for
//! anything but a cookie session, since the bytes become a message in the
//! uploader's name), the per-account budgets ([`CORD_ATTACHMENT_UPLOAD_RATE_LIMIT`]
//! and [`CORD_ATTACHMENT_UPLOAD_DAILY_RATE_LIMIT`], `429
//! rate_limit_exceeded` with `Retry-After`; an attempt they admit is held in
//! flight, then charged by any outcome but a busy refusal, a request cancelled
//! on the way included), the acting actor (the spine's `400 actor_required` and
//! `actor_not_on_account`), and the chat gate (`404 cord_not_found` to
//! anyone outside the cord, the IDOR mask, then `404 cord_space_not_found`
//! for a space that isn't a live chat space they may see). Only then is the
//! body looked at: a declared `Content-Length` past the cap is `413
//! payload_too_large`, then one upload per account at a time (`429
//! cord_chat_attachment_upload_busy`) and a bound on uploads in flight across
//! the process (`503 cord_chat_attachment_upload_busy`, with `Retry-After`),
//! then the bytes stream in, the cap enforced as they arrive (`413` again),
//! a full disk answering `507 storage_full`. The bytes have
//! `UPLOAD_DEADLINE` to arrive (`408 cord_chat_attachment_upload_timeout`
//! past it), so no upload holds a slot without end; members uploading at the
//! slowest rate the deadline allows can still fill every slot for its length,
//! so what bounds the process is the slot count, not the deadline. A
//! body that breaks off (the client gone, the connection cut) is `400
//! cord_chat_attachment_upload_incomplete`, logged at debug, not an error.
//!
//! The route group owns its body cap (`fuz_http::BodyCap::HandlerOwned`), as
//! the spine's other streamed uploads do: a stack cap would answer an
//! over-cap declaration ahead of the origin check and the gate, and an
//! undeclared over-cap body with a refusal the handler can't tell from a
//! dropped connection, where the store's own count answers the `413`. The
//! origin check still covers the group.
//!
//! ## The read
//!
//! Every refusal past the credential is one `404
//! cord_chat_attachment_not_found`, byte for byte: no such cord, a cord the
//! caller isn't in, a space they can't see, no such message, a deleted one, no
//! file at that place, and a malformed id alike; for a held file, a hold
//! approved, withdrawn, or past its keep, or someone else's to a member who
//! doesn't decide, alike too. A held file refuses anything but a cookie
//! session first, `403 credential_type_required`, as the upload does. The file
//! is served with `X-Content-Type-Options: nosniff` and the sandbox
//! `Content-Security-Policy` every fact carries
//! (`fuz_fact_serving::FACT_SECURITY_HEADERS`). A file declared as one of
//! [`crate::cord_attachments::CORD_ATTACHMENT_INLINE_CONTENT_TYPES`] is served
//! as that type, inline; any other, SVG included, as
//! `application/octet-stream` with `Content-Disposition: attachment`, a
//! download. `ETag` is the bytes' hash, answered `304` on a matching
//! `If-None-Match`, and `Cache-Control: private, no-cache`, so a browser
//! revalidates every use and a delete stops the file at once. No ranges.

#![expect(
    clippy::result_large_err,
    reason = "Err is the ready-to-return axum Response, the spine's REST handler idiom"
)]

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use axum::Router;
use axum::body::Body;
use axum::extract::{Extension, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use futures::TryStreamExt;
use fuz_auth::route_helpers::require_acting_actor;
use fuz_auth::{
    AuthGate, CredentialGate, RateLimitReservation, RateLimiter, RateLimiterMode,
    RateLimiterOptions, ResolvedAuth, credential_type_required_response, parse_acting_query,
    try_reserve_optional,
};
use fuz_crypto::ContentHash;
use fuz_fact::{FactContent, FactError, FactStore, PutOptions, PutStreamOutcome};
use fuz_http::{
    BodyCap, ClientIp, HeaderRead, RouteGroup, RouteParams, assert_known_query_keys, query_first,
    read_content_type, read_query_pairs, rest_error_response,
};
use serde_json::json;
use tokio::sync::Semaphore;
use tokio_util::io::{ReaderStream, StreamReader};
use uuid::Uuid;

use crate::cord_actions::ERROR_CORD_NOT_FOUND;
use crate::cord_attachments::{
    CORD_ATTACHMENT_SIZE_MAX, CordAttachmentFile, cord_attachment_is_inline,
    is_cord_attachment_content_type, validate_cord_attachment_name,
};
use crate::cord_chat_actions::ERROR_CORD_CHAT_ATTACHMENT_INVALID;
use crate::cord_chat_attachment_queries::query_cord_chat_attachment_for_member;
use crate::cord_chat_queries::CordChatError;
use crate::cord_hold_queries::{query_cord_hold_attachment_file, query_cord_hold_get};
use crate::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use crate::cord_space_gate::{CordSpaceGateError, query_cord_space_for_member};
use crate::cord_space_queries::CordSpaceKind;

/// The path both routes are under.
pub const CORD_CHAT_ATTACHMENTS_PATH: &str = "/api/attachments";

/// The path segment between a space and a held post's id in a held file's read:
/// `/api/attachments/{cord_id}/{space_id}/holds/{hold_id}/{ordinal}`.
///
/// The TS twin is `to_cord_held_attachment_path` in `cord_action_specs.ts`.
pub const CORD_HELD_ATTACHMENTS_SEGMENT: &str = "holds";

/// Error reason: the read's one refusal, whatever it refused (module doc
/// §The read).
pub const ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND: &str = "cord_chat_attachment_not_found";

/// Error reason: the uploader has an upload in flight already (`429`), or
/// the process is at its bound on uploads in flight (`503`).
pub const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY: &str = "cord_chat_attachment_upload_busy";

/// Error reason: the upload's body took longer than `UPLOAD_DEADLINE`
/// to arrive (`408`); nothing is stored.
pub const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT: &str = "cord_chat_attachment_upload_timeout";

/// Error reason: the upload's body broke off before its end, the client
/// gone or the connection cut (`400`); nothing is stored.
pub const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE: &str =
    "cord_chat_attachment_upload_incomplete";

/// The budget of uploads per account in a minute. The route is outside the
/// dispatcher, so it carries its own limiters; built through the process's
/// `RateLimiterMode`, so `testing_cordd` builds none.
pub const CORD_ATTACHMENT_UPLOAD_RATE_LIMIT: RateLimiterOptions = RateLimiterOptions {
    max_attempts: 30,
    window_ms: 60_000,
    max_keys: Some(fuz_auth::DEFAULT_RATE_LIMITER_MAX_KEYS),
};

/// The budget of uploads per account in a day, which with the size cap
/// bounds what one account stores in a day.
pub const CORD_ATTACHMENT_UPLOAD_DAILY_RATE_LIMIT: RateLimiterOptions = RateLimiterOptions {
    max_attempts: 500,
    window_ms: 24 * 60 * 60 * 1000,
    max_keys: Some(fuz_auth::DEFAULT_RATE_LIMITER_MAX_KEYS),
};

/// Uploads streaming at once across the process; one past it is refused,
/// not queued.
const UPLOADS_IN_FLIGHT_MAX: usize = 8;

/// The `Retry-After` an upload refused for the process's bound is given, in
/// seconds.
const UPLOAD_BUSY_RETRY_AFTER_SECONDS: u64 = 5;

/// The slowest an upload's body may arrive on average, in bytes a second: a
/// poor mobile link still clears it, while a client trickling bytes can't
/// hold one of the process's [`UPLOADS_IN_FLIGHT_MAX`] slots for long.
const UPLOAD_MIN_BYTES_PER_SECOND: u64 = 64 * 1024;

/// How long an upload's body may take to stream into the store: a file at
/// the cap at [`UPLOAD_MIN_BYTES_PER_SECOND`], whatever the file's size (a
/// smaller one gets the same budget). Past it the upload is `408`, and its
/// slot and the account's claim are given back.
const UPLOAD_DEADLINE: std::time::Duration =
    std::time::Duration::from_secs(CORD_ATTACHMENT_SIZE_MAX as u64 / UPLOAD_MIN_BYTES_PER_SECOND);

/// The surface a scope-narrowed API token is told it lacks on the read.
const CORD_ATTACHMENTS_SURFACE: fuz_auth::SurfaceCapability =
    fuz_auth::SurfaceCapability::new("surface:cord_attachments");

/// The upload's query keys.
const UPLOAD_QUERY_KEYS: &[&str] = &["cord_id", "space_id", "name", "content_type", "acting"];

/// The read's query keys.
const READ_QUERY_KEYS: &[&str] = &["acting"];

/// The upload's per-account limiters ([`CORD_ATTACHMENT_UPLOAD_RATE_LIMIT`]
/// and [`CORD_ATTACHMENT_UPLOAD_DAILY_RATE_LIMIT`]), absent under a mode that
/// builds none.
#[derive(Clone, Debug)]
pub struct CordAttachmentUploadLimiters {
    burst: Option<Arc<RateLimiter>>,
    daily: Option<Arc<RateLimiter>>,
}

impl CordAttachmentUploadLimiters {
    /// Both limiters, built through `mode`.
    #[must_use]
    pub fn new(mode: RateLimiterMode) -> Self {
        Self {
            burst: mode.limiter(CORD_ATTACHMENT_UPLOAD_RATE_LIMIT),
            daily: mode.limiter(CORD_ATTACHMENT_UPLOAD_DAILY_RATE_LIMIT),
        }
    }

    /// An attempt for `key` in flight on both, or the seconds to wait when
    /// either refuses it. The attempt is charged when recorded
    /// ([`UploadReservation::record`]) and when dropped unsettled (a request
    /// cancelled during the gate, or a panic: failing closed, as the spine's
    /// signup does); only [`UploadReservation::release`] gives it back.
    fn reserve(&self, key: &str) -> Result<UploadReservation<'_>, u64> {
        let mut burst =
            try_reserve_optional(self.burst.as_deref(), key).map_err(|l| l.retry_after)?;
        let mut daily =
            try_reserve_optional(self.daily.as_deref(), key).map_err(|l| l.retry_after)?;
        // armed only once both admit, so a refusal by the daily budget gives
        // the burst's attempt back
        burst.arm_charge_on_drop();
        daily.arm_charge_on_drop();
        Ok(UploadReservation { burst, daily })
    }
}

/// An upload's attempt, counted in flight against both budgets until it's
/// recorded or dropped.
#[derive(Debug)]
struct UploadReservation<'a> {
    burst: RateLimitReservation<'a>,
    daily: RateLimitReservation<'a>,
}

impl UploadReservation<'_> {
    /// Charge the attempt to both budgets.
    fn record(self) {
        self.burst.record();
        self.daily.record();
    }

    /// Give the attempt back to both budgets: a busy refusal costs nothing.
    fn release(self) {
        self.burst.release();
        self.daily.release();
    }
}

/// The bounds the limiters can't give: one upload per account at a time, and
/// `UPLOADS_IN_FLIGHT_MAX` across the process. Clones share them.
#[derive(Clone, Debug)]
pub struct CordAttachmentUploadCapacity {
    accounts: Arc<Mutex<HashSet<Uuid>>>,
    uploads: Arc<Semaphore>,
}

impl Default for CordAttachmentUploadCapacity {
    fn default() -> Self {
        Self {
            accounts: Arc::default(),
            uploads: Arc::new(Semaphore::new(UPLOADS_IN_FLIGHT_MAX)),
        }
    }
}

/// An account's one upload in flight, given back when dropped.
#[derive(Debug)]
struct AccountClaim {
    accounts: Arc<Mutex<HashSet<Uuid>>>,
    account_id: Uuid,
}

impl Drop for AccountClaim {
    fn drop(&mut self) {
        self.accounts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.account_id);
    }
}

/// An upload's place: the account's one claim and one of the process's
/// slots, both given back when dropped, on every path a dropped request
/// future included.
#[derive(Debug)]
struct UploadSlot {
    _claim: AccountClaim,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl CordAttachmentUploadCapacity {
    /// `account_id`'s upload slot, or the busy refusal: `429` while the
    /// account has an upload in flight, `503` with `Retry-After` while the
    /// process is at its bound.
    fn slot(&self, account_id: Uuid) -> Result<UploadSlot, Response> {
        let claim = self.claim(account_id).ok_or_else(|| {
            rest_error_response(
                StatusCode::TOO_MANY_REQUESTS,
                ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY,
            )
        })?;
        let permit = Arc::clone(&self.uploads).try_acquire_owned().map_err(|_| {
            let mut response = rest_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY,
            );
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from(UPLOAD_BUSY_RETRY_AFTER_SECONDS),
            );
            response
        })?;
        Ok(UploadSlot {
            _claim: claim,
            _permit: permit,
        })
    }

    /// Claim `account_id`'s one upload, `None` when it has one in flight.
    fn claim(&self, account_id: Uuid) -> Option<AccountClaim> {
        self.accounts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(account_id)
            .then(|| AccountClaim {
                accounts: Arc::clone(&self.accounts),
                account_id,
            })
    }
}

/// What both routes run on.
#[derive(Clone)]
pub struct CordAttachmentsRouteState {
    /// The server's front door, and the pool the reads run on.
    pub gate: AuthGate,
    /// The fact store the bytes go into and come out of.
    pub store: Arc<dyn FactStore>,
    pub limiters: CordAttachmentUploadLimiters,
    pub capacity: CordAttachmentUploadCapacity,
}

impl std::fmt::Debug for CordAttachmentsRouteState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CordAttachmentsRouteState")
            .field("gate", &self.gate)
            .finish_non_exhaustive()
    }
}

/// The routes, as the `fuz_http::compose_stack` group they're served in:
/// origin-checked, refusing a body a browser sends cross-origin without a
/// preflight, the cap the upload's own (module doc).
#[must_use]
pub fn cord_chat_attachments_group(state: CordAttachmentsRouteState) -> RouteGroup {
    RouteGroup::new(
        "attachments",
        Router::new()
            .route(CORD_CHAT_ATTACHMENTS_PATH, post(upload))
            .route(
                &format!("{CORD_CHAT_ATTACHMENTS_PATH}/{{cord_id}}/{{space_id}}/{{message_id}}/{{ordinal}}"),
                get(read),
            )
            .route(
                &format!(
                    "{CORD_CHAT_ATTACHMENTS_PATH}/{{cord_id}}/{{space_id}}/{CORD_HELD_ATTACHMENTS_SEGMENT}/{{hold_id}}/{{ordinal}}"
                ),
                get(read_held),
            )
            .with_state(state),
        BodyCap::HandlerOwned {
            reason: "the upload streams its body into the fact store, whose count answers \
                     the 413 at the per-file cap, after the gate",
        },
    )
    .refuse_simple_requests()
}

/// Parse a wire id, the strict grammar the verbs read.
fn parse_id(raw: Option<&str>) -> Option<Uuid> {
    raw.filter(|raw| fuz_http::is_valid_uuid(raw))
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

/// The `429` an account over its budget is answered, with `Retry-After`.
fn rate_limited_response(retry_after: u64) -> Response {
    let mut response = (
        StatusCode::TOO_MANY_REQUESTS,
        axum::Json(json!({ "error": "rate_limit_exceeded", "retry_after": retry_after })),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
    response
}

/// Resolve the request's credential, or answer its refusal.
async fn resolve(
    state: &CordAttachmentsRouteState,
    headers: &HeaderMap,
    client_ip: Option<&Extension<ClientIp>>,
) -> Result<ResolvedAuth, Response> {
    let origin = state.gate.check_origin(headers)?;
    match state
        .gate
        .resolve_credential(origin, ClientIp::as_str_or_unresolved(client_ip))
        .await
    {
        Ok(Some(auth)) => Ok(auth),
        Ok(None) => Err(fuz_http::authentication_required_response()),
        Err(fault) => Err(fault.into_response()),
    }
}

/// What the upload's query names.
struct UploadQuery {
    cord_id: Uuid,
    space_id: Uuid,
    content_type: String,
    acting: Option<Uuid>,
}

/// Read the upload's query (module doc §The upload's phases).
fn parse_upload_query(query: Option<&str>) -> Result<UploadQuery, Response> {
    let pairs = read_query_pairs(query).map_err(|_| fuz_http::invalid_query_params_response())?;
    assert_known_query_keys(&pairs, UPLOAD_QUERY_KEYS)?;
    let acting = parse_acting_query(query_first(&pairs, "acting"))?;
    let (Some(cord_id), Some(space_id), Some(name), Some(content_type)) = (
        parse_id(query_first(&pairs, "cord_id")),
        parse_id(query_first(&pairs, "space_id")),
        query_first(&pairs, "name"),
        query_first(&pairs, "content_type"),
    ) else {
        return Err(fuz_http::invalid_query_params_response());
    };
    let invalid =
        || rest_error_response(StatusCode::BAD_REQUEST, ERROR_CORD_CHAT_ATTACHMENT_INVALID);
    // the name is the create's to store; refused here so a client learns early
    validate_cord_attachment_name(name).map_err(|_| invalid())?;
    if !is_cord_attachment_content_type(content_type) {
        return Err(invalid());
    }
    Ok(UploadQuery {
        cord_id,
        space_id,
        content_type: content_type.to_owned(),
        acting,
    })
}

/// `POST /api/attachments` (module doc).
async fn upload(
    State(state): State<CordAttachmentsRouteState>,
    RawQuery(query): RawQuery,
    client_ip: Option<Extension<ClientIp>>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    upload_phases(&state, query.as_deref(), client_ip.as_ref(), &headers, body)
        .await
        .unwrap_or_else(|refused| refused)
}

async fn upload_phases(
    state: &CordAttachmentsRouteState,
    query: Option<&str>,
    client_ip: Option<&Extension<ClientIp>>,
    headers: &HeaderMap,
    body: Body,
) -> Result<Response, Response> {
    // the bytes are opaque; the type a file is served as is the query's
    if !matches!(read_content_type(headers), HeaderRead::One(essence) if essence == "application/octet-stream")
    {
        return Err(fuz_http::unsupported_content_type_response());
    }
    let query = parse_upload_query(query)?;
    let auth = resolve(state, headers, client_ip).await?;
    // the bytes become a message in the uploader's name, so no token
    if !CredentialGate::SESSION_ONLY.admits(Some(auth.credential_type())) {
        return Err(credential_type_required_response(
            CredentialGate::SESSION_ONLY,
        ));
    }
    let reservation = state
        .limiters
        .reserve(&auth.account.id.to_string())
        .map_err(rate_limited_response)?;
    // a refusal from here to the slot spends the attempt; a busy one doesn't
    let gated = upload_gate(state, &query, &auth, headers).await;
    let actor_id = match gated {
        Ok(actor_id) => actor_id,
        Err(refused) => {
            reservation.record();
            return Err(refused);
        }
    };
    let slot = match state.capacity.slot(auth.account.id) {
        Ok(slot) => slot,
        Err(busy) => {
            reservation.release();
            return Err(busy);
        }
    };
    reservation.record();
    let reader = StreamReader::new(
        body.into_data_stream()
            .map_err(|e| std::io::Error::other(BodyReadFailed(e))),
    );
    let put = state.store.put_stream(
        Box::pin(reader),
        CORD_ATTACHMENT_SIZE_MAX,
        PutOptions {
            content_type: Some(query.content_type),
            refs: None,
            holder: Some(actor_id),
        },
    );
    let stored = store_within(slot, UPLOAD_DEADLINE, put).await?;
    tracing::debug!(size = stored.size, "attachment stored");
    Ok(
        axum::Json(json!({ "hash": stored.hash.to_prefixed(), "size": stored.size }))
            .into_response(),
    )
}

/// The upload's gate, before its body: the acting actor, the chat gate, and
/// the declared length. Answers the actor the file is stored for.
async fn upload_gate(
    state: &CordAttachmentsRouteState,
    query: &UploadQuery,
    auth: &ResolvedAuth,
    headers: &HeaderMap,
) -> Result<Uuid, Response> {
    let actor_id = {
        let client =
            state.gate.pool.get().await.map_err(|e| {
                fuz_http::db_unavailable_response_with_source("attachment upload", &e)
            })?;
        let actor =
            require_acting_actor(&client, &auth.account.id, query.acting, "attachment upload")
                .await?;
        query_cord_space_for_member(
            &client,
            query.cord_id,
            query.space_id,
            actor.id,
            CordSpaceKind::Chat,
        )
        .await
        .map_err(|e| match e {
            CordSpaceGateError::CordNotFound => {
                rest_error_response(StatusCode::NOT_FOUND, ERROR_CORD_NOT_FOUND)
            }
            CordSpaceGateError::SpaceNotFound => {
                rest_error_response(StatusCode::NOT_FOUND, ERROR_CORD_SPACE_NOT_FOUND)
            }
            e @ CordSpaceGateError::Db(_) => {
                fuz_http::internal_error_response_with_source("attachment upload", &e)
            }
        })?;
        actor.id
    };
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    if declared.is_some_and(|declared| declared > CORD_ATTACHMENT_SIZE_MAX as u64) {
        return Err(fuz_http::payload_too_large_response());
    }
    Ok(actor_id)
}

/// A failure reading the request's body, as the store's reader saw it: the
/// client gone or the connection cut, never the server's fault.
#[derive(Debug, thiserror::Error)]
#[error("the upload's body broke off: {0}")]
struct BodyReadFailed(axum::Error);

/// Whether `error` is the request's body breaking off rather than the store
/// failing.
fn is_body_read_failure(error: &FactError) -> bool {
    matches!(error, FactError::Io(io) if io.get_ref().is_some_and(<dyn std::error::Error + Send + Sync>::is::<BodyReadFailed>))
}

/// Await `put` holding `slot`, at most `deadline`, answering the stored file
/// or the refusal; the slot is given back whatever the outcome.
async fn store_within<F>(
    slot: UploadSlot,
    deadline: std::time::Duration,
    put: F,
) -> Result<PutStreamOutcome, Response>
where
    F: Future<Output = Result<PutStreamOutcome, FactError>>,
{
    let outcome = tokio::time::timeout(deadline, put).await;
    drop(slot);
    let Ok(stored) = outcome else {
        tracing::debug!("attachment upload past its deadline");
        return Err(rest_error_response(
            StatusCode::REQUEST_TIMEOUT,
            ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT,
        ));
    };
    stored.map_err(|e| match e {
        FactError::PayloadTooLarge => fuz_http::payload_too_large_response(),
        FactError::StorageFull => {
            rest_error_response(StatusCode::INSUFFICIENT_STORAGE, "storage_full")
        }
        e if is_body_read_failure(&e) => {
            tracing::debug!(error = %e, "attachment upload broke off");
            rest_error_response(
                StatusCode::BAD_REQUEST,
                ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE,
            )
        }
        other if fuz_http::is_unavailable_in_chain(&other) => fuz_http::db_unavailable_response(),
        other => fuz_http::internal_error_response_with_source("attachment upload", &other),
    })
}

/// The read's one refusal (module doc §The read).
fn not_found() -> Response {
    rest_error_response(StatusCode::NOT_FOUND, ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND)
}

/// `GET /api/attachments/{cord_id}/{space_id}/{message_id}/{ordinal}`
/// (module doc).
async fn read(
    State(state): State<CordAttachmentsRouteState>,
    path: Result<RouteParams<(String, String, String, String)>, Response>,
    RawQuery(query): RawQuery,
    client_ip: Option<Extension<ClientIp>>,
    headers: HeaderMap,
) -> Response {
    read_phases(
        &state,
        path.ok(),
        query.as_deref(),
        client_ip.as_ref(),
        &headers,
    )
    .await
    .unwrap_or_else(|refused| refused)
}

async fn read_phases(
    state: &CordAttachmentsRouteState,
    path: Option<RouteParams<(String, String, String, String)>>,
    query: Option<&str>,
    client_ip: Option<&Extension<ClientIp>>,
    headers: &HeaderMap,
) -> Result<Response, Response> {
    let pairs = read_query_pairs(query).map_err(|_| fuz_http::invalid_query_params_response())?;
    assert_known_query_keys(&pairs, READ_QUERY_KEYS)?;
    let acting = parse_acting_query(query_first(&pairs, "acting"))?;
    let auth = resolve(state, headers, client_ip).await?;
    // a narrowed token is RPC-only
    if !auth.scope().admits_non_rpc_surface() {
        return Err(fuz_auth::token_scope_surface_denied_response(
            CORD_ATTACHMENTS_SURFACE,
        ));
    }
    let (cord_id, space_id, message_id, ordinal) = path
        .and_then(|RouteParams((cord_id, space_id, message_id, ordinal))| {
            Some((
                parse_id(Some(&cord_id))?,
                parse_id(Some(&space_id))?,
                parse_id(Some(&message_id))?,
                parse_ordinal(&ordinal)?,
            ))
        })
        .ok_or_else(not_found)?;
    let file = {
        let client =
            state.gate.pool.get().await.map_err(|e| {
                fuz_http::db_unavailable_response_with_source("attachment read", &e)
            })?;
        let actor =
            require_acting_actor(&client, &auth.account.id, acting, "attachment read").await?;
        match query_cord_chat_attachment_for_member(
            &client, cord_id, space_id, message_id, ordinal, actor.id,
        )
        .await
        {
            Ok(Some(file)) => file,
            Ok(None) | Err(CordChatError::CordNotFound | CordChatError::SpaceNotFound) => {
                return Err(not_found());
            }
            Err(other) => {
                return Err(fuz_http::internal_error_response_with_source(
                    "attachment read",
                    &other,
                ));
            }
        }
    };
    serve_file(state, &file, headers).await
}

/// `GET /api/attachments/{cord_id}/{space_id}/holds/{hold_id}/{ordinal}`
/// (module doc §The read).
async fn read_held(
    State(state): State<CordAttachmentsRouteState>,
    path: Result<RouteParams<(String, String, String, String)>, Response>,
    RawQuery(query): RawQuery,
    client_ip: Option<Extension<ClientIp>>,
    headers: HeaderMap,
) -> Response {
    read_held_phases(
        &state,
        path.ok(),
        query.as_deref(),
        client_ip.as_ref(),
        &headers,
    )
    .await
    .unwrap_or_else(|refused| refused)
}

async fn read_held_phases(
    state: &CordAttachmentsRouteState,
    path: Option<RouteParams<(String, String, String, String)>>,
    query: Option<&str>,
    client_ip: Option<&Extension<ClientIp>>,
    headers: &HeaderMap,
) -> Result<Response, Response> {
    let pairs = read_query_pairs(query).map_err(|_| fuz_http::invalid_query_params_response())?;
    assert_known_query_keys(&pairs, READ_QUERY_KEYS)?;
    let acting = parse_acting_query(query_first(&pairs, "acting"))?;
    let auth = resolve(state, headers, client_ip).await?;
    // what waits is read by session only, as the hold verbs are
    if !CredentialGate::SESSION_ONLY.admits(Some(auth.credential_type())) {
        return Err(credential_type_required_response(
            CredentialGate::SESSION_ONLY,
        ));
    }
    let (cord_id, space_id, hold_id, ordinal) = path
        .and_then(|RouteParams((cord_id, space_id, hold_id, ordinal))| {
            Some((
                parse_id(Some(&cord_id))?,
                parse_id(Some(&space_id))?,
                parse_id(Some(&hold_id))?,
                parse_ordinal(&ordinal)?,
            ))
        })
        .ok_or_else(not_found)?;
    let file = {
        let client = state.gate.pool.get().await.map_err(|e| {
            fuz_http::db_unavailable_response_with_source("held attachment read", &e)
        })?;
        let actor =
            require_acting_actor(&client, &auth.account.id, acting, "held attachment read").await?;
        let internal = |e: &(dyn std::error::Error + 'static)| {
            fuz_http::internal_error_response_with_source("held attachment read", e)
        };
        let role = match query_cord_space_for_member(
            &client,
            cord_id,
            space_id,
            actor.id,
            CordSpaceKind::Chat,
        )
        .await
        {
            Ok((_, role)) => role,
            Err(CordSpaceGateError::CordNotFound | CordSpaceGateError::SpaceNotFound) => {
                return Err(not_found());
            }
            Err(CordSpaceGateError::Db(e)) => return Err(internal(&e)),
        };
        // its author's and its deciders' alone, as the hold is
        let hold = query_cord_hold_get(&client, space_id, hold_id)
            .await
            .map_err(|e| internal(&e))?
            .filter(|hold| {
                hold.keeps_words() && (hold.author_id == actor.id || role.can_decide_posts())
            })
            .ok_or_else(not_found)?;
        query_cord_hold_attachment_file(&client, space_id, hold.id, ordinal)
            .await
            .map_err(|e| internal(&e))?
            .ok_or_else(not_found)?
    };
    serve_file(state, &file, headers).await
}

/// A file's place in its message: a decimal `0` or a number without a
/// leading zero, below the most files a message carries.
fn parse_ordinal(raw: &str) -> Option<i32> {
    if raw.is_empty()
        || raw.len() > 2
        || !raw.bytes().all(|b| b.is_ascii_digit())
        || (raw.len() > 1 && raw.starts_with('0'))
    {
        return None;
    }
    raw.parse::<i32>().ok().filter(|ordinal| {
        usize::try_from(*ordinal)
            .is_ok_and(|ordinal| ordinal < crate::cord_attachments::CORD_ATTACHMENT_MAX)
    })
}

/// Whether an `If-None-Match` names `etag`, or is `*`.
fn if_none_match_holds(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|tag| tag == "*" || tag == etag || tag.strip_prefix("W/") == Some(etag))
}

/// `Content-Disposition` for `name`: `inline` or `attachment`, its name in
/// the RFC 8187 `filename*` form, every byte off `attr-char` percent-encoded.
fn content_disposition(disposition: &str, name: &str) -> String {
    use std::fmt::Write as _;
    let mut encoded = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    format!("{disposition}; filename*=UTF-8''{encoded}")
}

/// The headers every answer for `file` carries, a `304` included.
fn file_headers(file: &CordAttachmentFile, etag: &str) -> Result<HeaderMap, Response> {
    let inline = cord_attachment_is_inline(&file.content_type);
    let (content_type, disposition) = if inline {
        (file.content_type.as_str(), "inline")
    } else {
        ("application/octet-stream", "attachment")
    };
    let value = |value: &str| {
        HeaderValue::from_str(value)
            .map_err(|e| fuz_http::internal_error_response_with_source("attachment headers", &e))
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, value(content_type)?);
    headers.insert(
        header::CONTENT_DISPOSITION,
        value(&content_disposition(disposition, &file.name))?,
    );
    for (name, security) in fuz_fact_serving::FACT_SECURITY_HEADERS {
        headers.insert(name, HeaderValue::from_static(security));
    }
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    headers.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(header::ETAG, value(etag)?);
    Ok(headers)
}

/// Answer `file`'s bytes, or a `304` for a request that has them.
async fn serve_file(
    state: &CordAttachmentsRouteState,
    file: &CordAttachmentFile,
    request_headers: &HeaderMap,
) -> Result<Response, Response> {
    let Ok(hash) = ContentHash::parse_fact_hash(&file.hash) else {
        tracing::error!("an attachment row names no fact hash");
        return Err(not_found());
    };
    let etag = format!("\"{}\"", hash.to_hex());
    let mut headers = file_headers(file, &etag)?;
    if if_none_match_holds(request_headers, &etag) {
        return Ok((StatusCode::NOT_MODIFIED, headers).into_response());
    }
    let content = state
        .store
        .open(&hash)
        .await
        .map_err(|e| fuz_http::internal_error_response_with_source("attachment open", &e))?;
    let (body, size) = match content {
        Some(FactContent::Embedded(bytes)) => {
            let size = bytes.len() as u64;
            (Body::from(bytes), size)
        }
        Some(FactContent::Disk { path, size }) => {
            let opened = tokio::fs::File::open(&path).await.map_err(|e| {
                fuz_http::internal_error_response_with_source("attachment file open", &e)
            })?;
            (
                Body::from_stream(ReaderStream::new(opened)),
                u64::try_from(size).unwrap_or_default(),
            )
        }
        None => {
            tracing::error!("an attachment's fact has no bytes");
            return Err(not_found());
        }
    };
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    Ok((StatusCode::OK, headers, body).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cord_attachments::CORD_ATTACHMENT_INLINE_CONTENT_TYPES;
    use std::time::Duration;

    /// The budget refuses past its burst, per account. A released attempt
    /// (a busy refusal) is given back; a recorded one and one dropped
    /// unsettled (a cancelled request) are charged. A mode that builds no
    /// limiters admits everything.
    #[test]
    fn the_upload_budget_charges_only_what_it_records() {
        let max = CORD_ATTACHMENT_UPLOAD_RATE_LIMIT.max_attempts;
        let limiters = CordAttachmentUploadLimiters::new(RateLimiterMode::Enforced);
        for _ in 0..=max {
            limiters
                .reserve("ada")
                .expect("a released attempt is given back")
                .release();
        }
        for _ in 0..max - 1 {
            limiters.reserve("ada").expect("under the budget").record();
        }
        drop(limiters.reserve("ada").expect("the last of the budget"));
        assert!(limiters.reserve("ada").is_err_and(|retry| retry > 0));
        limiters
            .reserve("bea")
            .expect("another account's own")
            .record();
        let disabled = CordAttachmentUploadLimiters::new(RateLimiterMode::DisabledForTesting);
        for _ in 0..=max {
            disabled.reserve("ada").expect("no limiter").record();
        }
    }

    fn stored() -> PutStreamOutcome {
        PutStreamOutcome {
            hash: ContentHash::blake3(b"x"),
            size: 1,
        }
    }

    /// An upload past its deadline (a short one here) is `408` with a flat reason, and gives back
    /// the account's claim and the process's slot.
    #[tokio::test]
    async fn an_upload_past_its_deadline_gives_back_its_slot() {
        let capacity = CordAttachmentUploadCapacity::default();
        let ada = Uuid::from_u128(1);
        let slot = capacity.slot(ada).expect("free");
        assert_eq!(
            capacity.uploads.available_permits(),
            UPLOADS_IN_FLIGHT_MAX - 1
        );
        let refused = store_within(slot, Duration::from_millis(10), std::future::pending())
            .await
            .expect_err("never finishes");
        assert_eq!(refused.status(), StatusCode::REQUEST_TIMEOUT);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .expect("a body");
        assert_eq!(body, r#"{"error":"cord_chat_attachment_upload_timeout"}"#);
        assert_eq!(capacity.uploads.available_permits(), UPLOADS_IN_FLIGHT_MAX);
        let again = capacity.slot(ada).expect("the claim was given back");
        // one finishing in time answers what it stored, and gives it back too
        let done = store_within(again, UPLOAD_DEADLINE, async { Ok(stored()) })
            .await
            .expect("stored");
        assert_eq!(done.size, 1);
        assert_eq!(capacity.uploads.available_permits(), UPLOADS_IN_FLIGHT_MAX);
        assert!(capacity.slot(ada).is_ok());
    }

    /// A request dropped mid-upload (the client gone) gives back its slot.
    #[tokio::test]
    async fn a_dropped_upload_gives_back_its_slot() {
        let capacity = CordAttachmentUploadCapacity::default();
        let ada = Uuid::from_u128(1);
        let upload = store_within(
            capacity.slot(ada).expect("free"),
            UPLOAD_DEADLINE,
            std::future::pending(),
        );
        let upload = Box::pin(upload);
        assert!(capacity.slot(ada).is_err());
        drop(upload);
        assert!(capacity.slot(ada).is_ok());
        assert_eq!(capacity.uploads.available_permits(), UPLOADS_IN_FLIGHT_MAX);
    }

    /// The deadline is the cap's file at the minimum rate.
    #[test]
    fn the_deadline_is_the_cap_at_the_minimum_rate() {
        assert_eq!(
            UPLOAD_DEADLINE.as_secs() * UPLOAD_MIN_BYTES_PER_SECOND,
            CORD_ATTACHMENT_SIZE_MAX as u64
        );
    }

    /// A body that broke off is the client's `400`; a disk fault stays the
    /// server's `500`.
    #[tokio::test]
    async fn a_body_that_broke_off_is_the_clients() {
        let capacity = CordAttachmentUploadCapacity::default();
        let broke = FactError::Io(std::io::Error::other(BodyReadFailed(axum::Error::new(
            std::io::Error::from(std::io::ErrorKind::ConnectionReset),
        ))));
        assert!(is_body_read_failure(&broke));
        let refused = store_within(
            capacity.slot(Uuid::from_u128(1)).expect("free"),
            UPLOAD_DEADLINE,
            async { Err(broke) },
        )
        .await
        .expect_err("refused");
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(refused.into_body(), usize::MAX)
            .await
            .expect("a body");
        assert_eq!(
            body,
            r#"{"error":"cord_chat_attachment_upload_incomplete"}"#
        );
        let disk = FactError::Io(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        assert!(!is_body_read_failure(&disk));
    }

    /// One upload per account at a time, given back when it ends.
    #[test]
    fn an_account_uploads_one_file_at_a_time() {
        let capacity = CordAttachmentUploadCapacity::default();
        let (ada, bea) = (Uuid::from_u128(1), Uuid::from_u128(2));
        let claim = capacity.claim(ada).expect("the first");
        assert!(capacity.claim(ada).is_none());
        assert!(capacity.claim(bea).is_some());
        drop(claim);
        assert!(capacity.claim(ada).is_some());
    }

    #[test]
    fn an_ordinal_is_a_plain_number_below_the_cap() {
        assert_eq!(parse_ordinal("0"), Some(0));
        assert_eq!(parse_ordinal("9"), Some(9));
        for refused in ["", "10", "00", "01", "-1", "+1", " 1", "1.0", "x", "999"] {
            assert_eq!(parse_ordinal(refused), None, "{refused:?}");
        }
    }

    #[test]
    fn a_disposition_encodes_the_name() {
        assert_eq!(
            content_disposition("attachment", "notes v2.pdf"),
            "attachment; filename*=UTF-8''notes%20v2.pdf"
        );
        assert_eq!(
            content_disposition("inline", "café \"x\";.png"),
            "inline; filename*=UTF-8''caf%C3%A9%20%22x%22%3B.png"
        );
    }

    #[test]
    fn if_none_match_reads_lists_weak_tags_and_the_wildcard() {
        let etag = "\"abc\"";
        for value in ["\"abc\"", "\"x\", \"abc\"", "W/\"abc\"", "*"] {
            let mut headers = HeaderMap::new();
            headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static(value));
            assert!(if_none_match_holds(&headers, etag), "{value}");
        }
        let mut headers = HeaderMap::new();
        assert!(!if_none_match_holds(&headers, etag));
        headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("\"abd\""));
        assert!(!if_none_match_holds(&headers, etag));
    }

    #[test]
    fn inline_types_keep_their_type_and_the_rest_download() {
        let file = |content_type: &str| CordAttachmentFile {
            hash: String::new(),
            name: "f".to_owned(),
            content_type: content_type.to_owned(),
            size: 0,
        };
        for inline in CORD_ATTACHMENT_INLINE_CONTENT_TYPES {
            let headers = file_headers(&file(inline), "\"e\"").expect("headers");
            assert_eq!(headers[header::CONTENT_TYPE], inline);
            assert_eq!(
                headers[header::CONTENT_DISPOSITION],
                "inline; filename*=UTF-8''f"
            );
        }
        for download in ["image/svg+xml", "text/html", "application/pdf"] {
            let headers = file_headers(&file(download), "\"e\"").expect("headers");
            assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
            assert_eq!(
                headers[header::CONTENT_DISPOSITION],
                "attachment; filename*=UTF-8''f"
            );
            assert_eq!(headers["x-content-type-options"], "nosniff");
            assert_eq!(
                headers["content-security-policy"],
                fuz_fact_serving::FACT_CONTENT_SECURITY_POLICY
            );
            assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");
        }
    }
}
