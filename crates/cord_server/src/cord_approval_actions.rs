//! The approval switches' verbs ([`crate::cord_approval`]).
//!
//! They mount whatever the kinds: a cord's and a space's switches are its
//! settings, read on every cord and space, and the instance's is the
//! instance's.
//!
//! - `cord_approval_set`: the cord's owners only, never its stewards, so a
//!   steward can't exempt anyone by opening it. Sets whether the cord's
//!   members' posts wait (`approval_required`), under the cord's row lock,
//!   answering the cord. A change is audited as
//!   [`CORD_APPROVAL_SET_AUDIT_EVENT`], old and new, and publishes
//!   `cord_spaces_changed`, since every space's `posts_wait` follows it.
//! - `cord_space_approval_set`: the cord's owners only. Sets a space's own
//!   switch (`approval`, `cord` to follow the cord's or `always`), under the
//!   space's row lock, answering the space. A change is audited as
//!   [`CORD_SPACE_APPROVAL_SET_AUDIT_EVENT`] and publishes
//!   `cord_spaces_changed`.
//! - `cord_setting_get`: instance admins (a global `admin` grant). The
//!   instance's settings: `{approval_required}`.
//! - `cord_setting_update`: instance admins. Sets the instance's switch,
//!   answering the settings. A change is audited as
//!   [`CORD_SETTING_UPDATE_AUDIT_EVENT`] and pushes nothing: a cord's views
//!   learn it from the next write's answer, or the next read of its spaces.
//!
//! A cookie session only, every one: a switch decides whether everyone's
//! posts are read before they're published, and reading the instance's is
//! an admin's page. Turning a switch off leaves what waits waiting.
//!
//! Anyone outside a cord gets `cord_not_found`, then a space it doesn't hold
//! or they can't see is `cord_space_not_found`, then anyone but an owner is
//! `cord_approval_forbidden`. The writes charge the mutation budget.

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, action_handler};
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
use fuz_http::{
    InputShape, JsonrpcError, forbidden, internal_error_with_source, not_found, parse_strict_params,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::{
    INSTANCE_ADMIN_ROLES, audit_cord_event, cord_not_found, is_instance_admin, to_cord_json,
};
use crate::cord_approval::{
    CordApprovalError, CordSpaceApproval, query_cord_approval_set,
    query_cord_setting_approval_required, query_cord_setting_approval_set,
};
use crate::cord_authz::CordRole;
use crate::cord_kinds::CordKinds;
use crate::cord_member_actions::require_member;
use crate::cord_sets::CordSets;
use crate::cord_space_actions::{
    ERROR_CORD_SPACE_NOT_FOUND, queue_cord_spaces_changed, to_cord_space_json_for_manager,
};
use crate::cord_space_queries::query_cord_space_approval_set;

/// Error reason: only the cord's owners change whether its posts wait.
pub const ERROR_CORD_APPROVAL_FORBIDDEN: &str = "cord_approval_forbidden";

/// The audit event of a cord's switch changed: `{cord_id, old, new}`.
pub const CORD_APPROVAL_SET_AUDIT_EVENT: &str = "cord_approval_set";

/// The audit event of a space's switch changed: `{cord_id, space_id, old,
/// new}`, each `cord` or `always`.
pub const CORD_SPACE_APPROVAL_SET_AUDIT_EVENT: &str = "cord_space_approval_set";

/// The audit event of the instance's switch changed: `{old, new}`.
pub const CORD_SETTING_UPDATE_AUDIT_EVENT: &str = "cord_setting_update";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordApprovalSetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    approval_required: bool,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSpaceApprovalSetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    space_id: Uuid,
    approval: CordSpaceApproval,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSettingGetInput {
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordSettingUpdateInput {
    approval_required: bool,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

fn approval_error(method: &str, e: CordApprovalError) -> JsonrpcError {
    match e {
        CordApprovalError::CordNotFound => cord_not_found(),
        CordApprovalError::SpaceNotFound => {
            not_found("cord space", Some(ERROR_CORD_SPACE_NOT_FOUND))
        }
        CordApprovalError::Forbidden => forbidden(
            "only the cord's owners change whether its posts wait",
            Some(ERROR_CORD_APPROVAL_FORBIDDEN),
        ),
        CordApprovalError::Db(e) => internal_error_with_source(method, &e),
    }
}

fn admin_only(what: &str) -> JsonrpcError {
    forbidden(what, Some(fuz_http::INSUFFICIENT_PERMISSIONS_REASON))
}

async fn handle_cord_approval_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordApprovalSetInput,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_approval_set";
    require_member(auth, input.cord_id)?;
    let (cord, change) = query_cord_approval_set(
        client,
        input.cord_id,
        auth.actor.id,
        input.approval_required,
    )
    .await
    .map_err(|e| approval_error(METHOD, e))?;
    if change.changed() {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            CORD_APPROVAL_SET_AUDIT_EVENT,
            json!({ "cord_id": cord.id, "old": change.old, "new": change.new }),
        )
        .await?;
        queue_cord_spaces_changed(ctx.post_commit_effects, sets, cord.id);
    }
    Ok(json!({ "cord": to_cord_json(&cord, CordRole::Owner) }))
}

async fn handle_cord_space_approval_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSpaceApprovalSetInput,
    kinds: &CordKinds,
    sets: &CordSets,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_space_approval_set";
    require_member(auth, input.cord_id)?;
    let (space, change) = query_cord_space_approval_set(
        client,
        input.cord_id,
        input.space_id,
        auth.actor.id,
        input.approval,
        kinds.mounts(),
    )
    .await
    .map_err(|e| approval_error(METHOD, e))?;
    if change.changed() {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            CORD_SPACE_APPROVAL_SET_AUDIT_EVENT,
            json!({
                "cord_id": space.cord_id,
                "space_id": space.id,
                "old": change.old.as_str(),
                "new": change.new.as_str(),
            }),
        )
        .await?;
        queue_cord_spaces_changed(ctx.post_commit_effects, sets, space.cord_id);
    }
    Ok(json!({ "space": to_cord_space_json_for_manager(&space) }))
}

async fn handle_cord_setting_get<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
) -> Result<Value, JsonrpcError> {
    if !is_instance_admin(auth) {
        return Err(admin_only("only instance admins read its settings"));
    }
    let approval_required = query_cord_setting_approval_required(client)
        .await
        .map_err(|e| internal_error_with_source("cord_setting_get", &e))?;
    Ok(json!({ "approval_required": approval_required }))
}

async fn handle_cord_setting_update<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordSettingUpdateInput,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_setting_update";
    if !is_instance_admin(auth) {
        return Err(admin_only("only instance admins change its settings"));
    }
    let change = query_cord_setting_approval_set(client, input.approval_required)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    if change.changed() {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            CORD_SETTING_UPDATE_AUDIT_EVENT,
            json!({ "old": change.old, "new": change.new }),
        )
        .await?;
    }
    Ok(json!({ "approval_required": change.new }))
}

/// An action handler that takes the kinds and the cord sets beside its
/// params and context. Each call gets its own clones, which are cheap.
fn approval_handler<F>(kinds: &CordKinds, sets: &CordSets, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, CordKinds, CordSets) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let (kinds, sets) = (kinds.clone(), sets.clone());
    action_handler(move |params, ctx| handle(params, ctx, kinds.clone(), sets.clone()))
}

/// The switches' verbs, over the mounted `kinds`, publishing to `sets`.
pub(crate) fn cord_approval_action_specs(kinds: &CordKinds, sets: &CordSets) -> Vec<ActionSpec> {
    vec![
        ActionSpec::with_side_effects(
            "cord_approval_set",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            approval_handler(kinds, sets, |params, ctx, _, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordApprovalSetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(ctx, handle_cord_approval_set(auth, &input, &sets))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Manage)])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::with_side_effects(
            "cord_space_approval_set",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            approval_handler(kinds, sets, |params, ctx, kinds, sets| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordSpaceApprovalSetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_space_approval_set(auth, &input, &kinds, &sets)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("space_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Mutation),
        ActionSpec::read_only(
            "cord_setting_get",
            AuthSpec::authenticated_gated(CredentialGate::SESSION_ONLY, INSTANCE_ADMIN_ROLES),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let _input: CordSettingGetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_setting_get(auth))
                })
            }),
        ),
        ActionSpec::with_side_effects(
            "cord_setting_update",
            AuthSpec::authenticated_gated(CredentialGate::SESSION_ONLY, INSTANCE_ADMIN_ROLES),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordSettingUpdateInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(ctx, handle_cord_setting_update(auth, &input))
                })
            }),
        )
        .with_rate_limit(RateLimitClass::Mutation),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cord_kinds::CordKinds;
    use fuz_actions::room::IceEnv;
    use fuz_realtime::ConnectionRegistry;
    use std::sync::Arc;

    #[test]
    fn specs_declare_their_gates_and_budgets() {
        let sets = CordSets::detached();
        let kinds = CordKinds::new(
            crate::cord_space_queries::CordKindMounts::ALL,
            Arc::new(ConnectionRegistry::new()),
            IceEnv::default(),
            &sets,
        );
        let specs = cord_approval_action_specs(&kinds, &sets);
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(
            methods,
            [
                "cord_approval_set",
                "cord_space_approval_set",
                "cord_setting_get",
                "cord_setting_update",
            ]
        );
        for spec in &specs {
            assert_eq!(
                spec.auth.credentials,
                CredentialGate::SESSION_ONLY,
                "{}",
                spec.method
            );
            let admin = spec.method.starts_with("cord_setting_");
            assert_eq!(
                spec.auth.roles,
                admin.then_some(INSTANCE_ADMIN_ROLES),
                "{}",
                spec.method
            );
            assert_eq!(
                spec.side_effects,
                spec.method != "cord_setting_get",
                "{}",
                spec.method
            );
        }
    }

    #[test]
    fn a_space_switch_takes_its_two_values() {
        const ID: &str = "11111111-1111-4111-8111-111111111111";
        for (approval, parsed) in [
            ("cord", CordSpaceApproval::Cord),
            ("always", CordSpaceApproval::Always),
        ] {
            let input: CordSpaceApprovalSetInput =
                parse_strict_params(json!({ "cord_id": ID, "space_id": ID, "approval": approval }))
                    .expect("parses");
            assert_eq!(input.approval, parsed);
        }
        for approval in [json!("never"), json!(null), json!(true), json!("Cord")] {
            let parsed: Result<CordSpaceApprovalSetInput, _> =
                parse_strict_params(json!({ "cord_id": ID, "space_id": ID, "approval": approval }));
            assert!(parsed.is_err(), "{approval}");
        }
    }

    #[test]
    fn a_forbidden_flip_carries_its_reason() {
        let err = approval_error("m", CordApprovalError::Forbidden);
        assert_eq!(
            err.data.and_then(|d| d.get("reason").cloned()),
            Some(json!(ERROR_CORD_APPROVAL_FORBIDDEN))
        );
    }
}
