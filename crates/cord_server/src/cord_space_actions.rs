//! Cord's space actions.
//!
//! - `cord_space_find`: any member. The cord's live spaces the caller may
//!   see, oldest first: every open space, and each restricted one they're
//!   listed on, or every one for the cord's owners and stewards
//!   ([`crate::cord_space_queries`] §Who sees a space). Each carries its
//!   approval switch (`approval`) and whether the caller's posts there wait
//!   now (`posts_wait`, [`crate::cord_approval`]); the other verbs answer a
//!   space to its owner or steward, whose posts never wait.
//! - `cord_space_create`: the cord's owner or stewards, over a cookie
//!   session only, since it decides who sees the space. Creates a space of a
//!   kind, open to the cord or restricted (`restricted`, with a starting
//!   list, `actor_ids`, live members of the cord), under the cord's row lock
//!   and its cap on live spaces
//!   ([`crate::cord_space_queries::CORD_SPACE_COUNT_MAX`]), with the rows its
//!   kind keeps for it ([`crate::cord_kinds`]: a chat space's message
//!   counter), then audits `cord_space_create`.
//! - `cord_space_update`: the cord's owner or stewards, over a cookie
//!   session only, since its flag decides who sees the space. Renames a space,
//!   restricts or opens it (`restricted`), or both, then audits
//!   `cord_space_update`. Opening a space keeps its list.
//! - `cord_space_delete`: the cord's owner or stewards, over a cookie session
//!   only, since it takes the space from everyone in it. Deletes a space with
//!   the rows its kind keeps for it (a chat space's counter, though not its
//!   messages) and whatever waits for approval there, then audits
//!   `cord_space_delete`; once that commits, the
//!   space's kind is told
//!   ([`crate::cord_kinds`]), so a line closes for everyone on it
//!   ([`crate::cord_lines`]).
//! - `cord_space_member_add` and `cord_space_member_remove`: the cord's owner
//!   or stewards, over a cookie session only, since a list confers who sees
//!   a space. Put live members of the cord on a space's list, or take them
//!   off (`actor_ids`, at most
//!   [`crate::cord_space_queries::CORD_SPACE_MEMBER_IDS_MAX`]), answering the
//!   list as it stands (`{restricted, actor_ids}`); one already on it, or not
//!   on it, changes nothing. Someone the add lets see a chat or forum
//!   space starts read through it. Audited as the verb, with the actors
//!   it changed, when it changed any.
//! - `cord_space_member_find`: anyone who may see the space. Its list
//!   (`{restricted, actor_ids}`, the listed live members); on an open space
//!   the list is the managers' draft, answered empty to anyone else.
//!
//! Every verb names the cord, and a space by its cord and its id. Anyone
//! outside the cord gets `cord_not_found`, as for a cord that doesn't exist,
//! before any space is looked up; a member naming a space that isn't a live
//! space of that cord, or one they may not see, gets `cord_space_not_found`,
//! and an actor named for a list who isn't a live member of the cord is
//! `cord_member_not_found`, after both. The request's role-grant snapshot
//! answers `cord_not_found` early; the managing verbs then read the caller's
//! role afresh in their transaction ([`crate::cord_space_queries`]).
//! Instance admins get no implicit access.
//!
//! **Audit.** The create's event carries the space's `restricted` and its
//! starting list, the update's the name and `restricted` as it leaves them,
//! and the list verbs' the actors they changed: ids, never names.
//!
//! **Budgets.** The writes charge the per-account mutation budget, and the
//! member list, which a client repeats as it shows spaces, the per-account
//! one.
//!
//! The verbs follow the binary's mounts ([`CordKindMounts`]): create refuses
//! an unmounted kind at params validation as it refuses one that doesn't
//! exist, and a space of an unmounted kind is left out of the list and is
//! `cord_space_not_found` to the verbs that name it.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, action_handler};
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
use fuz_http::{
    InputShape, JsonrpcError, conflict, forbidden, internal_error_with_source,
    invalid_input_params, not_found, parse_strict_params, parse_uuid_param, reject_unknown_keys,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::{audit_cord_event, cord_not_found, parse_name_param};
use crate::cord_approval::{CordApprovalSwitches, cord_post_exempt, cord_post_waits};
use crate::cord_authz::{CordRole, cord_role_in};
use crate::cord_hold_queries::query_cord_holds_drop_space;
use crate::cord_kinds::CordKinds;
use crate::cord_member_actions::{ERROR_CORD_MEMBER_NOT_FOUND, require_member};
use crate::cord_queries::query_cord_get;
use crate::cord_sets::{CordPushAudience, CordSets};
use crate::cord_space_queries::{
    CORD_SPACE_MEMBER_IDS_MAX, CordKindMounts, CordSpaceAudience, CordSpaceAudienceChange,
    CordSpaceError, CordSpaceKind, CordSpaceList, CordSpaceRow, query_cord_space_create,
    query_cord_space_data_set, query_cord_space_delete, query_cord_space_list_for_member,
    query_cord_space_listed, query_cord_space_lock_for_visibility, query_cord_space_members_add,
    query_cord_space_members_remove, query_cord_space_rename, query_cord_spaces,
    validate_cord_space_name,
};

/// Error reason: no live space under the cord has that id.
pub const ERROR_CORD_SPACE_NOT_FOUND: &str = "cord_space_not_found";
/// Error reason: only the cord's owner or stewards manage its spaces.
pub const ERROR_CORD_SPACE_FORBIDDEN: &str = "cord_space_forbidden";
/// Error reason: the space name is missing, not a string, empty, too long, or
/// has a forbidden or misplaced character — every refusal of `name` on
/// `cord_space_create` and `cord_space_update`.
pub const ERROR_CORD_SPACE_NAME_INVALID: &str = "cord_space_name_invalid";
/// Error reason: the cord already holds as many live spaces as it may.
pub const ERROR_CORD_SPACE_LIMIT_REACHED: &str = "cord_space_limit_reached";

/// The notification a change to a cord's spaces, or to who sees them,
/// publishes to the cord's presence set.
///
/// Its params are `{cord_id}`, nameless, so a client
/// refetches its spaces and unread counts (`crate::cord_sets` §Restricted
/// spaces). A space's create, update, and delete publish it, and so do a
/// list change that changed anyone, any role that changed, whatever it opened
/// or closed ([`crate::cord_member_actions`]), and a flip of a cord's or a
/// space's approval switch ([`crate::cord_approval_actions`]): a space's
/// `posts_wait` follows both, and a move between owner and steward changes
/// what its holder may change on them. The TS twin is
/// `cord_spaces_changed_action_spec` in `cord_action_specs.ts`.
pub const CORD_SPACES_CHANGED_METHOD: &str = "cord_spaces_changed";

/// Once the request's transaction commits, tell everyone subscribed to the
/// cord `cord_id` that its spaces changed ([`CORD_SPACES_CHANGED_METHOD`]).
pub(crate) fn queue_cord_spaces_changed(
    effects: &fuz_actions::PostCommitEffects,
    sets: &CordSets,
    cord_id: Uuid,
) {
    sets.queue_publish(
        effects,
        cord_id,
        CordPushAudience::Everyone,
        CORD_SPACES_CHANGED_METHOD,
        json!({ "cord_id": cord_id }),
    );
}

// -- Wire inputs --------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSpaceFindInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_space_create`. Decoded by hand
/// ([`parse_cord_space_create_params`]), so every refusal of `name` can carry
/// its reason.
#[derive(Debug)]
struct CordSpaceCreateInput {
    cord_id: Uuid,
    kind: CordSpaceKind,
    /// Validated and trimmed
    /// ([`validate_cord_space_name`]).
    name: String,
    /// `restricted`, and `actor_ids` with it, deduplicated.
    audience: CordSpaceAudience,
}

/// The input of `cord_space_update`. Decoded by hand
/// ([`parse_cord_space_update_params`]), so every refusal of `name` can carry
/// its reason. At least one of `name` and `restricted`.
#[derive(Debug)]
struct CordSpaceUpdateInput {
    cord_id: Uuid,
    space_id: Uuid,
    /// Validated and trimmed
    /// ([`validate_cord_space_name`]).
    name: Option<String>,
    restricted: Option<bool>,
}

/// The input of `cord_space_member_add` and `cord_space_member_remove`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSpaceMembersInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid_vec")]
    actor_ids: Vec<Uuid>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// The input of `cord_space_member_find`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSpaceMemberFindInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// A list of wire UUIDs, for the one field `parse_cord_space_create_params`
/// decodes through serde.
#[derive(Debug, Deserialize)]
struct WireUuids(#[serde(deserialize_with = "fuz_http::deserialize_wire_uuid_vec")] Vec<Uuid>);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSpaceDeleteInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

// -- Wire outputs -------------------------------------------------------------

/// What a reader's view of a cord's spaces says of approval: the cord's
/// switch, read once, and whether the reader is exempt, so each space's
/// `posts_wait` is theirs ([`crate::cord_approval`]).
#[derive(Debug, Clone, Copy)]
struct CordSpaceReader {
    cord: bool,
    exempt: bool,
}

impl CordSpaceReader {
    /// Whether a post by the reader in `space` would wait now.
    const fn posts_wait(self, kinds: &CordKinds, space: &CordSpaceRow) -> bool {
        kinds.holds(space.kind)
            && cord_post_waits(
                CordApprovalSwitches {
                    cord: self.cord,
                    space: space.approval,
                },
                self.exempt,
            )
    }
}

/// Read the switches over the cord `cord_id` for a reader holding `role`. A
/// plain read; a cord gone reads as on.
async fn query_cord_space_reader<C: GenericClient + ?Sized>(
    client: &C,
    method: &str,
    cord_id: Uuid,
    role: CordRole,
) -> Result<CordSpaceReader, JsonrpcError> {
    let cord = query_cord_get(client, cord_id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?
        .is_none_or(|cord| cord.approval_required);
    Ok(CordSpaceReader {
        cord,
        exempt: cord_post_exempt(role),
    })
}

/// A space as the cord's members see it: `CordSpaceJson` in
/// `cord_action_specs.ts`. `approval` is its own switch; `posts_wait` whether
/// a post by this reader there waits now, both switches and the reader's
/// exemption weighed.
fn to_cord_space_json(space: &CordSpaceRow, posts_wait: bool) -> Value {
    json!({
        "id": space.id,
        "cord_id": space.cord_id,
        "kind": space.kind,
        "name": space.name,
        "restricted": space.restricted,
        "approval": space.approval.as_str(),
        "posts_wait": posts_wait,
        "created_at": space.created_at,
    })
}

/// `space`'s JSON for the managing caller of a space verb, who is exempt:
/// their posts never wait.
pub(crate) fn to_cord_space_json_for_manager(space: &CordSpaceRow) -> Value {
    to_cord_space_json(space, false)
}

/// A space's list as its viewers see it: `CordSpaceMemberFindOutput` in
/// `cord_action_specs.ts`.
fn to_cord_space_list_json(list: &CordSpaceList) -> Value {
    json!({ "restricted": list.restricted, "actor_ids": list.actor_ids })
}

// -- Helpers ------------------------------------------------------------------

fn space_error(method: &str, e: CordSpaceError) -> JsonrpcError {
    match e {
        CordSpaceError::CordNotFound => cord_not_found(),
        CordSpaceError::Forbidden => forbidden(
            "only the cord's owner or stewards manage its spaces",
            Some(ERROR_CORD_SPACE_FORBIDDEN),
        ),
        CordSpaceError::SpaceNotFound => not_found("cord space", Some(ERROR_CORD_SPACE_NOT_FOUND)),
        CordSpaceError::LimitReached => conflict(
            "the cord holds as many spaces as it may; delete one first",
            Some(ERROR_CORD_SPACE_LIMIT_REACHED),
        ),
        CordSpaceError::MemberNotFound => {
            not_found("cord member", Some(ERROR_CORD_MEMBER_NOT_FOUND))
        }
        CordSpaceError::Db(e) => internal_error_with_source(method, &e),
    }
}

// -- Params validation --------------------------------------------------------
//
// `cord_space_create` and `cord_space_update` decode by hand, checking what
// the declared TS spec's schema refuses before the handler runs, in its issue
// order: an unknown key, then each field as the twin lists it. Every field
// but `name` is refused with no reason, as the twin declares none for them.
// `acting` is declared on both, but the dispatcher's authorization phase
// reads and checks it, not these parsers.

/// The keys of `CordSpaceCreateInput`'s TS twin.
const CORD_SPACE_CREATE_KEYS: &[&str] = &[
    "cord_id",
    "kind",
    "name",
    "restricted",
    "actor_ids",
    "acting",
];

/// The keys of `CordSpaceUpdateInput`'s TS twin.
const CORD_SPACE_UPDATE_KEYS: &[&str] = &["cord_id", "space_id", "name", "restricted", "acting"];

/// Decode `cord_space_create`'s params; a kind not in `mounts` is refused
/// as one that doesn't exist. `actor_ids` only with `restricted: true`, as
/// the twin's check holds, once every field has passed.
fn parse_cord_space_create_params(
    params: &Value,
    mounts: CordKindMounts,
) -> Result<CordSpaceCreateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_SPACE_CREATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let kind = params
        .get("kind")
        // serde alone also reads a kind from `{"chat": null}`
        .filter(|kind| kind.is_string())
        .cloned()
        .and_then(|kind| serde_json::from_value::<CordSpaceKind>(kind).ok())
        .filter(|kind| mounts.is_mounted(*kind))
        .ok_or_else(|| invalid_input_params("'kind' is not a space kind", None))?;
    let name = parse_cord_space_name_param(params)?;
    let restricted = parse_restricted_param(params)?;
    let actor_ids = match params.get("actor_ids") {
        None => None,
        Some(actor_ids) => Some(parse_space_actor_ids(actor_ids, 0)?),
    };
    let audience = match (restricted, actor_ids) {
        (Some(true), actor_ids) => CordSpaceAudience::Restricted(actor_ids.unwrap_or_default()),
        (_, None) => CordSpaceAudience::Everyone,
        (_, Some(_)) => {
            return Err(invalid_input_params(
                "'actor_ids' lists a restricted space's members, so it needs 'restricted'",
                None,
            ));
        }
    };
    Ok(CordSpaceCreateInput {
        cord_id,
        kind,
        name,
        audience,
    })
}

fn parse_cord_space_update_params(params: &Value) -> Result<CordSpaceUpdateInput, JsonrpcError> {
    reject_unknown_keys(params, CORD_SPACE_UPDATE_KEYS)?;
    let cord_id = parse_uuid_param(params, "cord_id")?;
    let space_id = parse_uuid_param(params, "space_id")?;
    let name = match params.get("name") {
        None => None,
        Some(_) => Some(parse_cord_space_name_param(params)?),
    };
    let restricted = parse_restricted_param(params)?;
    if name.is_none() && restricted.is_none() {
        return Err(invalid_input_params(
            "an update names a 'name', 'restricted', or both",
            None,
        ));
    }
    Ok(CordSpaceUpdateInput {
        cord_id,
        space_id,
        name,
        restricted,
    })
}

/// Read the optional `restricted`: a boolean when present (the twin's
/// `optional(boolean)` refuses `null`).
fn parse_restricted_param(params: &Value) -> Result<Option<bool>, JsonrpcError> {
    match params.get("restricted") {
        None => Ok(None),
        Some(Value::Bool(restricted)) => Ok(Some(*restricted)),
        Some(_) => Err(invalid_input_params("'restricted' must be a boolean", None)),
    }
}

/// Read a list of actor ids for a space's list: wire UUIDs, at least
/// `length_min` and at most [`CORD_SPACE_MEMBER_IDS_MAX`] of them, each kept
/// once, in the order first named.
fn parse_space_actor_ids(value: &Value, length_min: usize) -> Result<Vec<Uuid>, JsonrpcError> {
    let WireUuids(named) = serde_json::from_value(value.clone())
        .map_err(|_| invalid_input_params("'actor_ids' must be a list of uuids", None))?;
    dedupe_space_actor_ids(named, length_min)
}

/// Bound and deduplicate a list of actor ids ([`parse_space_actor_ids`]).
fn dedupe_space_actor_ids(named: Vec<Uuid>, length_min: usize) -> Result<Vec<Uuid>, JsonrpcError> {
    if !(length_min..=CORD_SPACE_MEMBER_IDS_MAX).contains(&named.len()) {
        return Err(invalid_input_params(
            &format!("'actor_ids' names {length_min} to {CORD_SPACE_MEMBER_IDS_MAX} actors"),
            None,
        ));
    }
    let mut actor_ids: Vec<Uuid> = Vec::with_capacity(named.len());
    for actor_id in named {
        if !actor_ids.contains(&actor_id) {
            actor_ids.push(actor_id);
        }
    }
    Ok(actor_ids)
}

/// Decode `cord_space_member_add`'s and `cord_space_member_remove`'s params:
/// one to [`CORD_SPACE_MEMBER_IDS_MAX`] actors, each kept once.
fn parse_cord_space_members_params(params: Value) -> Result<CordSpaceMembersInput, JsonrpcError> {
    let mut input: CordSpaceMembersInput = parse_strict_params(params)?;
    input.actor_ids = dedupe_space_actor_ids(std::mem::take(&mut input.actor_ids), 1)?;
    Ok(input)
}

/// Read `name` as the twin's `CordSpaceName`, returning it trimmed. Every
/// refusal carries [`ERROR_CORD_SPACE_NAME_INVALID`].
fn parse_cord_space_name_param(params: &Value) -> Result<String, JsonrpcError> {
    parse_name_param(
        params,
        validate_cord_space_name,
        ERROR_CORD_SPACE_NAME_INVALID,
    )
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_space_find<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordSpaceFindInput,
    kinds: &CordKinds,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_space_find";
    let role = cord_role_in(&auth.role_grants, input.cord_id).ok_or_else(cord_not_found)?;
    let spaces = query_cord_spaces(client, input.cord_id, auth.actor.id, kinds.mounts())
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    let reader = query_cord_space_reader(client, METHOD, input.cord_id, role).await?;
    let spaces: Vec<Value> = spaces
        .iter()
        .map(|space| to_cord_space_json(space, reader.posts_wait(kinds, space)))
        .collect();
    Ok(json!({ "spaces": spaces }))
}

async fn handle_cord_space_create<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSpaceCreateInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let space = query_cord_space_create(
        client,
        input.cord_id,
        auth.actor.id,
        input.kind,
        &input.name,
        &input.audience,
    )
    .await
    .map_err(|e| space_error("cord_space_create", e))?;
    kinds
        .create_space_rows(client, &space)
        .await
        .map_err(|e| internal_error_with_source("cord_space_create", &e))?;
    let listed: &[Uuid] = match &input.audience {
        CordSpaceAudience::Everyone => &[],
        CordSpaceAudience::Restricted(actor_ids) => actor_ids,
    };
    // the cell has no `created_by`, so the audit row is the creator's record
    audit_cord_event(
        client,
        ctx,
        Some(auth),
        "cord_space_create",
        json!({
            "cord_id": space.cord_id,
            "space_id": space.id,
            "kind": space.kind,
            "name": space.name,
            "restricted": space.restricted,
            "actor_ids": listed,
        }),
    )
    .await?;
    queue_cord_spaces_changed(ctx.post_commit_effects, sets, space.cord_id);
    Ok(json!({ "space": to_cord_space_json_for_manager(&space) }))
}

async fn handle_cord_space_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSpaceUpdateInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_space_update";
    require_member(auth, input.cord_id)?;
    let mounts = kinds.mounts();
    let change = if input.restricted.is_some() {
        // who sees the space changes: the cord's lock first, then the space's
        // row, then its audience
        let space = query_cord_space_lock_for_visibility(
            client,
            input.cord_id,
            input.space_id,
            auth.actor.id,
            &[],
            mounts,
        )
        .await
        .map_err(|e| space_error(METHOD, e))?;
        kinds
            .lock_space_audience(client, &space)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
        let change = query_cord_space_data_set(
            client,
            &space,
            input.name.as_deref(),
            input.restricted,
            mounts,
        )
        .await
        .map_err(|e| space_error(METHOD, e))?;
        kinds
            .space_viewers_gained_rows(client, &change.space, &change.gained)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
        change
    } else {
        let name = input.name.as_deref().unwrap_or_default();
        let space = query_cord_space_rename(
            client,
            input.cord_id,
            input.space_id,
            auth.actor.id,
            name,
            mounts,
        )
        .await
        .map_err(|e| space_error(METHOD, e))?;
        CordSpaceAudienceChange {
            space,
            changed: Vec::new(),
            gained: Vec::new(),
            lost: Vec::new(),
        }
    };
    let space = &change.space;
    audit_cord_event(
        client,
        ctx,
        Some(auth),
        METHOD,
        json!({
            "cord_id": space.cord_id,
            "space_id": space.id,
            "name": space.name,
            "restricted": space.restricted,
        }),
    )
    .await?;
    kinds.queue_space_viewers_lost(ctx.post_commit_effects, space, &change.lost);
    queue_cord_spaces_changed(ctx.post_commit_effects, sets, space.cord_id);
    Ok(json!({ "space": to_cord_space_json_for_manager(space) }))
}

async fn handle_cord_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSpaceDeleteInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let space = query_cord_space_delete(
        client,
        input.cord_id,
        input.space_id,
        auth.actor.id,
        kinds.mounts(),
    )
    .await
    .map_err(|e| space_error("cord_space_delete", e))?;
    kinds
        .delete_space_rows(client, &space)
        .await
        .map_err(|e| internal_error_with_source("cord_space_delete", &e))?;
    // what waits there goes with it, after the counter (lib.rs §Lock order)
    query_cord_holds_drop_space(client, space.id)
        .await
        .map_err(|e| internal_error_with_source("cord_space_delete", &e))?;
    audit_cord_event(
        client,
        ctx,
        Some(auth),
        "cord_space_delete",
        json!({ "cord_id": space.cord_id, "space_id": space.id, "name": space.name }),
    )
    .await?;
    kinds.queue_space_deleted(ctx.post_commit_effects, &space);
    queue_cord_spaces_changed(ctx.post_commit_effects, sets, space.cord_id);
    Ok(json!({ "ok": true }))
}

/// `cord_space_member_add` (`add`) or `cord_space_member_remove`.
async fn handle_cord_space_members_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSpaceMembersInput,
    add: bool,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    let method = if add {
        "cord_space_member_add"
    } else {
        "cord_space_member_remove"
    };
    require_member(auth, input.cord_id)?;
    let space = query_cord_space_lock_for_visibility(
        client,
        input.cord_id,
        input.space_id,
        auth.actor.id,
        &input.actor_ids,
        kinds.mounts(),
    )
    .await
    .map_err(|e| space_error(method, e))?;
    kinds
        .lock_space_audience(client, &space)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    let change = if add {
        query_cord_space_members_add(client, &space, &input.actor_ids).await
    } else {
        query_cord_space_members_remove(client, &space, &input.actor_ids).await
    }
    .map_err(|e| internal_error_with_source(method, &e))?;
    kinds
        .space_viewers_gained_rows(client, &space, &change.gained)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    if !change.changed.is_empty() {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            method,
            json!({
                "cord_id": space.cord_id,
                "space_id": space.id,
                "actor_ids": change.changed,
            }),
        )
        .await?;
        kinds.queue_space_viewers_lost(ctx.post_commit_effects, &space, &change.lost);
        queue_cord_spaces_changed(ctx.post_commit_effects, sets, space.cord_id);
    }
    let actor_ids = query_cord_space_listed(client, space.cord_id, space.id)
        .await
        .map_err(|e| internal_error_with_source(method, &e))?;
    Ok(to_cord_space_list_json(&CordSpaceList {
        restricted: space.restricted,
        actor_ids,
    }))
}

async fn handle_cord_space_member_find<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordSpaceMemberFindInput,
    mounts: CordKindMounts,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let list = query_cord_space_list_for_member(
        client,
        input.cord_id,
        input.space_id,
        auth.actor.id,
        mounts,
    )
    .await
    .map_err(|e| space_error("cord_space_member_find", e))?;
    Ok(to_cord_space_list_json(&list))
}

// -- Specs --------------------------------------------------------------------

/// An action handler that takes the kinds and the cord sets beside its
/// params and context, for the space verbs: they tell the kinds what they
/// changed and the cord's presence set that its spaces did. Each call gets its
/// own clones, which are cheap.
fn space_handler<F>(kinds: &CordKinds, sets: &CordSets, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, CordKinds, CordSets) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let (kinds, sets) = (kinds.clone(), sets.clone());
    action_handler(move |params, ctx| handle(params, ctx, kinds.clone(), sets.clone()))
}

/// The space action specs over the mounted `kinds`; create has the new
/// space's kind add its rows, delete tells the space's kind after it
/// commits, and a change to who sees a space has the space's kind set what
/// it keeps of someone who gains it.
pub(crate) fn cord_space_action_specs(kinds: &CordKinds, sets: &CordSets) -> Vec<ActionSpec> {
    let mounts = kinds.mounts();
    vec![
        ActionSpec::read_only(
            "cord_space_find",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            space_handler(kinds, sets, |params, ctx, kinds, _| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordSpaceFindInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_space_find(auth, &input, &kinds))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Member)]),
        ActionSpec::with_side_effects(
            "cord_space_create",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            space_handler(kinds, sets, move |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_space_create_params(&params, mounts)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_create(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("actor_ids[]", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_space_update",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            space_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_space_update_params(&params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_update(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_space_delete",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            space_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordSpaceDeleteInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_delete(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_space_member_add",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            space_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_space_members_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_members_set(auth, &input, true, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(SPACE_MEMBERS_ACCESS)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_space_member_remove",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            space_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input = parse_cord_space_members_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_members_set(auth, &input, false, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(SPACE_MEMBERS_ACCESS)
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_space_member_find",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(move |params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordSpaceMemberFindInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(
                        ctx,
                        handle_cord_space_member_find(auth, &input, mounts)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Member),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
    ]
}

/// The id fields of `cord_space_member_add` and `cord_space_member_remove`:
/// a manager's cord, a space of it, and members of it.
const SPACE_MEMBERS_ACCESS: &[(&str, IdAccess)] = &[
    ("cord_id", IdAccess::Manage),
    ("space_id", IdAccess::Bound { to: "cord_id" }),
    ("actor_ids[]", IdAccess::Bound { to: "cord_id" }),
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cord_approval::CordSpaceApproval;
    use crate::cord_space_queries::CORD_SPACE_NAME_LENGTH_MAX;
    use fuz_http::{INVALID_PARAMS_MESSAGE, JsonrpcErrorCode};

    const CORD_ID: &str = "11111111-1111-4111-8111-111111111111";
    const SPACE_ID: &str = "33333333-3333-4333-8333-333333333333";

    #[test]
    fn specs_declare_their_auth_and_effects() {
        let kinds = CordKinds::new(
            CordKindMounts::ALL,
            std::sync::Arc::new(fuz_realtime::ConnectionRegistry::new()),
            fuz_actions::room::IceEnv::default(),
            &CordSets::detached(),
        );
        let specs = cord_space_action_specs(&kinds, &CordSets::detached());
        for spec in &specs {
            assert_eq!(spec.auth.roles, None, "{}", spec.method);
            assert!(spec.auth.needs_actor(), "{}", spec.method);
            let reads = matches!(spec.method, "cord_space_find" | "cord_space_member_find");
            assert_eq!(spec.side_effects, !reads, "{}", spec.method);
            // every write takes a session: they decide who sees a space, or
            // delete it
            let gate = if reads {
                CredentialGate::Any
            } else {
                CredentialGate::SESSION_ONLY
            };
            assert_eq!(spec.auth, AuthSpec::authenticated(gate), "{}", spec.method);
            let budget = match spec.method {
                "cord_space_find" => None,
                "cord_space_member_find" => Some(RateLimitClass::Account),
                _ => Some(RateLimitClass::Mutation),
            };
            assert_eq!(spec.rate_limit, budget, "{}", spec.method);
        }
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(
            methods,
            [
                "cord_space_find",
                "cord_space_create",
                "cord_space_update",
                "cord_space_delete",
                "cord_space_member_add",
                "cord_space_member_remove",
                "cord_space_member_find"
            ]
        );
    }

    const ACTOR_A: &str = "44444444-4444-4444-8444-444444444444";
    const ACTOR_B: &str = "55555555-5555-4555-8555-555555555555";

    /// The kind is a string, as the twin's is: serde alone also reads
    /// `{"chat": null}` as `chat`.
    #[test]
    fn a_create_takes_its_kind_as_a_string_alone() {
        let parse = |kind: Value| {
            let params = json!({ "cord_id": CORD_ID, "kind": kind, "name": "x" });
            parse_cord_space_create_params(&params, CordKindMounts::ALL)
        };
        for (kind, read) in [
            ("line", CordSpaceKind::Line),
            ("chat", CordSpaceKind::Chat),
            ("forum", CordSpaceKind::Forum),
        ] {
            assert_eq!(parse(json!(kind)).unwrap().kind, read);
            assert_refused(parse(json!({ kind: null })), None, kind);
        }
        for kind in [json!(["chat"]), json!("Chat"), json!(0), Value::Null] {
            assert_refused(parse(kind.clone()), None, &kind.to_string());
        }
    }

    #[test]
    fn a_create_names_who_sees_the_space() {
        let parse = |extra: Value| {
            let mut params = json!({ "cord_id": CORD_ID, "kind": "chat", "name": "x" });
            if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
                params.extend(extra.clone());
            }
            parse_cord_space_create_params(&params, CordKindMounts::ALL)
        };
        let id = |s: &str| Uuid::parse_str(s).unwrap();
        assert_eq!(
            parse(json!({})).unwrap().audience,
            CordSpaceAudience::Everyone
        );
        assert_eq!(
            parse(json!({ "restricted": false })).unwrap().audience,
            CordSpaceAudience::Everyone
        );
        assert_eq!(
            parse(json!({ "restricted": true })).unwrap().audience,
            CordSpaceAudience::Restricted(Vec::new())
        );
        assert_eq!(
            parse(json!({ "restricted": true, "actor_ids": [ACTOR_A, ACTOR_B, ACTOR_A] }))
                .unwrap()
                .audience,
            CordSpaceAudience::Restricted(vec![id(ACTOR_A), id(ACTOR_B)])
        );
        // a list only with `restricted: true`, and each field the twin's type
        for extra in [
            json!({ "actor_ids": [ACTOR_A] }),
            json!({ "actor_ids": [] }),
            json!({ "restricted": false, "actor_ids": [ACTOR_A] }),
            json!({ "restricted": null }),
            json!({ "restricted": "yes" }),
            json!({ "restricted": true, "actor_ids": null }),
            json!({ "restricted": true, "actor_ids": ["not-a-uuid"] }),
            json!({ "restricted": true, "actor_ids": ACTOR_A }),
        ] {
            assert_refused(parse(extra.clone()), None, &extra.to_string());
        }
        let longest: Vec<String> = (0..CORD_SPACE_MEMBER_IDS_MAX)
            .map(|_| Uuid::new_v4().to_string())
            .collect();
        assert!(parse(json!({ "restricted": true, "actor_ids": longest })).is_ok());
        let too_many: Vec<String> = (0..=CORD_SPACE_MEMBER_IDS_MAX)
            .map(|_| Uuid::new_v4().to_string())
            .collect();
        assert_refused(
            parse(json!({ "restricted": true, "actor_ids": too_many })),
            None,
            "too many",
        );
        // the name's own refusal comes first, with its reason
        assert_refused(
            parse_cord_space_create_params(
                &json!({ "cord_id": CORD_ID, "kind": "chat", "name": "", "actor_ids": [ACTOR_A] }),
                CordKindMounts::ALL,
            ),
            Some(ERROR_CORD_SPACE_NAME_INVALID),
            "a bad name first",
        );
    }

    #[test]
    fn an_update_takes_a_name_a_flag_or_both() {
        let base = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID });
        let parse = |extra: Value| {
            let mut params = base.clone();
            if let (Some(params), Some(extra)) = (params.as_object_mut(), extra.as_object()) {
                params.extend(extra.clone());
            }
            parse_cord_space_update_params(&params)
        };
        let flag = parse(json!({ "restricted": true })).unwrap();
        assert_eq!((flag.name, flag.restricted), (None, Some(true)));
        let both = parse(json!({ "name": " the nook ", "restricted": false })).unwrap();
        assert_eq!(
            (both.name.as_deref(), both.restricted),
            (Some("the nook"), Some(false))
        );
        assert_refused(parse(json!({})), None, "neither");
        assert_refused(parse(json!({ "restricted": null })), None, "a null flag");
        assert_refused(
            parse(json!({ "name": null, "restricted": true })),
            Some(ERROR_CORD_SPACE_NAME_INVALID),
            "a null name",
        );
    }

    #[test]
    fn a_list_change_names_one_to_the_cap() {
        let parse = |actor_ids: Value| {
            parse_cord_space_members_params(
                json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "actor_ids": actor_ids }),
            )
        };
        assert_eq!(
            parse(json!([ACTOR_B, ACTOR_B, ACTOR_A])).unwrap().actor_ids,
            [
                Uuid::parse_str(ACTOR_B).unwrap(),
                Uuid::parse_str(ACTOR_A).unwrap()
            ]
        );
        let too_many: Vec<String> = (0..=CORD_SPACE_MEMBER_IDS_MAX)
            .map(|_| Uuid::new_v4().to_string())
            .collect();
        for actor_ids in [json!([]), json!(null), json!(["nope"]), json!(too_many)] {
            assert_refused(parse(actor_ids.clone()), None, &actor_ids.to_string());
        }
        assert!(
            parse_cord_space_members_params(
                json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "actor_ids": [ACTOR_A], "extra": 1 })
            )
            .is_err()
        );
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

    /// Every refusal of `name` on both verbs that take one: missing (create's
    /// alone; an update naming nothing is refused with no reason), `null`, a
    /// non-string, and each rule of `validate_cord_space_name`.
    #[test]
    fn every_name_refusal_carries_its_reason() {
        let too_long = "x".repeat(CORD_SPACE_NAME_LENGTH_MAX + 1);
        let cases = [
            ("missing", None),
            ("null", Some(Value::Null)),
            ("a number", Some(json!(42))),
            ("an object", Some(json!({}))),
            ("empty", Some(json!(""))),
            ("blank", Some(json!("   "))),
            ("a line break", Some(json!("two\nlines"))),
            ("an invisible character", Some(json!("\u{200B}"))),
            ("a doubled joiner", Some(json!("a\u{200D}\u{200D}b"))),
            ("too long", Some(json!(too_long))),
        ];
        for (case, name) in cases {
            let mut create = json!({ "cord_id": CORD_ID, "kind": "line" });
            let mut update = json!({ "cord_id": CORD_ID, "space_id": SPACE_ID });
            // an update may leave the name out, naming `restricted` instead
            let update_reason = name.is_some().then_some(ERROR_CORD_SPACE_NAME_INVALID);
            if let Some(name) = name {
                create["name"] = name.clone();
                update["name"] = name;
            }
            let reason = Some(ERROR_CORD_SPACE_NAME_INVALID);
            assert_refused(
                parse_cord_space_create_params(&create, CordKindMounts::ALL),
                reason,
                case,
            );
            assert_refused(parse_cord_space_update_params(&update), update_reason, case);
        }
    }

    #[test]
    fn a_valid_input_parses_trimmed() {
        let parsed = parse_cord_space_create_params(
            &json!({
                "cord_id": CORD_ID,
                "kind": "line",
                "name": "  the den  ",
                "acting": "22222222-2222-4222-9222-222222222222",
            }),
            CordKindMounts::ALL,
        )
        .expect("parses");
        assert_eq!(parsed.kind, CordSpaceKind::Line);
        assert_eq!(parsed.name, "the den");
        let parsed = parse_cord_space_update_params(&json!({
            "cord_id": CORD_ID,
            "space_id": SPACE_ID,
            "name": "the nook ",
        }))
        .expect("parses");
        assert_eq!(
            (parsed.cord_id, parsed.space_id, parsed.name.as_deref()),
            (
                Uuid::from_u128(0x1111_1111_1111_4111_8111_1111_1111_1111),
                Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333),
                Some("the nook")
            )
        );
    }

    /// An unknown key, or a bad field ahead of `name` in the twin's order, is
    /// refused with no reason, whatever the name.
    #[test]
    fn fields_before_the_name_refuse_with_no_reason() {
        for params in [
            json!({ "cord_id": CORD_ID, "kind": "line", "name": "x", "extra": 1 }),
            json!({ "cord_id": CORD_ID, "kind": "line", "name": "", "extra": 1 }),
            json!({ "kind": "line", "name": "x" }),
            json!({ "cord_id": "not-a-uuid", "kind": "line", "name": "" }),
            json!({ "cord_id": CORD_ID, "name": "x" }),
            json!({ "cord_id": CORD_ID, "kind": null, "name": "x" }),
            json!({ "cord_id": CORD_ID, "kind": "board", "name": "x" }),
            json!({ "cord_id": CORD_ID, "kind": "Line", "name": "" }),
            json!({ "cord_id": CORD_ID, "kind": 1, "name": "x" }),
        ] {
            assert_refused(
                parse_cord_space_create_params(&params, CordKindMounts::ALL),
                None,
                &params.to_string(),
            );
        }
        for params in [
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "name": "x", "extra": 1 }),
            json!({ "cord_id": CORD_ID, "name": "x" }),
            json!({ "cord_id": CORD_ID, "space_id": null, "name": "" }),
            json!({ "cord_id": "not-a-uuid", "space_id": SPACE_ID, "name": "" }),
        ] {
            assert_refused(
                parse_cord_space_update_params(&params),
                None,
                &params.to_string(),
            );
        }
    }

    #[test]
    fn list_and_delete_inputs_are_strict() {
        let parsed: CordSpaceDeleteInput =
            parse_strict_params(json!({ "cord_id": CORD_ID, "space_id": SPACE_ID })).unwrap();
        assert_eq!(
            parsed.space_id,
            Uuid::from_u128(0x3333_3333_3333_4333_8333_3333_3333_3333)
        );
        for params in [
            json!({ "cord_id": CORD_ID }),
            json!({ "cord_id": CORD_ID, "space_id": SPACE_ID, "extra": 1 }),
        ] {
            assert!(parse_strict_params::<CordSpaceDeleteInput>(params).is_err());
        }
        let _: CordSpaceFindInput = parse_strict_params(json!({ "cord_id": CORD_ID })).unwrap();
        assert!(parse_strict_params::<CordSpaceFindInput>(json!({})).is_err());
    }

    #[test]
    fn errors_map_to_their_reasons() {
        let reason = |e| {
            space_error("m", e)
                .data
                .and_then(|d| d.get("reason").cloned())
        };
        assert_eq!(
            reason(CordSpaceError::CordNotFound),
            Some(json!("cord_not_found"))
        );
        assert_eq!(
            reason(CordSpaceError::Forbidden),
            Some(json!(ERROR_CORD_SPACE_FORBIDDEN))
        );
        assert_eq!(
            reason(CordSpaceError::SpaceNotFound),
            Some(json!(ERROR_CORD_SPACE_NOT_FOUND))
        );
        assert_eq!(
            reason(CordSpaceError::LimitReached),
            Some(json!(ERROR_CORD_SPACE_LIMIT_REACHED))
        );
        assert_eq!(
            reason(CordSpaceError::MemberNotFound),
            Some(json!(ERROR_CORD_MEMBER_NOT_FOUND))
        );
    }

    /// An unmounted kind is refused as one that doesn't exist: the same
    /// error, message, and absent reason.
    #[test]
    fn an_unmounted_kind_refuses_as_an_unknown_one() {
        let unknown = json!({ "cord_id": CORD_ID, "kind": "nope", "name": "x" });
        let unknown =
            parse_cord_space_create_params(&unknown, CordKindMounts::ALL).expect_err("unknown");
        for (kind, unmounted) in [
            (
                "line",
                CordKindMounts {
                    line: false,
                    ..CordKindMounts::ALL
                },
            ),
            (
                "chat",
                CordKindMounts {
                    chat: false,
                    ..CordKindMounts::ALL
                },
            ),
            (
                "forum",
                CordKindMounts {
                    forum: false,
                    ..CordKindMounts::ALL
                },
            ),
        ] {
            let params = json!({ "cord_id": CORD_ID, "kind": kind, "name": "x" });
            let refusal = parse_cord_space_create_params(&params, unmounted).expect_err(kind);
            assert_eq!(
                (refusal.code, refusal.message, refusal.data),
                (unknown.code, unknown.message.clone(), unknown.data.clone()),
                "{kind}"
            );
            assert!(parse_cord_space_create_params(&params, CordKindMounts::ALL).is_ok());
        }
    }

    #[test]
    fn space_json_carries_its_cord_and_kind() {
        let space = CordSpaceRow {
            id: Uuid::from_u128(1),
            cord_id: Uuid::from_u128(2),
            kind: CordSpaceKind::Line,
            name: "the den".to_owned(),
            restricted: true,
            approval: CordSpaceApproval::Always,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
        };
        assert_eq!(
            to_cord_space_json(&space, true),
            json!({
                "id": Uuid::from_u128(1),
                "cord_id": Uuid::from_u128(2),
                "kind": "line",
                "name": "the den",
                "restricted": true,
                "approval": "always",
                "posts_wait": true,
                "created_at": "2026-01-01T00:00:00Z",
            })
        );
    }
}
