//! Cord membership over the spine's `role_grant` table: reading a cord's
//! members, and changing them (role set, remove, leave, ban, lifting a ban)
//! in one transaction each.
//!
//! A member is an actor holding a live cord-scoped role grant on the cord
//! ([`crate::roles`]): not revoked, not expired, on a live actor and a live
//! account. Soft-deleted ones keep their grants but aren't members anyone
//! sees or can target. `live_role_grant_sql` is that rule in SQL, and every
//! read of who holds a role goes through it.
//!
//! Every change starts by taking the cord's scope lock shared (the spine's
//! `query_scope_lock_shared`, keyed by the cord id, the lock its
//! `query_create_role_grant` takes on a cord-scoped grant), then locks the
//! cord's cell row ([`query_cord_lock`]), then reads the membership afresh
//! and applies the rules in [`crate::cord_authz`] to that read, not to the
//! request's role-grant snapshot. Membership changes on one cord therefore
//! run one at a time, so two owners stepping down together can't both pass
//! the last-owner check, and a caller whose demotion committed first can't
//! act on the power they lost. Invite accepts take the same lock
//! ([`crate::invite::queries`]).
//!
//! The other managing verbs (renaming the cord, minting and revoking its
//! links) hold no cord lock when they read the caller's role afresh, with a
//! plain SELECT ([`query_cord_manager_role`]): minting and revoking take
//! none, and a rename takes it only after that read, to write the cord's
//! `data` ([`crate::cord_queries::query_cord_rename`]). A demotion that
//! committed before that read is honored; one that commits while the verb
//! runs is ordered after it, as if the verb had finished first.
//!
//! Changes go through the spine's role-grant queries
//! (`query_create_role_grant`, through `query_cord_role_grant_create`, and
//! `query_revoke_role_grant`), keeping one role per (actor, cord): a role
//! change revokes every cord-role grant the member holds on the cord, then
//! creates the new one. The spine's own grant paths can't touch cord roles
//! ([`crate::roles`]), so this lock covers every writer.
//!
//! The scope lock comes first, holding no row, because a teardown of the
//! cord would take it exclusive and then revoke the cord's grants before it
//! touched the cord's row: a change that held the cord's row (or a grant's)
//! and then waited on the scope lock, inside the grant, would close a cycle
//! with it. Taken first, a change waits out a teardown in flight and then
//! finds the cord gone, and a teardown that starts later waits for the
//! change and then ends what it wrote. Remove and leave grant nothing but
//! take it too, through the same read: they hold the cord's row and then
//! lock offer and grant rows, the rows a teardown takes before it reaches
//! the cord's. Nothing in Cord takes the lock exclusive yet, so today this is
//! the order a teardown will need.
//!
//! A change that leaves its member unable to manage the cord (a remove, a
//! leave, or a role set to plain member) also ends the links they minted on
//! it ([`query_cord_invite_revoke_by_minter`]), after revoking their grants:
//! the cord's lock, then the member's account (the spine's grant revoke takes
//! it), then the links, the order accept and redeem take them.
//!
//! Remove, leave, and ban drop the actors' posts waiting for approval in the
//! cord too, right after their lists ([`query_cord_holds_drop_authors`]),
//! rows that are theirs, which a decision or a write holding a counter locks
//! only after every account it needs: the drop waits on such a write, which
//! never waits on it. A write in flight that holds after the drop's read
//! leaves a hold no read shows while its author is out, and an accept drops
//! it.
//!
//! Remove, leave, and ban also drop the actors they take out from every list
//! of the cord's spaces ([`query_cord_space_members_drop`]), after the links:
//! a list names only live members (`crate::cord_space_queries` §Who sees a
//! space), so someone who comes back through a link sees no restricted space
//! they were listed on before. The rows are theirs alone, and a change to a
//! list takes the cord's lock first, so the drop waits on no one and nobody
//! lists them meanwhile; a purge's cascade, the rows' only other writer,
//! waits at the account the revoke (or the ban's key share) already holds.
//!
//! A grant revoke also ends the pending role-grant offers it stood behind
//! (the spine's `query_revoke_role_grant`): offers of the revoked role at the
//! cord made to the member, and offers the member made that the grants they
//! keep no longer authorize, re-checked under the policy Cord mounts
//! ([`cord_offer_check`]). Each revoke reports them
//! ([`RevokedCordGrant::superseded_offers`]) for the verb to audit and
//! announce.
//!
//! Call the change functions inside a transaction; the lock is held until it
//! ends.

use deadpool_postgres::GenericClient;
use fuz_auth::role_grant_offer_queries::{
    RoleGrantOfferError, SupersededOffer, query_revoke_role_grant,
};
use fuz_auth::{
    CreateRoleGrantInput, OfferGrantorCheck, query_create_role_grant, query_scope_lock_shared,
    role_grant_live_sql,
};
use fuz_cell::CellError;
use fuz_db::{ActionDb, iso8601_timestamp_column};
use uuid::Uuid;

use crate::cord_account_lock::query_account_lock;
use crate::cord_authz::{CordRole, leaves_no_owner};
use crate::cord_ban_queries::{
    CordBan, query_cord_ban_create, query_cord_ban_delete, query_cord_ban_get,
    query_cord_ban_get_by_actor,
};
use crate::cord_hold_queries::query_cord_holds_drop_authors;
use crate::cord_queries::{CORD_CELL_KIND, CordData, CordRow};
use crate::cord_space_queries::query_cord_space_members_drop;
use crate::invite::queries::{CordInviteRevoked, query_cord_invite_revoke_by_minter};
use crate::roles::{CORD_OFFER_AUTHORIZE, CORD_ROLES, CORD_SCOPE_KIND, cord_role_registry};

/// The revoke reason `query_cord_member_role_set` records on the old grant.
pub const CORD_REVOKE_REASON_ROLE_SET: &str = "cord_member_role_set";
/// The revoke reason `query_cord_member_remove` records.
pub const CORD_REVOKE_REASON_REMOVE: &str = "cord_member_remove";
/// The revoke reason `query_cord_leave` records.
pub const CORD_REVOKE_REASON_LEAVE: &str = "cord_leave";
/// The revoke reason `query_cord_member_ban` records.
pub const CORD_REVOKE_REASON_BAN: &str = "cord_member_ban";

/// A `SELECT {select}` over the **live** role grants matching `conditions`
/// (the spine's `role_grant_live_sql`: not revoked, not expired, and held by a
/// live actor of a live account).
///
/// Every read of a grant that counts goes through it: the membership reads
/// here, the instance admins' ops list's member counts
/// ([`crate::cord_queries`]), and the
/// newcomer links' global-`admin` check
/// ([`crate::invite::redemption_queries`]) all read through it, so a
/// soft-deleted account's grants never make a member, an owner, or a minter.
/// The grant is aliased `rg`, its actor `ac`, and its account `a`.
/// `conditions` continues the `WHERE` (it's joined with `AND`) and may end
/// with `GROUP BY`, `ORDER BY`, `LIMIT`, or a locking clause.
pub(crate) fn live_role_grant_sql(select: &str, conditions: &str) -> String {
    format!(
        "SELECT {select}
         FROM role_grant rg
         JOIN actor ac ON ac.id = rg.actor_id
         JOIN account a ON a.id = ac.account_id
         WHERE {rg_live}
           AND {conditions}",
        rg_live = role_grant_live_sql("rg", "ac", "a"),
    )
}

/// [`live_role_grant_sql`] narrowed to the cord roles: `rg.scope_kind` is
/// `$1` and `rg.role` is one of `$2`, which the caller binds to
/// [`CORD_SCOPE_KIND`] and [`CORD_ROLES`], numbering its own parameters from
/// `$3`.
pub(crate) fn live_cord_grant_sql(select: &str, conditions: &str) -> String {
    live_role_grant_sql(
        select,
        &format!("rg.scope_kind = $1 AND rg.role = ANY($2::text[]) AND {conditions}"),
    )
}

/// Grant `role` on the cord `cord_id` to the actor `actor_id`, recorded as
/// granted by `granted_by`, returning the grant's id.
///
/// The one way Cord's verbs confer a cord role: a cord-scoped grant through
/// the spine's `query_create_role_grant`, with no expiry. The caller keeps
/// the one-role-per-(actor, cord) rule.
///
/// The spine's query takes the cord's scope lock shared, so a caller holding
/// any row takes that lock first (`query_scope_lock_shared` on `cord_id`),
/// as the member changes and invite accept do; cord create holds only the
/// cord row its own transaction inserted, which no other transaction can
/// see, let alone wait on.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure, including the spine's unique index
/// refusing a second grant of the same role.
pub(crate) async fn query_cord_role_grant_create<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
    role: CordRole,
    granted_by: Option<Uuid>,
) -> Result<Uuid, CellError> {
    Ok(query_create_role_grant(
        client,
        CreateRoleGrantInput {
            scope_kind: Some(CORD_SCOPE_KIND),
            scope_id: Some(cord_id),
            ..CreateRoleGrantInput::new(actor_id, role.as_str(), granted_by)
        },
    )
    .await?
    .id)
}

/// One live cord-role grant, as read from the database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CordMemberGrant {
    pub role_grant_id: Uuid,
    pub actor_id: Uuid,
    pub role: CordRole,
    pub account_id: Uuid,
    pub username: String,
    /// The actor's `name`, verbatim.
    pub actor_name: String,
}

/// A member of a cord: one actor, their role, and the grants behind it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordMember {
    pub actor_id: Uuid,
    pub account_id: Uuid,
    pub username: String,
    /// The actor's name, or `None` when it's blank (the spine's
    /// `actor_lookup` omits a blank name the same way).
    pub display_name: Option<String>,
    /// The highest role among `grants`.
    pub role: CordRole,
    /// Every active cord-role grant the actor holds on the cord: one, by the
    /// one-role rule, but a change revokes them all.
    pub grants: Vec<(Uuid, CordRole)>,
}

/// Fold grant rows into members, one per actor with their highest role,
/// ordered by role (owners first), then username, then actor id.
#[must_use]
pub(crate) fn fold_cord_members(grants: Vec<CordMemberGrant>) -> Vec<CordMember> {
    let mut members: Vec<CordMember> = Vec::new();
    for grant in grants {
        if let Some(member) = members.iter_mut().find(|m| m.actor_id == grant.actor_id) {
            member.role = member.role.min(grant.role);
            member.grants.push((grant.role_grant_id, grant.role));
            continue;
        }
        let name = grant.actor_name.trim();
        members.push(CordMember {
            actor_id: grant.actor_id,
            account_id: grant.account_id,
            username: grant.username,
            display_name: (!name.is_empty()).then(|| name.to_owned()),
            role: grant.role,
            grants: vec![(grant.role_grant_id, grant.role)],
        });
    }
    members.sort_by(|a, b| {
        a.role
            .cmp(&b.role)
            .then_with(|| a.username.cmp(&b.username))
            .then_with(|| a.actor_id.cmp(&b.actor_id))
    });
    members
}

/// How many members of `members` are owners.
#[must_use]
pub(crate) fn cord_owner_count(members: &[CordMember]) -> usize {
    members.iter().filter(|m| m.role == CordRole::Owner).count()
}

/// Lock the cord's cell row until the transaction ends, returning the cord.
///
/// `None` when no active cord has that id, or when its cell doesn't read as
/// a cord, as [`CordRow::from_cell`] decides everywhere else.
///
/// `FOR NO KEY UPDATE` serializes the cord's membership changes against
/// each other while still letting rows that reference the cell (a new
/// invite, a cell grant) be inserted alongside.
///
/// The serialization relies on READ COMMITTED, Postgres's default and the
/// level the action dispatcher's transactions run at: each statement after
/// the lock takes a fresh snapshot, so the membership read that follows a
/// wait sees what the previous holder committed. Under REPEATABLE READ the
/// transaction's snapshot would predate that commit, the post-lock read
/// would be stale, and two owners could both pass the last-owner check.
/// `cordd` enforces it at boot: it refuses to serve unless the database's
/// `default_transaction_isolation` is `read committed`
/// (the spine's `fuz_actions::server::ensure_read_committed`).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_lock<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Option<CordRow>, CellError> {
    let sql = format!(
        "SELECT id, data::text, {} FROM cell
         WHERE id = $1 AND kind = $2 AND deleted_at IS NULL
         FOR NO KEY UPDATE",
        iso8601_timestamp_column("cell", "created_at"),
    );
    let Some(row) = client.query_opt(&sql, &[&cord_id, &CORD_CELL_KIND]).await? else {
        return Ok(None);
    };
    let data: String = row.get(1);
    Ok(serde_json::from_str::<CordData>(&data)
        .ok()
        .map(|data| CordRow {
            id: row.get(0),
            name: data.name,
            approval_required: data.approval_required,
            created_at: row.get(2),
        }))
}

/// Every live cord-role grant on the cord `cord_id` ([`live_cord_grant_sql`]),
/// oldest first.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_member_grants<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Vec<CordMemberGrant>, CellError> {
    let sql = live_cord_grant_sql(
        "rg.id, rg.actor_id, rg.role, ac.account_id, a.username, ac.name",
        "rg.scope_id = $3 ORDER BY rg.created_at, rg.id",
    );
    let rows = client
        .query(&sql, &[&CORD_SCOPE_KIND, &CORD_ROLES.as_slice(), &cord_id])
        .await?;
    rows.iter()
        .map(|row| {
            let role: String = row.get(2);
            let role = CordRole::from_role(&role)
                .ok_or_else(|| CellError::Decode(format!("not a cord role: {role}")))?;
            Ok(CordMemberGrant {
                role_grant_id: row.get(0),
                actor_id: row.get(1),
                role,
                account_id: row.get(3),
                username: row.get(4),
                actor_name: row.get(5),
            })
        })
        .collect()
}

/// The actor's role in the cord `cord_id` as the database has it now (the
/// highest of their live cord grants, `live_cord_grant_sql`), or `None`
/// when they aren't in it. A plain read with no lock.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_member_role<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<CordRole>, CellError> {
    let sql = live_cord_grant_sql("rg.role", "rg.scope_id = $3 AND rg.actor_id = $4");
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &actor_id,
            ],
        )
        .await?;
    let mut highest: Option<CordRole> = None;
    for row in &rows {
        let role: String = row.get(0);
        let role = CordRole::from_role(&role)
            .ok_or_else(|| CellError::Decode(format!("not a cord role: {role}")))?;
        highest = Some(highest.map_or(role, |h| h.min(role)));
    }
    Ok(highest)
}

/// Which of the cords `cord_ids` the actor `actor_id` is a member of now.
///
/// Each a live cord cell on which the actor holds a live grant
/// (`live_cord_grant_sql`: a live actor of a live account). One read for
/// the whole list, in no promised order; an id that names no live cord, or
/// a cord the actor isn't in, is simply absent.
///
/// A plain read with no lock, the watch's read in the cords' presence
/// authorizer ([`crate::cord_sets`]): it runs inside the presence
/// registry's reserve window, under READ COMMITTED, so a removal that
/// commits before it is seen, and one that commits after it evicts the
/// watch in flight.
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_ids_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_ids: &[Uuid],
    actor_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    if cord_ids.is_empty() {
        return Ok(Vec::new());
    }
    let member = live_cord_grant_sql("1", "rg.scope_id = c.id AND rg.actor_id = $4");
    let sql = format!(
        "SELECT c.id FROM cell c
         WHERE c.id = ANY($3::uuid[]) AND c.kind = $5 AND c.deleted_at IS NULL
           AND EXISTS ({member})"
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_ids,
                &actor_id,
                &CORD_CELL_KIND,
            ],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// Read the caller's role in the cord afresh ([`query_cord_member_role`])
/// and require that it may manage the cord ([`CordRole::can_manage`]).
///
/// The gate for the managing verbs that hold no cord lock when they read the
/// role (rename, which locks the cord after it, and invite create and
/// revoke, which never do). It reads the database inside the verb's
/// transaction, never the request's role-grant snapshot, which the
/// dispatcher takes before the transaction opens.
///
/// # Errors
///
/// [`CordMemberError::CordNotFound`] when the caller isn't in the cord,
/// [`CordMemberError::Forbidden`] for a plain member, or a driver failure.
pub async fn query_cord_manager_role<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    caller_actor_id: Uuid,
) -> Result<CordRole, CordMemberError> {
    let Some(role) = query_cord_member_role(client, cord_id, caller_actor_id).await? else {
        return Err(CordMemberError::CordNotFound);
    };
    if !role.can_manage() {
        return Err(CordMemberError::Forbidden);
    }
    Ok(role)
}

/// The members of the cord `cord_id`, owners first (`fold_cord_members`).
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_members<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Vec<CordMember>, CellError> {
    Ok(fold_cord_members(
        query_cord_member_grants(client, cord_id).await?,
    ))
}

/// The most rows [`query_cord_former_members`] answers: the cord's most
/// recent leavers. The twin of `CORD_FORMER_MEMBER_FIND_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_FORMER_MEMBER_FIND_MAX: u32 = 200;

/// A former member of a cord: an actor who held a cord role on it and whose
/// account holds none now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordFormerMember {
    pub actor_id: Uuid,
    pub username: String,
    /// The actor's name, or `None` when it's blank.
    pub display_name: Option<String>,
    /// The role of their newest cord grant: what the ban verb judges a former
    /// member by.
    pub role: CordRole,
    /// When that grant ended, UTC ISO-8601, second precision.
    pub left_at: String,
}

/// The former members of the cord `cord_id`, the most recent leavers first,
/// at most `limit`: the people `cord_member_ban` can reach that the member
/// list doesn't show.
///
/// One row per live actor (of a live account) with any cord grant on the
/// cord, carrying its newest grant's role and end, the order and the role
/// `query_cord_member_ever` reads. An account with an actor still in the
/// cord is left out (the member list shows it), as is one the cord already
/// bans (the ban list does); a soft-deleted actor or account is left out
/// too, as nobody anyone sees. A plain read with no lock.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_former_members<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    limit: u32,
) -> Result<Vec<CordFormerMember>, CellError> {
    let ended = "COALESCE(rg.revoked_at, rg.expires_at)";
    let sql = format!(
        "SELECT rg.actor_id, rg.role, a.username, ac.name, {left_at}
         FROM role_grant rg
         JOIN actor ac ON ac.id = rg.actor_id AND ac.deleted_at IS NULL
         JOIN account a ON a.id = ac.account_id AND a.deleted_at IS NULL
         WHERE rg.scope_kind = $1 AND rg.role = ANY($2::text[]) AND rg.scope_id = $3
           AND NOT EXISTS (
             SELECT 1 FROM role_grant n
             WHERE n.actor_id = rg.actor_id AND n.scope_kind = $1
               AND n.role = ANY($2::text[]) AND n.scope_id = $3
               AND (n.created_at > rg.created_at
                    OR (n.created_at = rg.created_at AND n.id > rg.id)))
           -- `l`'s account is the outer `a`, already live, so the live
           -- predicate's account check holds trivially there
           AND NOT EXISTS (
             SELECT 1 FROM role_grant l
             JOIN actor lac ON lac.id = l.actor_id
             WHERE lac.account_id = a.id AND l.scope_kind = $1
               AND l.role = ANY($2::text[]) AND l.scope_id = $3 AND {l_live})
           AND NOT EXISTS (
             SELECT 1 FROM cord_ban b WHERE b.cord_id = $3 AND b.account_id = a.id)
         ORDER BY {ended} DESC, rg.actor_id
         LIMIT $4",
        left_at = iso8601_timestamp_column("", ended),
        l_live = role_grant_live_sql("l", "lac", "a"),
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &i64::from(limit),
            ],
        )
        .await?;
    rows.iter()
        .map(|row| {
            let role: String = row.get(1);
            let role = CordRole::from_role(&role)
                .ok_or_else(|| CellError::Decode(format!("not a cord role: {role}")))?;
            let name: String = row.get(3);
            let name = name.trim();
            Ok(CordFormerMember {
                actor_id: row.get(0),
                username: row.get(2),
                display_name: (!name.is_empty()).then(|| name.to_owned()),
                role,
                left_at: row.get(4),
            })
        })
        .collect()
}

/// Why a membership change was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordMemberError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// The caller's role can't make this change.
    #[error("the caller's role can't make this change")]
    Forbidden,
    /// The target isn't a member of the cord.
    #[error("the target isn't a member of the cord")]
    MemberNotFound,
    /// The caller targeted themself for removal; leaving is its own verb.
    #[error("the caller can't remove themself; they leave instead")]
    SelfRemove,
    /// The caller targeted themself, or another actor of their own account,
    /// for a ban.
    #[error("the caller can't ban themself")]
    SelfBan,
    /// The change would leave the cord with no owner.
    #[error("the cord would have no owner")]
    LastOwner,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
    /// The spine's grant revoke failed: a driver failure, or its grantor
    /// re-check failing hard (a read inside it).
    #[error("the grant revoke failed")]
    Revoke(#[source] RoleGrantOfferError),
}

/// A cord grant a change revoked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedCordGrant {
    pub role_grant_id: Uuid,
    pub role: CordRole,
    /// The pending offers the revoke ended (the spine's supersede cascade),
    /// which the verb audits and announces with this grant as their cause.
    pub superseded_offers: Vec<SupersededOffer>,
}

/// The grantor re-check a cord grant revoke runs on the revokee's outgoing
/// offers.
///
/// The offer policy Cord mounts ([`CORD_OFFER_AUTHORIZE`]) over Cord's role
/// registry, reading through `db`,
/// the request's transaction.
#[must_use]
pub fn cord_offer_check<'a>(db: &'a ActionDb<'a>) -> OfferGrantorCheck<'a> {
    OfferGrantorCheck {
        authorize: &CORD_OFFER_AUTHORIZE,
        roles: cord_role_registry(),
        db,
    }
}

/// Revoke one grant through the spine, under `check`.
async fn revoke_grant<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    role_grant_id: Uuid,
    actor_id: Uuid,
    revoked_by: Uuid,
    reason: &str,
) -> Result<Option<Vec<SupersededOffer>>, CordMemberError> {
    let result = query_revoke_role_grant(
        client,
        check,
        role_grant_id,
        actor_id,
        Some(revoked_by),
        Some(reason),
    )
    .await
    .map_err(CordMemberError::Revoke)?;
    Ok(result.map(|result| result.superseded_offers))
}

/// What a membership change did to one member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordMemberChange {
    /// The member as they were before the change.
    pub member: CordMember,
    /// The grants revoked, empty when nothing changed.
    pub revoked: Vec<RevokedCordGrant>,
    /// The grant created (its id and role), for a role change that changed
    /// something.
    pub granted: Option<(Uuid, CordRole)>,
    /// The links the member minted on the cord that the change ended, since
    /// it left them unable to manage the cord; empty otherwise.
    pub ended_links: Vec<CordInviteRevoked>,
}

impl CordMemberChange {
    /// Whether the change wrote anything.
    #[must_use]
    pub const fn changed(&self) -> bool {
        !self.revoked.is_empty() || self.granted.is_some()
    }
}

/// Take the cord's scope lock shared, lock the cord, and read its members,
/// then find the caller among them.
///
/// The scope lock before the cord's row, as the spine orders it (the module
/// doc has why); the grant a role set goes on to create re-takes it, free.
async fn lock_and_read<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    caller_actor_id: Uuid,
) -> Result<(Vec<CordMember>, CordMember), CordMemberError> {
    query_scope_lock_shared(client, cord_id)
        .await
        .map_err(CellError::Db)?;
    if query_cord_lock(client, cord_id).await?.is_none() {
        return Err(CordMemberError::CordNotFound);
    }
    let members = query_cord_members(client, cord_id).await?;
    let caller = members
        .iter()
        .find(|m| m.actor_id == caller_actor_id)
        .cloned()
        .ok_or(CordMemberError::CordNotFound)?;
    Ok((members, caller))
}

/// Revoke every cord grant `member` holds on the cord.
async fn revoke_member_grants<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    member: &CordMember,
    revoked_by: Uuid,
    reason: &str,
) -> Result<Vec<RevokedCordGrant>, CordMemberError> {
    let mut revoked = Vec::with_capacity(member.grants.len());
    for &(role_grant_id, role) in &member.grants {
        // `None` means it was already revoked; under the cord lock only a
        // cascade outside Cord's verbs could do that, and it's gone either way
        if let Some(superseded_offers) = revoke_grant(
            client,
            check,
            role_grant_id,
            member.actor_id,
            revoked_by,
            reason,
        )
        .await?
        {
            revoked.push(RevokedCordGrant {
                role_grant_id,
                role,
                superseded_offers,
            });
        }
    }
    Ok(revoked)
}

/// Set a member's role in the cord, as the caller.
///
/// Owners only. Refuses a change that would leave the cord with no owner, so
/// an owner may step down only while another owner remains. Setting the role
/// a member already has changes nothing. Otherwise revokes the member's cord
/// grants and creates the new one, all in the caller's transaction; a new role
/// that can't manage the cord also ends the links the member minted on it.
///
/// # Errors
///
/// [`CordMemberError`] naming the rule the change breaks, or a driver
/// failure.
pub async fn query_cord_member_role_set<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    cord_id: Uuid,
    caller_actor_id: Uuid,
    target_actor_id: Uuid,
    role: CordRole,
) -> Result<CordMemberChange, CordMemberError> {
    let (members, caller) = lock_and_read(client, cord_id, caller_actor_id).await?;
    if !caller.role.can_set_member_roles() {
        return Err(CordMemberError::Forbidden);
    }
    let target = members
        .iter()
        .find(|m| m.actor_id == target_actor_id)
        .cloned()
        .ok_or(CordMemberError::MemberNotFound)?;
    if target.role == role && target.grants.len() == 1 {
        return Ok(CordMemberChange {
            member: target,
            revoked: Vec::new(),
            granted: None,
            ended_links: Vec::new(),
        });
    }
    if leaves_no_owner(cord_owner_count(&members), target.role, Some(role)) {
        return Err(CordMemberError::LastOwner);
    }
    let revoked = revoke_member_grants(
        client,
        check,
        &target,
        caller_actor_id,
        CORD_REVOKE_REASON_ROLE_SET,
    )
    .await?;
    let role_grant_id = query_cord_role_grant_create(
        client,
        cord_id,
        target.actor_id,
        role,
        Some(caller_actor_id),
    )
    .await?;
    let ended_links = if role.can_manage() {
        Vec::new()
    } else {
        query_cord_invite_revoke_by_minter(client, cord_id, target.actor_id).await?
    };
    Ok(CordMemberChange {
        member: target,
        revoked,
        granted: Some((role_grant_id, role)),
        ended_links,
    })
}

/// Remove a member from the cord, as the caller.
///
/// An owner removes anyone else, a steward removes plain members, and a
/// member removes no one ([`CordRole::can_remove`]); the last owner can't be
/// removed. Nobody removes themself, whatever their role: that's
/// [`query_cord_leave`], so the revoke reason says what happened. Ends the
/// links the member minted on the cord.
///
/// # Errors
///
/// [`CordMemberError`] naming the rule the removal breaks, or a driver
/// failure.
pub async fn query_cord_member_remove<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    cord_id: Uuid,
    caller_actor_id: Uuid,
    target_actor_id: Uuid,
) -> Result<CordMemberChange, CordMemberError> {
    let (members, caller) = lock_and_read(client, cord_id, caller_actor_id).await?;
    if target_actor_id == caller_actor_id {
        return Err(CordMemberError::SelfRemove);
    }
    if !caller.role.can_manage() {
        return Err(CordMemberError::Forbidden);
    }
    let target = members
        .iter()
        .find(|m| m.actor_id == target_actor_id)
        .cloned()
        .ok_or(CordMemberError::MemberNotFound)?;
    if !caller.role.can_remove(target.role) {
        return Err(CordMemberError::Forbidden);
    }
    if leaves_no_owner(cord_owner_count(&members), target.role, None) {
        return Err(CordMemberError::LastOwner);
    }
    let revoked = revoke_member_grants(
        client,
        check,
        &target,
        caller_actor_id,
        CORD_REVOKE_REASON_REMOVE,
    )
    .await?;
    let ended_links = query_cord_invite_revoke_by_minter(client, cord_id, target.actor_id).await?;
    query_cord_space_members_drop(client, cord_id, &[target.actor_id]).await?;
    query_cord_holds_drop_authors(client, cord_id, &[target.actor_id]).await?;
    Ok(CordMemberChange {
        member: target,
        revoked,
        granted: None,
        ended_links,
    })
}

/// Leave the cord. Any member may, except its last owner. Ends the links
/// they minted on the cord.
///
/// # Errors
///
/// [`CordMemberError::LastOwner`] for the last owner,
/// [`CordMemberError::CordNotFound`] when the caller isn't in the cord, or a
/// driver failure.
pub async fn query_cord_leave<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    cord_id: Uuid,
    caller_actor_id: Uuid,
) -> Result<CordMemberChange, CordMemberError> {
    let (members, caller) = lock_and_read(client, cord_id, caller_actor_id).await?;
    if leaves_no_owner(cord_owner_count(&members), caller.role, None) {
        return Err(CordMemberError::LastOwner);
    }
    let revoked = revoke_member_grants(
        client,
        check,
        &caller,
        caller_actor_id,
        CORD_REVOKE_REASON_LEAVE,
    )
    .await?;
    let ended_links = query_cord_invite_revoke_by_minter(client, cord_id, caller_actor_id).await?;
    query_cord_space_members_drop(client, cord_id, &[caller_actor_id]).await?;
    query_cord_holds_drop_authors(client, cord_id, &[caller_actor_id]).await?;
    Ok(CordMemberChange {
        member: caller,
        revoked,
        granted: None,
        ended_links,
    })
}

/// What a ban did: the member changes it made (one per actor of the banned
/// account still in the cord, none for a former member), and the ban.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordMemberBan {
    /// The removals, each with the grants it revoked and the links it ended.
    pub removed: Vec<CordMemberChange>,
    /// The cord grants the ban revoked from the account's actors that aren't
    /// live members (a soft-deleted actor, or one of a soft-deleted
    /// account), which an undelete would otherwise bring back.
    pub dormant: Vec<CordDormantRevoke>,
    /// The ban as it now stands.
    pub ban: CordBan,
    /// Whether this call wrote the ban; `false` when it already stood.
    pub created: bool,
}

/// An unrevoked cord grant of an actor who isn't a live member (tombstoned,
/// or of a tombstoned account) that a ban revoked, and the links that
/// actor minted on the cord that it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordDormantRevoke {
    pub actor_id: Uuid,
    pub revoked: RevokedCordGrant,
    pub ended_links: Vec<CordInviteRevoked>,
}

/// One cord grant (any state) of an actor of an account, newest first per
/// actor: what a ban judges and revokes.
struct AccountCordGrant {
    role_grant_id: Uuid,
    actor_id: Uuid,
    role: CordRole,
    revoked: bool,
}

/// Every cord grant on the cord `cord_id` held by any actor of the account
/// `account_id`, tombstoned actors and a tombstoned account included, live,
/// revoked, or expired, ordered by actor and then newest first.
async fn query_cord_account_grants<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    account_id: Uuid,
) -> Result<Vec<AccountCordGrant>, CellError> {
    let rows = client
        .query(
            "SELECT rg.id, rg.actor_id, rg.role, rg.revoked_at IS NOT NULL
             FROM role_grant rg
             JOIN actor ac ON ac.id = rg.actor_id
             WHERE ac.account_id = $1 AND rg.scope_kind = $2 AND rg.scope_id = $3
               AND rg.role = ANY($4::text[])
             ORDER BY rg.actor_id, rg.created_at DESC, rg.id DESC",
            &[
                &account_id,
                &CORD_SCOPE_KIND,
                &cord_id,
                &CORD_ROLES.as_slice(),
            ],
        )
        .await?;
    rows.iter()
        .map(|row| {
            let role: String = row.get(2);
            let role = CordRole::from_role(&role)
                .ok_or_else(|| CellError::Decode(format!("not a cord role: {role}")))?;
            Ok(AccountCordGrant {
                role_grant_id: row.get(0),
                actor_id: row.get(1),
                role,
                revoked: row.get(3),
            })
        })
        .collect()
}

/// The actor `actor_id`'s account and the cord role they last held on the
/// cord `cord_id` (their newest cord grant, live, revoked, or expired), if
/// they have ever held one, else `None`.
///
/// The ban verb's reach: the cord's current and former members, so leaving
/// first can't dodge a ban, and nobody the cord has never seen, so the verb
/// tells a manager nothing about the instance's other accounts. The role is
/// what remove's tiers judge a former member by, and a moderated delete
/// judges a former author by (`query_cord_may_moderate`).
pub(crate) async fn query_cord_member_ever<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<(Uuid, CordRole)>, CellError> {
    let Some(row) = client
        .query_opt(
            "SELECT ac.account_id, rg.role FROM actor ac
             JOIN role_grant rg ON rg.actor_id = ac.id
             WHERE ac.id = $1 AND rg.scope_kind = $2 AND rg.scope_id = $3
               AND rg.role = ANY($4::text[])
             ORDER BY rg.created_at DESC, rg.id DESC
             LIMIT 1",
            &[
                &actor_id,
                &CORD_SCOPE_KIND,
                &cord_id,
                &CORD_ROLES.as_slice(),
            ],
        )
        .await?
    else {
        return Ok(None);
    };
    let role: String = row.get(1);
    let role = CordRole::from_role(&role)
        .ok_or_else(|| CellError::Decode(format!("not a cord role: {role}")))?;
    Ok(Some((row.get(0), role)))
}

/// Whether an actor holding `role` in the cord `cord_id` may take down
/// what someone else, the actor `author_id`, wrote there: by remove's tiers
/// against the author's live role, else against the role of the author's
/// newest cord grant (a former member, or a soft-deleted actor or account,
/// judged as a ban judges them), and by any owner or steward once the author
/// is purged, their grants gone with them. Plain reads with no lock (a chat
/// delete's, `crate::cord_chat_queries` §Locks).
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub(crate) async fn query_cord_may_moderate<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    author_id: Option<Uuid>,
    role: CordRole,
) -> Result<bool, CellError> {
    let Some(author_id) = author_id else {
        return Ok(role.can_manage());
    };
    let author_role = match query_cord_member_role(client, cord_id, author_id).await? {
        Some(live) => Some(live),
        None => query_cord_member_ever(client, cord_id, author_id)
            .await?
            .map(|(_, last)| last),
    };
    // an author with no grant here is purged: whoever wrote in the cord held
    // one, and nothing else deletes it
    Ok(author_role.map_or_else(|| role.can_manage(), |author| role.can_remove(author)))
}

/// Ban the account of the actor `target_actor_id` from the cord, as the
/// caller, removing every actor of that account still in it.
///
/// Owners and stewards ban. The target must be a current or former member
/// (any cord grant on this cord, live or revoked), else
/// [`CordMemberError::MemberNotFound`], as for remove. Remove's tiers
/// ([`CordRole::can_remove`]) hold against every actor of the account still
/// in the cord, and against a former member's last-held role, so a steward
/// bans only plain members, current or former. Each of the account's actors
/// still in the cord is removed (and the cord keeps an owner), its grants
/// revoked with the reason [`CORD_REVOKE_REASON_BAN`] and its links on the
/// cord ended ([`query_cord_invite_revoke_by_minter`]); then the ban is
/// written, keyed by account, with the caller's role as `banned_as`.
///
/// It reads past live membership too: every cord grant any actor of the
/// account holds or has held on the cord, a soft-deleted actor's or
/// account's included. Remove's tiers hold against each actor's newest
/// grant (so a steward bans no account that has, or last had, a steward or
/// owner actor), and every one still unrevoked is revoked, so undeleting
/// the account or an actor brings nobody back. The last-owner rule counts
/// live members only. A former
/// member is banned without a removal. Banning an account already banned
/// keeps the first ban (removing any of its actors that got back in some
/// other way). Nobody bans themself, or another actor of their own account.
///
/// The account's row is key-share-locked once it's resolved, before any
/// revoke: a purge of the account takes it `FOR UPDATE` and then cascades
/// into the grants and bans this writes, so the purge is waited out (and the
/// ban then finds no account) or waits for the ban, never interleaving.
///
/// Under the cord's scope lock and row lock, as the other member changes:
/// an accept of the cord, which reads the ban under the same lock, either
/// commits first (and is removed here) or waits and is refused.
///
/// # Errors
///
/// [`CordMemberError`] naming the rule the ban breaks, or a driver failure.
pub async fn query_cord_member_ban<C: GenericClient + ?Sized>(
    client: &C,
    check: &OfferGrantorCheck<'_>,
    cord_id: Uuid,
    caller_actor_id: Uuid,
    target_actor_id: Uuid,
) -> Result<CordMemberBan, CordMemberError> {
    let (members, caller) = lock_and_read(client, cord_id, caller_actor_id).await?;
    if target_actor_id == caller_actor_id {
        return Err(CordMemberError::SelfBan);
    }
    if !caller.role.can_manage() {
        return Err(CordMemberError::Forbidden);
    }
    let Some((account_id, last_role)) =
        query_cord_member_ever(client, cord_id, target_actor_id).await?
    else {
        return Err(CordMemberError::MemberNotFound);
    };
    if account_id == caller.account_id {
        return Err(CordMemberError::SelfBan);
    }
    if !query_account_lock(client, account_id)
        .await
        .map_err(CellError::Db)?
    {
        return Err(CordMemberError::MemberNotFound);
    }
    let targets: Vec<&CordMember> = members
        .iter()
        .filter(|m| m.account_id == account_id)
        .collect();
    // remove's tiers, account-wide: each live actor's role, and each actor's
    // newest cord grant (the role it holds or last held, tombstoned or not)
    let grants = query_cord_account_grants(client, cord_id, account_id).await?;
    let mut last_roles: Vec<CordRole> = vec![last_role];
    let mut seen: Option<Uuid> = None;
    for grant in &grants {
        if seen != Some(grant.actor_id) {
            seen = Some(grant.actor_id);
            last_roles.push(grant.role);
        }
    }
    if targets.iter().any(|t| !caller.role.can_remove(t.role))
        || last_roles.iter().any(|role| !caller.role.can_remove(*role))
    {
        return Err(CordMemberError::Forbidden);
    }
    let owners = cord_owner_count(&members);
    let owners_removed = targets.iter().filter(|t| t.role == CordRole::Owner).count();
    if owners > 0 && owners_removed >= owners {
        return Err(CordMemberError::LastOwner);
    }
    let mut removed = Vec::with_capacity(targets.len());
    for target in targets {
        let revoked = revoke_member_grants(
            client,
            check,
            target,
            caller_actor_id,
            CORD_REVOKE_REASON_BAN,
        )
        .await?;
        let ended_links =
            query_cord_invite_revoke_by_minter(client, cord_id, target.actor_id).await?;
        removed.push(CordMemberChange {
            member: target.clone(),
            revoked,
            granted: None,
            ended_links,
        });
    }
    // what live membership doesn't show: an unrevoked grant of a tombstoned
    // actor or account, which an undelete would bring back
    let mut dormant = Vec::new();
    let mut dormant_actors: Vec<Uuid> = Vec::new();
    for grant in grants.iter().filter(|g| !g.revoked) {
        if removed.iter().any(|c| {
            c.revoked
                .iter()
                .any(|r| r.role_grant_id == grant.role_grant_id)
        }) {
            continue;
        }
        let Some(superseded_offers) = revoke_grant(
            client,
            check,
            grant.role_grant_id,
            grant.actor_id,
            caller_actor_id,
            CORD_REVOKE_REASON_BAN,
        )
        .await?
        else {
            continue;
        };
        let ended_links = if dormant_actors.contains(&grant.actor_id) {
            Vec::new()
        } else {
            dormant_actors.push(grant.actor_id);
            query_cord_invite_revoke_by_minter(client, cord_id, grant.actor_id).await?
        };
        dormant.push(CordDormantRevoke {
            actor_id: grant.actor_id,
            revoked: RevokedCordGrant {
                role_grant_id: grant.role_grant_id,
                role: grant.role,
                superseded_offers,
            },
            ended_links,
        });
    }
    // the spaces' lists name none of the account's actors any more
    let dropped: Vec<Uuid> = std::iter::once(target_actor_id)
        .chain(removed.iter().map(|change| change.member.actor_id))
        .chain(grants.iter().map(|grant| grant.actor_id))
        .collect();
    query_cord_space_members_drop(client, cord_id, &dropped).await?;
    query_cord_holds_drop_authors(client, cord_id, &dropped).await?;
    let created = query_cord_ban_create(
        client,
        cord_id,
        account_id,
        target_actor_id,
        caller_actor_id,
        caller.role,
    )
    .await?;
    let ban = query_cord_ban_get(client, cord_id, account_id)
        .await?
        .ok_or_else(|| CellError::Decode("the ban just written is gone".to_owned()))?;
    Ok(CordMemberBan {
        removed,
        dormant,
        ban,
        created,
    })
}

/// Lift the ban that names the actor `actor_id`, or covers their account,
/// from the cord, as the caller; returns whether a ban was lifted.
///
/// Owners and stewards unban, at the role the ban was made at or above: an
/// owner lifts any ban, a steward only a ban a steward made. Unbanning grants
/// nothing: the person comes back only through a link. Under the cord's
/// locks, as a ban.
///
/// # Errors
///
/// [`CordMemberError::CordNotFound`] outside the cord,
/// [`CordMemberError::Forbidden`] for a plain member or a steward lifting an
/// owner's ban, or a driver failure.
pub async fn query_cord_ban_lift<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    caller_actor_id: Uuid,
    actor_id: Uuid,
) -> Result<bool, CordMemberError> {
    let (_, caller) = lock_and_read(client, cord_id, caller_actor_id).await?;
    if !caller.role.can_manage() {
        return Err(CordMemberError::Forbidden);
    }
    let Some(ban) = query_cord_ban_get_by_actor(client, cord_id, actor_id).await? else {
        return Ok(false);
    };
    // roles order owner first, so a lower role compares greater
    if caller.role > ban.banned_as {
        return Err(CordMemberError::Forbidden);
    }
    Ok(query_cord_ban_delete(client, cord_id, actor_id).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(n: u128, actor: u128, role: CordRole, username: &str, name: &str) -> CordMemberGrant {
        CordMemberGrant {
            role_grant_id: Uuid::from_u128(n),
            actor_id: Uuid::from_u128(actor),
            role,
            account_id: Uuid::from_u128(actor + 1000),
            username: username.to_owned(),
            actor_name: name.to_owned(),
        }
    }

    #[test]
    fn members_fold_to_one_per_actor_with_the_highest_role() {
        let members = fold_cord_members(vec![
            grant(1, 10, CordRole::Member, "zed", "Zed"),
            grant(2, 20, CordRole::Member, "amy", "  "),
            grant(3, 10, CordRole::Owner, "zed", "Zed"),
            grant(4, 30, CordRole::Steward, "bea", "Bea"),
        ]);
        let summary: Vec<(&str, CordRole, Option<&str>, usize)> = members
            .iter()
            .map(|m| {
                (
                    m.username.as_str(),
                    m.role,
                    m.display_name.as_deref(),
                    m.grants.len(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                ("zed", CordRole::Owner, Some("Zed"), 2),
                ("bea", CordRole::Steward, Some("Bea"), 1),
                ("amy", CordRole::Member, None, 1),
            ]
        );
        assert_eq!(cord_owner_count(&members), 1);
    }

    #[test]
    fn members_of_one_role_sort_by_username() {
        let members = fold_cord_members(vec![
            grant(1, 1, CordRole::Member, "cat", "c"),
            grant(2, 2, CordRole::Member, "ann", "a"),
            grant(3, 3, CordRole::Owner, "bob", "b"),
            grant(4, 4, CordRole::Owner, "abe", "a"),
        ]);
        let names: Vec<&str> = members.iter().map(|m| m.username.as_str()).collect();
        assert_eq!(names, ["abe", "bob", "ann", "cat"]);
        assert_eq!(cord_owner_count(&members), 2);
    }

    #[test]
    fn a_change_that_wrote_nothing_is_unchanged() {
        let member = fold_cord_members(vec![grant(1, 1, CordRole::Member, "a", "a")])
            .pop()
            .unwrap();
        let unchanged = CordMemberChange {
            member: member.clone(),
            revoked: Vec::new(),
            granted: None,
            ended_links: Vec::new(),
        };
        assert!(!unchanged.changed());
        let removed = CordMemberChange {
            member,
            revoked: vec![RevokedCordGrant {
                role_grant_id: Uuid::from_u128(1),
                role: CordRole::Member,
                superseded_offers: Vec::new(),
            }],
            granted: None,
            ended_links: Vec::new(),
        };
        assert!(removed.changed());
    }
}
