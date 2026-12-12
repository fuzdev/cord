//! The roster setting's verbs: whether the caller shows on the online roster
//! of the cords they're in.
//!
//! [`crate::cord_presence_queries`] holds the setting and its locks,
//! [`crate::cord_rooms`] §The roster the holds.
//!
//! - `cord_presence_get`: any actor, any credential. Answers `{visible,
//!   cords}`: the caller's global flag (`false` until set) and its overrides,
//!   `{cord_id, visible}` each, in the cords it's a live member of.
//! - `cord_presence_set`: any actor, over a cookie session only, since it
//!   shows the caller to the cords in their own name. Sets the flag
//!   (`visible`), the overrides (`cords`, each `{cord_id, visible}` with
//!   `visible` `true`, `false`, or `null` to clear it and follow the flag),
//!   or both; at least one, and `cords` names 1 to
//!   [`CORD_PRESENCE_CORDS_MAX`] cords, each once. A cord the caller isn't a
//!   live member of is `cord_not_found` (the IDOR mask), and the set writes
//!   nothing then. It answers the get's shape. Once it commits, each of the
//!   caller's cords it leaves hidden, shown before or not, withdraws the
//!   caller's holds of the cord's presence set on every connection, keeping
//!   its watches, so no hold outlives the set where the setting hides it;
//!   and each cord it turned shown tells the caller's own subscriptions of
//!   the cord `cord_presence_changed`, so its tabs hold it.
//!
//! Neither is audited: the setting is its actor's alone, and no other member
//! ever reads it. The get charges the per-account budget, the set the
//! mutation budget.

use std::collections::HashSet;

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionSpec, action_handler};
use fuz_auth::{AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext};
use fuz_http::{InputShape, JsonrpcError, internal_error_with_source, parse_strict_params};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::cord_not_found;
use crate::cord_member_actions::require_member;
use crate::cord_presence_queries::{
    CORD_PRESENCE_CORDS_MAX, CordPresence, CordPresenceChange, CordPresenceError,
    query_cord_presence_get, query_cord_presence_set,
};
use crate::cord_rooms::CordRooms;

// -- Wire inputs --------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordPresenceGetInput {
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordPresenceSetInput {
    #[serde(default)]
    visible: Option<bool>,
    #[serde(default)]
    cords: Option<Vec<CordPresenceCordInput>>,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordPresenceCordInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    /// Required, and `null` clears the override: the twin's `nullable`.
    #[serde(deserialize_with = "deserialize_required_nullable_bool")]
    visible: Option<bool>,
}

/// A key that must be present and may be `null`: with `deserialize_with`
/// and no `default`, serde refuses its absence.
fn deserialize_required_nullable_bool<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    Option::<bool>::deserialize(deserializer)
}

/// Decode `cord_presence_set`'s params: `visible`, `cords`, or both; `cords`
/// 1 to [`CORD_PRESENCE_CORDS_MAX`] entries, each cord once. Every refusal is
/// reasonless, as the twin's schema answers.
fn parse_cord_presence_set_params(params: Value) -> Result<CordPresenceChange, JsonrpcError> {
    let input: CordPresenceSetInput = parse_strict_params(params)?;
    let refuse = |detail: &str| fuz_http::invalid_input_params(detail, None);
    if input.visible.is_none() && input.cords.is_none() {
        return Err(refuse("a set names visible, cords, or both"));
    }
    let named = input.cords.is_some();
    let cords = input.cords.unwrap_or_default();
    if named && (cords.is_empty() || cords.len() > CORD_PRESENCE_CORDS_MAX) {
        return Err(refuse(&format!(
            "cords names 1 to {CORD_PRESENCE_CORDS_MAX} cords"
        )));
    }
    let mut seen: HashSet<Uuid> = HashSet::with_capacity(cords.len());
    let mut change = CordPresenceChange {
        visible: input.visible,
        cords: Vec::with_capacity(cords.len()),
    };
    for cord in cords {
        if !seen.insert(cord.cord_id) {
            return Err(refuse("cords names each cord once"));
        }
        change.cords.push((cord.cord_id, cord.visible));
    }
    Ok(change)
}

// -- Handlers -----------------------------------------------------------------

fn to_cord_presence_json(presence: &CordPresence) -> Value {
    let cords: Vec<Value> = presence
        .cords
        .iter()
        .map(|cord| json!({ "cord_id": cord.cord_id, "visible": cord.visible }))
        .collect();
    json!({ "visible": presence.visible, "cords": cords })
}

async fn handle_cord_presence_get<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
) -> Result<Value, JsonrpcError> {
    let presence = query_cord_presence_get(client, auth.actor.id)
        .await
        .map_err(|e| internal_error_with_source("cord_presence_get", &e))?;
    Ok(to_cord_presence_json(&presence))
}

async fn handle_cord_presence_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    change: &CordPresenceChange,
    rooms: &CordRooms,
) -> Result<Value, JsonrpcError> {
    // the snapshot's mask first; the query reads membership afresh
    for (cord_id, _) in &change.cords {
        require_member(auth, *cord_id)?;
    }
    let set = query_cord_presence_set(client, auth.actor.id, auth.account.id, change)
        .await
        .map_err(|e| match e {
            CordPresenceError::CordNotFound => cord_not_found(),
            CordPresenceError::Cell(e) => internal_error_with_source("cord_presence_set", &e),
        })?;
    rooms.queue_roster_hidden(ctx.post_commit_effects, auth.actor.id, &set.hidden);
    rooms.queue_roster_shown(ctx.post_commit_effects, auth.actor.id, &set.shown);
    Ok(to_cord_presence_json(&set.presence))
}

// -- Specs --------------------------------------------------------------------

/// The roster setting's verbs, the set telling `rooms` whom it hid and
/// showed.
#[must_use]
pub fn cord_presence_action_specs(rooms: &CordRooms) -> Vec<ActionSpec> {
    let rooms = rooms.clone();
    vec![
        ActionSpec::read_only(
            "cord_presence_get",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let _input: CordPresenceGetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_presence_get(auth))
                })
            }),
        )
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_presence_set",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(move |params, ctx| {
                let rooms = rooms.clone();
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let change = parse_cord_presence_set_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_presence_set(auth, &change, &rooms)
                    )
                })
            }),
        )
        .with_id_access(&[("cords[].cord_id", IdAccess::Member)])
        .with_rate_limit(RateLimitClass::Mutation),
    ]
}

#[cfg(test)]
mod tests {
    use fuz_http::{INVALID_PARAMS_MESSAGE, JsonrpcErrorCode};

    use super::*;

    const CORD_ID: &str = "11111111-1111-4111-8111-111111111111";
    const OTHER_ID: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn the_specs_have_their_gates() {
        let specs = cord_presence_action_specs(&CordRooms::detached());
        let [get, set] = specs.as_slice() else {
            panic!("two specs");
        };
        assert_eq!(
            (get.method, set.method),
            ("cord_presence_get", "cord_presence_set")
        );
        assert!(!get.side_effects && set.side_effects);
        assert!(!get.ws_only && !set.ws_only);
        assert_eq!(get.auth.credentials, CredentialGate::Any);
        assert_eq!(set.auth.credentials, CredentialGate::SESSION_ONLY);
        assert_eq!(get.rate_limit, Some(RateLimitClass::Account));
        assert_eq!(set.rate_limit, Some(RateLimitClass::Mutation));
    }

    #[test]
    fn a_set_reads_the_flag_and_the_overrides() {
        let cord = Uuid::parse_str(CORD_ID).unwrap();
        let other = Uuid::parse_str(OTHER_ID).unwrap();
        assert_eq!(
            parse_cord_presence_set_params(json!({ "visible": true })).unwrap(),
            CordPresenceChange {
                visible: Some(true),
                cords: Vec::new()
            }
        );
        assert_eq!(
            parse_cord_presence_set_params(json!({
                "cords": [
                    { "cord_id": CORD_ID, "visible": false },
                    { "cord_id": OTHER_ID, "visible": null },
                ],
            }))
            .unwrap(),
            CordPresenceChange {
                visible: None,
                cords: vec![(cord, Some(false)), (other, None)]
            }
        );
        let ids = |count: usize| -> Vec<Value> {
            (0..count)
                .map(|i| json!({ "cord_id": format!("00000000-0000-4000-8000-{i:012x}"), "visible": true }))
                .collect()
        };
        assert_eq!(
            parse_cord_presence_set_params(json!({ "cords": ids(CORD_PRESENCE_CORDS_MAX) }))
                .unwrap()
                .cords
                .len(),
            CORD_PRESENCE_CORDS_MAX
        );
    }

    #[test]
    fn a_bad_set_refuses_with_no_reason() {
        let ids = |count: usize| -> Vec<Value> {
            (0..count)
                .map(|i| json!({ "cord_id": format!("00000000-0000-4000-8000-{i:012x}"), "visible": true }))
                .collect()
        };
        for params in [
            json!({}),
            json!({ "visible": null }),
            json!({ "visible": "yes" }),
            json!({ "cords": [] }),
            json!({ "visible": true, "cords": [] }),
            json!({ "cords": null }),
            json!({ "cords": [{ "cord_id": CORD_ID }] }),
            json!({ "cords": [{ "cord_id": "not-a-uuid", "visible": true }] }),
            json!({ "cords": [{ "cord_id": CORD_ID, "visible": true, "extra": 1 }] }),
            json!({ "cords": [
                { "cord_id": CORD_ID, "visible": true },
                { "cord_id": CORD_ID, "visible": null },
            ] }),
            json!({ "cords": ids(CORD_PRESENCE_CORDS_MAX + 1) }),
            json!({ "visible": true, "extra": 1 }),
            // a null beside a good field is still refused, as the twin's
            // `optional` refuses it
            json!({ "visible": null, "cords": [{ "cord_id": CORD_ID, "visible": true }] }),
            json!({ "visible": true, "cords": null }),
        ] {
            let err =
                parse_cord_presence_set_params(params.clone()).expect_err(&params.to_string());
            assert_eq!(err.code, JsonrpcErrorCode::InvalidParams, "{params}");
            assert_eq!(err.message, INVALID_PARAMS_MESSAGE, "{params}");
            assert_eq!(err.data, None, "{params}");
        }
    }
}
