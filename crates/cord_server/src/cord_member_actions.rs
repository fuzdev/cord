//! Cord's member actions.
//!
//! - `cord_member_list`: any member. Every member's actor id, username,
//!   display name, and role, owners first.
//! - `cord_member_role_set`: owners only. Sets a member (the caller
//!   included) to owner, steward, or member, revoking the old grant and
//!   creating the new one in one transaction. A cord may have several
//!   owners, but never none.
//! - `cord_member_remove`: an owner removes anyone else, a steward removes
//!   plain members; the last owner can't be removed. Nobody removes
//!   themself (`cord_member_remove_self`); they leave instead, so the audit
//!   records a leave as a leave.
//! - `cord_leave`: any member, except the last owner.
//! - `cord_member_ban`: owners and stewards. Bans the account of a current or
//!   former member (anyone who has held a role on the cord), removing each
//!   of its actors still in the cord, in one transaction. Remove's tiers
//!   hold against every actor removed and against a former member's
//!   last-held role, so a steward bans only plain members, current or former;
//!   someone the cord has never seen is `cord_member_not_found`. Nobody
//!   bans themself (`cord_member_ban_self`). The ban records the caller's
//!   role (`banned_as`). Banning an account already banned keeps the first
//!   ban. Audited as the removals' grant revokes (reason `cord_member_ban`)
//!   and their ended links (reason `minter_banned`), then `cord_member_ban`
//!   (with `banned_as` and `created`) when it writes the ban or removes
//!   anyone.
//! - `cord_ban_list`: owners and stewards. Each ban's actor id, username,
//!   display name, time, banning actor, and `banned_as`, newest first;
//!   never an account id.
//! - `cord_former_member_list`: owners and stewards. The people who held a
//!   role on the cord and whose account holds none now, each with their
//!   last role and when it ended, the most recent first, at most
//!   `CORD_FORMER_MEMBER_LIST_MAX`; the banned aren't listed. Who a ban of a
//!   former member reaches; never an account id.
//! - `cord_ban_delete`: owners and stewards, at the ban's `banned_as` or
//!   above: an owner lifts any ban, a steward only a steward's. Lifts the ban
//!   that names the actor or covers their account, granting nothing: the
//!   person comes back only through a link. Answers whether a ban was
//!   lifted; audited as `cord_ban_delete` when one was.
//!
//! A ban is enforced at accept, under the cord's lock, which the ban verbs
//! take too, as `forbidden` with `cord_banned` ([`crate::invite::actions`]).
//!
//! Role set, remove, the ban verbs, and the former-member list take a
//! cookie session only: role set confers a role (up to owner), remove and
//! ban can strip a cord of its owners, unban reopens the cord to someone,
//! and the former-member list is who a ban can reach, so a leaked API token
//! must reach none of them. The member list and leave, which confer
//! nothing, take any credential.
//!
//! Each change is audited as the spine's `role_grant_revoke`, one per
//! revoked grant with a `reason` naming the verb (`cord_member_role_set`,
//! `cord_member_remove`, or `cord_leave`), and, for a role change,
//! `role_grant_create`, with the cord as the scope. The rules apply to
//! membership read inside the transaction under the cord's scope and row
//! locks ([`crate::cord_member_queries`]); the request's role-grant snapshot
//! only answers `cord_not_found` early to anyone outside the cord.
//!
//! Remove, leave, and ban also tell the cord rooms whom they took out of the
//! cord ([`crate::cord_rooms`]), last in their transaction: they hold the
//! cord's guard from there until, once the change commits (or its commit
//! step fails, since it may have landed), the cord's presence set has
//! evicted each actor's watches and holds, so no message committed after the
//! removal reaches them; and the mounted kinds ([`crate::cord_kinds`]): the
//! lines evict each actor's seats and watches ([`crate::cord_lines`]). A role
//! set evicts no one from the cord. A demotion from owner or steward to
//! member closes the restricted spaces the member isn't listed on
//! ([`crate::cord_space_queries`] §Who sees a space). Before the role change
//! touches the member's account it takes the cord's scope lock and row
//! (which the change re-takes), then locks every live restricted space's row
//! (`FOR NO KEY UPDATE`, in id order) and each one's audience (a chat
//! space's counter, `FOR UPDATE`), so no message committed after the
//! demotion is pushed to the member there. Once the change is written it
//! reads which of those spaces the member can no longer see, through the
//! visibility predicate, and once it commits the lines among them end the
//! member's seat and watch with `access_ended`
//! (`CordKinds::queue_space_viewers_lost`); it then
//! tells the cord its spaces changed (`cord_spaces_changed`), as a promotion
//! does when the cord holds a restricted space. A promotion from member
//! opens the restricted spaces the member isn't listed on: after the cord's
//! locks it locks those spaces' rows (`FOR NO KEY UPDATE`, in id order) while
//! the member is still one, then makes the change, then starts the member
//! read through the newest message of each such chat space
//! (`CordKinds::space_viewers_gained_rows`), holding their account through
//! the grant revoke. The spaces and counters come
//! before the member's account and offers (which the grant revoke locks), so
//! the demotion never waits on a counter while holding a row a purge or
//! another revoke could be waiting on: a chat write waiting at a counter
//! holds accounts only `FOR KEY SHARE`, which the revoke's account lock
//! doesn't meet, and a change to who sees a space queues on the cord's
//! lock.
//!
//! A change that leaves its member unable to manage the cord (remove, leave,
//! or a role set to plain member) ends the links they minted on it, in the
//! same transaction, each audited as `cord_invite_revoke` with a `reason`
//! naming why (`minter_removed`, `minter_left`, or `minter_demoted`).
//!
//! Each grant revoke also ends the pending role-grant offers it stood behind
//! (the spine's supersede cascade): each is audited as the spine's
//! `role_grant_offer_supersede` (`reason` `role_grant_revoked`, the revoked
//! grant as `cause_id`), and both its parties are told, as the spine's own
//! revokes tell them (`queue_revoke_supersede_notifications`).

use deadpool_postgres::GenericClient;
use fuz_actions::{ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, action_handler};
use fuz_auth::role_grant_offer_queries::{RoleGrantOfferError, SupersededOffer};
use fuz_auth::{
    AuditEventType, AuthSpec, CredentialGate, IdAccess, RateLimitClass, RequestActorContext,
    emit_revoke_supersede_audits, query_scope_lock_shared, queue_revoke_supersede_notifications,
};
use fuz_http::{
    InputShape, JsonrpcError, conflict, forbidden, internal_error_with_source, invalid_params,
    not_found, parse_strict_params,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::cord_actions::{
    CordGrantAudit, audit_cord_event, audit_cord_grant_event, cord_not_found,
};
use crate::cord_authz::{CordRole, cord_role_in, is_cord_member};
use crate::cord_ban_queries::{CordBan, query_cord_ban_list};
use crate::cord_kinds::CordKinds;
use crate::cord_member_queries::{
    CORD_FORMER_MEMBER_LIST_MAX, CORD_REVOKE_REASON_BAN, CORD_REVOKE_REASON_LEAVE,
    CORD_REVOKE_REASON_REMOVE, CORD_REVOKE_REASON_ROLE_SET, CordFormerMember, CordMember,
    CordMemberChange, CordMemberError, cord_offer_check, query_cord_ban_lift,
    query_cord_former_members, query_cord_leave, query_cord_lock, query_cord_member_ban,
    query_cord_member_remove, query_cord_member_role, query_cord_member_role_set,
    query_cord_members,
};
use crate::cord_rooms::CordRooms;
use crate::cord_space_actions::queue_cord_spaces_changed;
use crate::cord_space_queries::{
    query_cord_has_restricted_space, query_cord_spaces_hidden_lock,
    query_cord_spaces_restricted_lock,
};
use crate::invite::queries::{
    CORD_INVITE_END_REASON_MINTER_BANNED, CORD_INVITE_END_REASON_MINTER_DEMOTED,
    CORD_INVITE_END_REASON_MINTER_LEFT, CORD_INVITE_END_REASON_MINTER_REMOVED,
};

/// Error reason: the target isn't a member of the cord.
pub const ERROR_CORD_MEMBER_NOT_FOUND: &str = "cord_member_not_found";
/// Error reason: the caller's cord role can't make this change.
pub const ERROR_CORD_MEMBER_FORBIDDEN: &str = "cord_member_forbidden";
/// Error reason: the change would leave the cord with no owner.
pub const ERROR_CORD_LAST_OWNER: &str = "cord_last_owner";
/// Error reason: `cord_member_ban` named the caller, or another actor of the
/// caller's own account.
pub const ERROR_CORD_MEMBER_BAN_SELF: &str = "cord_member_ban_self";
/// Error reason: `cord_member_remove` named the caller; `cord_leave` is how
/// a member takes themself out.
pub const ERROR_CORD_MEMBER_REMOVE_SELF: &str = "cord_member_remove_self";

// -- Wire inputs --------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordMemberListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordMemberRoleSetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    actor_id: Uuid,
    role: CordRole,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordMemberRemoveInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    actor_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordLeaveInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

/// `cord_member_ban` and `cord_ban_delete`'s params: the cord and the actor
/// the ban names.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordBanTargetInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    actor_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordBanListInput {
    #[serde(deserialize_with = "fuz_http::deserialize_wire_uuid")]
    cord_id: Uuid,
    #[serde(
        default,
        rename = "acting",
        deserialize_with = "fuz_http::deserialize_optional_wire_uuid"
    )]
    _acting: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CordFormerMemberListInput {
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

/// A ban as the cord's owners and stewards see it: `CordBanJson` in
/// `cord_action_specs.ts`. No account id.
fn to_cord_ban_json(ban: &CordBan) -> Value {
    json!({
        "actor_id": ban.actor_id,
        "username": ban.username,
        "display_name": ban.display_name,
        "created_at": ban.created_at,
        "created_by": ban.created_by,
        "banned_as": ban.banned_as,
    })
}

/// A former member as the cord's owners and stewards see them:
/// `CordFormerMemberJson` in `cord_action_specs.ts`. No account id.
fn to_cord_former_member_json(former: &CordFormerMember) -> Value {
    json!({
        "actor_id": former.actor_id,
        "username": former.username,
        "display_name": former.display_name,
        "role": former.role,
        "left_at": former.left_at,
    })
}

/// A member as the cord's members see them: `CordMemberJson` in
/// `cord_action_specs.ts`. No account id, email, or timestamps.
fn to_cord_member_json(member: &CordMember, role: CordRole) -> Value {
    json!({
        "actor_id": member.actor_id,
        "username": member.username,
        "display_name": member.display_name,
        "role": role,
    })
}

// -- Helpers ------------------------------------------------------------------

/// The snapshot check every member and space verb starts with: anyone
/// outside the cord gets `cord_not_found`, as for a cord that doesn't exist.
pub(crate) fn require_member(
    auth: &RequestActorContext,
    cord_id: Uuid,
) -> Result<(), JsonrpcError> {
    if is_cord_member(&auth.role_grants, cord_id) {
        Ok(())
    } else {
        Err(cord_not_found())
    }
}

fn member_error(method: &str, e: CordMemberError) -> JsonrpcError {
    match e {
        CordMemberError::CordNotFound => cord_not_found(),
        CordMemberError::Forbidden => forbidden(
            "your role in this cord can't make that change",
            Some(ERROR_CORD_MEMBER_FORBIDDEN),
        ),
        CordMemberError::MemberNotFound => {
            not_found("cord member", Some(ERROR_CORD_MEMBER_NOT_FOUND))
        }
        CordMemberError::LastOwner => conflict(
            "a cord needs an owner; make someone else an owner first",
            Some(ERROR_CORD_LAST_OWNER),
        ),
        CordMemberError::SelfRemove => invalid_params(
            "you can't remove yourself from a cord; use cord_leave",
            Some(ERROR_CORD_MEMBER_REMOVE_SELF),
        ),
        CordMemberError::SelfBan => invalid_params(
            "you can't ban yourself from a cord",
            Some(ERROR_CORD_MEMBER_BAN_SELF),
        ),
        CordMemberError::Db(e) => internal_error_with_source(method, &e),
        CordMemberError::Revoke(RoleGrantOfferError::GrantorCheck(e)) => e,
        CordMemberError::Revoke(e) => internal_error_with_source(method, &e),
    }
}

/// Report the offers a grant revoke ended, as the spine's revokes do: one
/// `role_grant_offer_supersede` row each (`role_grant_revoked`, the revoked
/// grant as `cause_id`), and both parties of each told after the commit.
async fn report_superseded_offers<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    superseded: &[SupersededOffer],
    revoked_grant_id: Uuid,
) -> Result<(), JsonrpcError> {
    emit_revoke_supersede_audits(
        ctx.audit,
        ctx.post_commit_effects,
        client,
        auth,
        ctx.client_ip.clone(),
        superseded,
        revoked_grant_id,
    )
    .await?;
    queue_revoke_supersede_notifications(
        ctx.post_commit_effects,
        ctx.notification_sender,
        superseded,
        revoked_grant_id,
    );
    Ok(())
}

/// Audit a change as the spine's grant events: one `role_grant_revoke` per
/// revoked grant, then `role_grant_create` for a new one; then each link the
/// change ended, as `cord_invite_revoke` with `end_reason`.
async fn audit_member_change<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    cord_id: Uuid,
    change: &CordMemberChange,
    reason: &str,
    end_reason: &str,
) -> Result<(), JsonrpcError> {
    let grant = |role_grant_id, role| CordGrantAudit {
        target_account_id: change.member.account_id,
        target_actor_id: change.member.actor_id,
        cord_id,
        role,
        role_grant_id,
    };
    for revoked in &change.revoked {
        audit_cord_grant_event(
            client,
            ctx,
            auth,
            AuditEventType::RoleGrantRevoke,
            &grant(revoked.role_grant_id, revoked.role),
            &[("reason", json!(reason))],
        )
        .await?;
        report_superseded_offers(
            client,
            ctx,
            auth,
            &revoked.superseded_offers,
            revoked.role_grant_id,
        )
        .await?;
    }
    if let Some((role_grant_id, role)) = change.granted {
        audit_cord_grant_event(
            client,
            ctx,
            auth,
            AuditEventType::RoleGrantCreate,
            &grant(role_grant_id, role),
            &[],
        )
        .await?;
    }
    for ended in &change.ended_links {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            "cord_invite_revoke",
            json!({
                "cord_id": cord_id,
                "invite_id": ended.invite.invite.id,
                "released_signup_invite_ids": ended.released_signup_invite_ids,
                "reason": end_reason,
            }),
        )
        .await?;
    }
    Ok(())
}

// -- Handlers -----------------------------------------------------------------

async fn handle_cord_member_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordMemberListInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let members = query_cord_members(client, input.cord_id)
        .await
        .map_err(|e| internal_error_with_source("cord_member_list", &e))?;
    let members: Vec<Value> = members
        .iter()
        .map(|m| to_cord_member_json(m, m.role))
        .collect();
    Ok(json!({ "members": members }))
}

async fn handle_cord_member_role_set<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordMemberRoleSetInput,
    kinds: &CordKinds,
    rooms: &CordRooms,
) -> Result<Value, JsonrpcError> {
    const METHOD: &str = "cord_member_role_set";
    require_member(auth, input.cord_id)?;
    // A demotion to member closes the restricted spaces the member isn't
    // listed on, and a promotion from member opens them: either locks those
    // spaces before the role change takes the member's account (module
    // doc), the cord's own locks first, which the change re-takes. Every
    // role set takes the cord's locks; only a change it will make, by an
    // owner, locks any space.
    query_scope_lock_shared(client, input.cord_id)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    query_cord_lock(client, input.cord_id)
        .await
        .map_err(|e| internal_error_with_source(METHOD, &e))?;
    let role_of = async |actor_id| {
        query_cord_member_role(client, input.cord_id, actor_id)
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))
    };
    let (demoting, promoting) = if role_of(auth.actor.id)
        .await?
        .is_some_and(CordRole::can_set_member_roles)
    {
        let target_manages = role_of(input.actor_id).await?.map(CordRole::can_manage);
        let to_manager = input.role.can_manage();
        (
            target_manages == Some(true) && !to_manager,
            target_manages == Some(false) && to_manager,
        )
    } else {
        (false, false)
    };
    // the spaces a promotion opens, read while the member is still one
    let opened = if promoting {
        query_cord_spaces_hidden_lock(client, input.cord_id, input.actor_id, kinds.mounts())
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?
    } else {
        Vec::new()
    };
    if demoting {
        let restricted = query_cord_spaces_restricted_lock(client, input.cord_id, kinds.mounts())
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
        for space in &restricted {
            kinds
                .lock_space_audience(client, space)
                .await
                .map_err(|e| internal_error_with_source(METHOD, &e))?;
        }
    }
    let change = query_cord_member_role_set(
        client,
        &cord_offer_check(&ctx.db),
        input.cord_id,
        auth.actor.id,
        input.actor_id,
        input.role,
    )
    .await
    .map_err(|e| member_error(METHOD, e))?;
    let was_manager = change.member.role.can_manage();
    if change.changed() && was_manager != input.role.can_manage() {
        if was_manager {
            // the spaces it closed, among the ones locked above, read through
            // the visibility predicate now that the member's role is changed
            let hidden = query_cord_spaces_hidden_lock(
                client,
                input.cord_id,
                input.actor_id,
                kinds.mounts(),
            )
            .await
            .map_err(|e| internal_error_with_source(METHOD, &e))?;
            for space in &hidden {
                kinds.queue_space_viewers_lost(ctx.post_commit_effects, space, &[input.actor_id]);
            }
            if !hidden.is_empty() {
                queue_cord_spaces_changed(ctx.post_commit_effects, rooms, input.cord_id);
            }
        } else {
            // a promotion opens every restricted space to the member, who
            // starts read through the newest message of each chat space it
            // opened, as someone added to its list does
            for space in &opened {
                kinds
                    .space_viewers_gained_rows(client, space, &[input.actor_id])
                    .await
                    .map_err(|e| internal_error_with_source(METHOD, &e))?;
            }
            if query_cord_has_restricted_space(client, input.cord_id)
                .await
                .map_err(|e| internal_error_with_source(METHOD, &e))?
            {
                queue_cord_spaces_changed(ctx.post_commit_effects, rooms, input.cord_id);
            }
        }
    }
    audit_member_change(
        client,
        ctx,
        auth,
        input.cord_id,
        &change,
        CORD_REVOKE_REASON_ROLE_SET,
        CORD_INVITE_END_REASON_MINTER_DEMOTED,
    )
    .await?;
    Ok(json!({ "member": to_cord_member_json(&change.member, input.role) }))
}

async fn handle_cord_member_remove<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordMemberRemoveInput,
    kinds: &CordKinds,
    rooms: &CordRooms,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let change = query_cord_member_remove(
        client,
        &cord_offer_check(&ctx.db),
        input.cord_id,
        auth.actor.id,
        input.actor_id,
    )
    .await
    .map_err(|e| member_error("cord_member_remove", e))?;
    audit_member_change(
        client,
        ctx,
        auth,
        input.cord_id,
        &change,
        CORD_REVOKE_REASON_REMOVE,
        CORD_INVITE_END_REASON_MINTER_REMOVED,
    )
    .await?;
    rooms
        .queue_members_left(
            ctx.post_commit_effects,
            kinds,
            input.cord_id,
            &[change.member.actor_id],
        )
        .await;
    Ok(json!({ "ok": true }))
}

async fn handle_cord_leave<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordLeaveInput,
    kinds: &CordKinds,
    rooms: &CordRooms,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let change = query_cord_leave(
        client,
        &cord_offer_check(&ctx.db),
        input.cord_id,
        auth.actor.id,
    )
    .await
    .map_err(|e| member_error("cord_leave", e))?;
    audit_member_change(
        client,
        ctx,
        auth,
        input.cord_id,
        &change,
        CORD_REVOKE_REASON_LEAVE,
        CORD_INVITE_END_REASON_MINTER_LEFT,
    )
    .await?;
    rooms
        .queue_members_left(
            ctx.post_commit_effects,
            kinds,
            input.cord_id,
            &[change.member.actor_id],
        )
        .await;
    Ok(json!({ "ok": true }))
}

async fn handle_cord_member_ban<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordBanTargetInput,
    kinds: &CordKinds,
    rooms: &CordRooms,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let banned = query_cord_member_ban(
        client,
        &cord_offer_check(&ctx.db),
        input.cord_id,
        auth.actor.id,
        input.actor_id,
    )
    .await
    .map_err(|e| member_error("cord_member_ban", e))?;
    for change in &banned.removed {
        audit_member_change(
            client,
            ctx,
            auth,
            input.cord_id,
            change,
            CORD_REVOKE_REASON_BAN,
            CORD_INVITE_END_REASON_MINTER_BANNED,
        )
        .await?;
    }
    // a dormant actor's grants and links, revoked as a removal's are
    for dormant in &banned.dormant {
        audit_cord_grant_event(
            client,
            ctx,
            auth,
            AuditEventType::RoleGrantRevoke,
            &CordGrantAudit {
                target_account_id: banned.ban.account_id,
                target_actor_id: dormant.actor_id,
                cord_id: input.cord_id,
                role: dormant.revoked.role,
                role_grant_id: dormant.revoked.role_grant_id,
            },
            &[("reason", json!(CORD_REVOKE_REASON_BAN))],
        )
        .await?;
        report_superseded_offers(
            client,
            ctx,
            auth,
            &dormant.revoked.superseded_offers,
            dormant.revoked.role_grant_id,
        )
        .await?;
        for ended in &dormant.ended_links {
            audit_cord_event(
                client,
                ctx,
                Some(auth),
                "cord_invite_revoke",
                json!({
                    "cord_id": input.cord_id,
                    "invite_id": ended.invite.invite.id,
                    "released_signup_invite_ids": ended.released_signup_invite_ids,
                    "reason": CORD_INVITE_END_REASON_MINTER_BANNED,
                }),
            )
            .await?;
        }
    }
    // the ban written, or a repeat that revoked anything left behind
    if banned.created || !banned.removed.is_empty() || !banned.dormant.is_empty() {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            "cord_member_ban",
            json!({
                "cord_id": input.cord_id,
                "actor_id": input.actor_id,
                "banned_as": banned.ban.banned_as,
                "created": banned.created,
            }),
        )
        .await?;
    }
    // every actor of the account the ban took out of the cord, the dormant
    // ones too, though a soft-deleted actor's sockets are already closed
    let left: Vec<Uuid> = banned
        .removed
        .iter()
        .map(|change| change.member.actor_id)
        .chain(banned.dormant.iter().map(|dormant| dormant.actor_id))
        .collect();
    rooms
        .queue_members_left(ctx.post_commit_effects, kinds, input.cord_id, &left)
        .await;
    Ok(json!({ "ban": to_cord_ban_json(&banned.ban) }))
}

async fn handle_cord_ban_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordBanListInput,
) -> Result<Value, JsonrpcError> {
    let Some(role) = cord_role_in(&auth.role_grants, input.cord_id) else {
        return Err(cord_not_found());
    };
    if !role.can_manage() {
        return Err(member_error("cord_ban_list", CordMemberError::Forbidden));
    }
    let bans = query_cord_ban_list(client, input.cord_id)
        .await
        .map_err(|e| internal_error_with_source("cord_ban_list", &e))?;
    let bans: Vec<Value> = bans.iter().map(to_cord_ban_json).collect();
    Ok(json!({ "bans": bans }))
}

async fn handle_cord_former_member_list<C: GenericClient + ?Sized>(
    client: &C,
    auth: &RequestActorContext,
    input: &CordFormerMemberListInput,
) -> Result<Value, JsonrpcError> {
    let Some(role) = cord_role_in(&auth.role_grants, input.cord_id) else {
        return Err(cord_not_found());
    };
    if !role.can_manage() {
        return Err(member_error(
            "cord_former_member_list",
            CordMemberError::Forbidden,
        ));
    }
    let former = query_cord_former_members(client, input.cord_id, CORD_FORMER_MEMBER_LIST_MAX)
        .await
        .map_err(|e| internal_error_with_source("cord_former_member_list", &e))?;
    let former: Vec<Value> = former.iter().map(to_cord_former_member_json).collect();
    Ok(json!({ "former_members": former }))
}

async fn handle_cord_ban_delete<C: GenericClient + ?Sized>(
    client: &C,
    ctx: &ActionContext<'_>,
    auth: &RequestActorContext,
    input: &CordBanTargetInput,
) -> Result<Value, JsonrpcError> {
    require_member(auth, input.cord_id)?;
    let deleted = query_cord_ban_lift(client, input.cord_id, auth.actor.id, input.actor_id)
        .await
        .map_err(|e| member_error("cord_ban_delete", e))?;
    if deleted {
        audit_cord_event(
            client,
            ctx,
            Some(auth),
            "cord_ban_delete",
            json!({ "cord_id": input.cord_id, "actor_id": input.actor_id }),
        )
        .await?;
    }
    Ok(json!({ "deleted": deleted }))
}

// -- Specs --------------------------------------------------------------------

/// An action handler that takes the kinds and the cord rooms beside its
/// params and context, for the verbs that take someone out of a cord or
/// change what they see in it. Each call gets its own clones, which are
/// cheap.
fn members_left_handler<F>(kinds: &CordKinds, rooms: &CordRooms, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, CordKinds, CordRooms) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let (kinds, rooms) = (kinds.clone(), rooms.clone());
    action_handler(move |params, ctx| handle(params, ctx, kinds.clone(), rooms.clone()))
}

/// The member action specs; remove, leave, and ban tell `rooms` and `kinds`
/// whom they took out of the cord ([`CordRooms::queue_members_left`]).
pub(crate) fn cord_member_action_specs(kinds: &CordKinds, rooms: &CordRooms) -> Vec<ActionSpec> {
    vec![
        ActionSpec::read_only(
            "cord_member_list",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordMemberListInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_member_list(auth, &input))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Member)]),
        ActionSpec::with_side_effects(
            "cord_member_role_set",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            members_left_handler(kinds, rooms, |params, ctx, kinds, rooms| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordMemberRoleSetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_member_role_set(auth, &input, &kinds, &rooms)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("actor_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_member_remove",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            members_left_handler(kinds, rooms, |params, ctx, kinds, rooms| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordMemberRemoveInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_member_remove(auth, &input, &kinds, &rooms)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("actor_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_leave",
            AuthSpec::authenticated(CredentialGate::Any),
            InputShape::Object,
            members_left_handler(kinds, rooms, |params, ctx, kinds, rooms| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordLeaveInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_leave(auth, &input, &kinds, &rooms)
                    )
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Member)])
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::with_side_effects(
            "cord_member_ban",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            members_left_handler(kinds, rooms, |params, ctx, kinds, rooms| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordBanTargetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(
                        ctx,
                        handle_cord_member_ban(auth, &input, &kinds, &rooms)
                    )
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("actor_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
        ActionSpec::read_only(
            "cord_ban_list",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordBanListInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_ban_list(auth, &input))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Manage)]),
        ActionSpec::read_only(
            "cord_former_member_list",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordFormerMemberListInput = parse_strict_params(params)?;
                    fuz_db::action_db_call!(ctx, handle_cord_former_member_list(auth, &input))
                })
            }),
        )
        .with_id_access(&[("cord_id", IdAccess::Manage)]),
        ActionSpec::with_side_effects(
            "cord_ban_delete",
            AuthSpec::authenticated(CredentialGate::SESSION_ONLY),
            InputShape::Object,
            action_handler(|params, ctx| {
                Box::pin(async move {
                    let auth = ctx.auth.require_actor()?;
                    let input: CordBanTargetInput = parse_strict_params(params)?;
                    fuz_db::action_db_call_ctx!(ctx, handle_cord_ban_delete(auth, &input))
                })
            }),
        )
        .with_id_access(&[
            ("cord_id", IdAccess::Manage),
            ("actor_id", IdAccess::Bound { to: "cord_id" }),
        ])
        .with_rate_limit(RateLimitClass::Account),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_specs() -> Vec<ActionSpec> {
        let rooms = CordRooms::detached();
        let kinds = CordKinds::new(
            crate::cord_space_queries::CordKindMounts::ALL,
            std::sync::Arc::new(fuz_realtime::ConnectionRegistry::new()),
            fuz_actions::room::IceEnv::default(),
            &rooms,
        );
        cord_member_action_specs(&kinds, &rooms)
    }

    #[test]
    fn specs_declare_their_auth_and_effects() {
        let specs = test_specs();
        for spec in &specs {
            assert_eq!(spec.auth.roles, None, "{}", spec.method);
            assert!(spec.auth.needs_actor(), "{}", spec.method);
            assert_eq!(
                spec.side_effects,
                !matches!(
                    spec.method,
                    "cord_member_list" | "cord_ban_list" | "cord_former_member_list"
                ),
                "{}",
                spec.method
            );
        }
        for spec in &specs {
            let gate = match spec.method {
                "cord_member_role_set"
                | "cord_member_remove"
                | "cord_member_ban"
                | "cord_ban_list"
                | "cord_former_member_list"
                | "cord_ban_delete" => CredentialGate::SESSION_ONLY,
                _ => CredentialGate::Any,
            };
            assert_eq!(spec.auth, AuthSpec::authenticated(gate), "{}", spec.method);
        }
        let methods: Vec<&str> = specs.iter().map(|s| s.method).collect();
        assert_eq!(
            methods,
            [
                "cord_member_list",
                "cord_member_role_set",
                "cord_member_remove",
                "cord_leave",
                "cord_member_ban",
                "cord_ban_list",
                "cord_former_member_list",
                "cord_ban_delete"
            ]
        );
    }

    #[test]
    fn role_set_takes_only_cord_roles() {
        let base = json!({
            "cord_id": "11111111-1111-4111-8111-111111111111",
            "actor_id": "22222222-2222-4222-9222-222222222222",
        });
        let with_role = |role: &str| {
            let mut v = base.clone();
            v["role"] = json!(role);
            parse_strict_params::<CordMemberRoleSetInput>(v)
        };
        assert_eq!(with_role("cord_owner").unwrap().role, CordRole::Owner);
        assert_eq!(with_role("cord_member").unwrap().role, CordRole::Member);
        for role in ["admin", "keeper", "owner", ""] {
            assert!(with_role(role).is_err(), "{role}");
        }
    }

    #[test]
    fn member_json_carries_no_account_id() {
        let member = CordMember {
            actor_id: Uuid::from_u128(1),
            account_id: Uuid::from_u128(2),
            username: "amy".to_owned(),
            display_name: None,
            role: CordRole::Member,
            grants: Vec::new(),
        };
        assert_eq!(
            to_cord_member_json(&member, CordRole::Steward),
            json!({
                "actor_id": Uuid::from_u128(1),
                "username": "amy",
                "display_name": null,
                "role": "cord_steward",
            })
        );
    }

    #[test]
    fn errors_map_to_their_reasons() {
        let reason = |e| {
            member_error("m", e)
                .data
                .and_then(|d| d.get("reason").cloned())
        };
        assert_eq!(
            reason(CordMemberError::CordNotFound),
            Some(json!("cord_not_found"))
        );
        assert_eq!(
            reason(CordMemberError::Forbidden),
            Some(json!(ERROR_CORD_MEMBER_FORBIDDEN))
        );
        assert_eq!(
            reason(CordMemberError::MemberNotFound),
            Some(json!(ERROR_CORD_MEMBER_NOT_FOUND))
        );
        assert_eq!(
            reason(CordMemberError::LastOwner),
            Some(json!(ERROR_CORD_LAST_OWNER))
        );
        assert_eq!(
            reason(CordMemberError::SelfRemove),
            Some(json!(ERROR_CORD_MEMBER_REMOVE_SELF))
        );
        assert_eq!(
            reason(CordMemberError::SelfBan),
            Some(json!(ERROR_CORD_MEMBER_BAN_SELF))
        );
    }
}
