//! Queries for a cord's spaces, over the spine's `cell` and `cell_grant`
//! tables.
//!
//! A space is a `cell` row with `kind = 'space'`, a child of its cord's cell
//! (`parent_id` and `root_id` both the cord), private, and born with
//! `created_by = NULL` like the cord itself, so role grants are its only
//! authority. Its fields live in the cell's `data` ([`CordSpaceData`]): the
//! space's own kind ([`CordSpaceKind`]) and its name. One cell kind for every
//! space keeps a cord's spaces one query away whatever their kind.
//!
//! The cord's three role-shaped `cell_grant` rows are stamped on each space
//! too, scoped to the cord ([`crate::cord_queries::CORD_STAMPED_GRANTS`]), so
//! the spine's view checks admit exactly the cord's members, as they do for
//! the cord. As for the cord, the grants don't open the spine's edit paths
//! (the spine's edit level treats a `created_by = NULL` cell as admin-only), so a
//! space changes only through Cord's space verbs.
//!
//! **Who sees a space.** A space is open to everyone in its cord, or
//! restricted (`restricted` in its `data`): then it's seen by the members
//! listed on it (`cord_space_member` rows, one per actor) and by the cord's
//! owners and stewards, always. A restricted space with nobody listed is its
//! managers' alone. [`cord_space_visible_sql`] is that rule in SQL, the one
//! predicate every read of a space for a member goes through: the space list
//! ([`query_cord_spaces`]), one space ([`query_cord_space_get`], the chat
//! gates' read), a line's authorizer ([`query_cord_line_cord_for_member`]),
//! a space's viewers ([`query_cord_space_viewers`]), and the members a chat
//! message may mention. Someone who can't see a space reads it as missing,
//! as a deleted one reads. A restricted space carries no member viewer grant
//! (the stamped `cord_member` one is dropped when it's restricted and stamped
//! again when it opens), so the spine's view checks admit only its managers;
//! its listed members reach it only through Cord's verbs. The list is kept
//! when a space opens, the managers' draft for restricting it again.
//!
//! Only a live member of the cord is listed: a list names actors, any role
//! (a listed steward keeps seeing the space after a demotion), and remove,
//! leave, and ban drop the actor's rows in their transaction
//! ([`query_cord_space_members_drop`]); a purge takes them with the actor. A
//! listed actor who is soft-deleted keeps the row, which no read admits or
//! shows (every reader, and everyone a list answers, is a live member
//! first). It can't be taken off by name, since the list verbs name live
//! members only, and it admits the actor again if they're undeleted, as
//! their grants do.
//!
//! Every managing write reads the caller's role afresh in its transaction
//! ([`query_cord_member_role`]), never the request's snapshot:
//!
//! - **Create** locks the cord's row ([`query_cord_lock`]), reads the role,
//!   counts the cord's live spaces, then inserts. The lock makes the count
//!   exact: two creates on one cord run one at a time, so the cord never
//!   holds more than [`CORD_SPACE_COUNT_MAX`]. It takes the cord lock and no
//!   other, so it sits beside the membership changes in the lock order
//!   (the cord, then the minter's account, then the link, then the
//!   redemption) without adding a step to it. Since
//!   membership changes take the same lock, a demotion that commits first is
//!   honored.
//! - **Rename and delete** take no cord lock. They read the role with a
//!   plain SELECT, then lock the space's own row, so they add no edge to the
//!   lock order either. A demotion that commits before that read is honored;
//!   one that commits while the verb runs is ordered after it.
//! - **A visibility change** (restricting or opening a space, adding to or
//!   removing from its list) takes the cord's lock first, as create does,
//!   then reads the role, then reads the listed actors' membership with no
//!   lock and locks their accounts `FOR KEY SHARE` in id order, then locks
//!   the space's row ([`query_cord_space_lock_for_visibility`]); the caller
//!   then locks the space's audience (a chat or forum space's counter, through
//!   `crate::cord_kinds::CordKinds::lock_space_audience`) before it writes.
//!   The cord's lock orders it against the membership changes (a member
//!   removed, banned, or demoted while being listed is seen one way or the
//!   other, never half), and so against each other. The accounts come
//!   before the space's row and the counter, so it never waits on an account
//!   holding either: a purge of a listed member is waited out (and the
//!   member is then gone, `CordSpaceError::MemberNotFound`) or waits for the
//!   change, its cascade then taking the new row. `FOR KEY SHARE` meets only
//!   a purge. A purge never writes the cord's row, a space's, or a counter,
//!   so holding them while waiting on an account closes no cycle. Nor does
//!   waiting at the counter: a kind's write there has locked accounts only
//!   `FOR KEY SHARE`, as the change does, and facts, which the change never
//!   locks.
//!
//! A space names no actor, as its cord doesn't: `created_by` and
//! `updated_by` stay `NULL` through create, rename, and delete. The audit
//! events are the record of who made each change, so no purge reaches the
//! row.
//!
//! A space is addressed with its cord's id. One that isn't a live space
//! under that cord reads as missing ([`CordSpaceError::SpaceNotFound`]), but
//! only for someone in the cord: anyone outside it gets
//! [`CordSpaceError::CordNotFound`] first, before any space is looked up. A
//! space of a kind the binary doesn't mount ([`CordKindMounts`]) reads as
//! missing too, wherever it's listed or named.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_auth::role_grant_live_sql;
use fuz_cell::cell_grant_queries::{
    query_cell_grant_create, query_cell_grant_delete, query_cell_grant_find_for_cell,
};
use fuz_cell::cell_grant_schema::CellGrantPrincipalInput;
use fuz_cell::cell_queries::{
    CellCreateQueryInput, query_cell_create, query_cell_delete, query_cell_update,
};
use fuz_cell::{CellError, CellVisibility};
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::cord_account_lock::query_accounts_lock;
use crate::cord_approval::{
    CordApprovalError, CordSpaceApproval, CordSwitchChange, require_cord_owner,
};
use crate::cord_member_queries::{live_cord_grant_sql, query_cord_lock, query_cord_member_role};
use crate::cord_queries::{
    CORD_CELL_KIND, CORD_STAMPED_GRANTS, CordNameError, validate_name_under_cord_rules,
};
use crate::migrations::{CORD_CHAT_SCHEMA, CORD_FORUM_SCHEMA, CordKindSchema};
use crate::roles::{CORD_MEMBER, CORD_OWNER, CORD_ROLES, CORD_SCOPE_KIND, CORD_STEWARD};

/// The `cell.kind` of a space.
pub const CORD_SPACE_CELL_KIND: &str = "space";

/// The longest space name, in characters. The TS twin is
/// `CORD_SPACE_NAME_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_SPACE_NAME_LENGTH_MAX: usize = 100;

/// The most live spaces a cord may hold. The TS twin is
/// `CORD_SPACE_COUNT_MAX` in `cord_action_specs.ts`.
pub const CORD_SPACE_COUNT_MAX: usize = 50;

/// The most actors one `cord_space_create`, `cord_space_member_add`, or
/// `cord_space_member_remove` names. The TS twin is
/// `CORD_SPACE_MEMBER_IDS_MAX` in `cord_action_specs.ts`.
pub const CORD_SPACE_MEMBER_IDS_MAX: usize = 100;

/// `cord_space_member`'s columns: who a restricted space is open to, beside
/// its managers (module doc).
pub const CORD_SPACE_MEMBER_COLUMNS: [&str; 3] = ["space_id", "actor_id", "created_at"];

/// The `cell` columns a space read projects, a subset of `fuz_cell`'s
/// `CELL_COLUMNS` (a unit test pins it), decoded by name ([`col!`]).
const CORD_SPACE_CELL_COLUMNS: [&str; 4] = ["id", "parent_id", "data", "created_at"];

/// What a space is. A closed set; each kind is its own thing to be in, and
/// new ones are additive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CordSpaceKind {
    /// A live room: voice, video, screenshare, and text that isn't kept.
    Line,
    /// Messages kept in order, read and written by the members who see the
    /// space ([`crate::cord_chat_queries`]).
    Chat,
    /// For threads of posts, each thread a tree of replies below its opening
    /// post ([`crate::cord_forum_queries`]).
    Forum,
}

/// Which space kinds a binary mounts: one field per [`CordSpaceKind`], so a
/// new kind is a new field that every binary spelling out its mounts must
/// name.
///
/// On the wire an unmounted kind is a kind that doesn't exist:
/// `cord_space_create` refuses it as unknown, and a space of it reads as no
/// space at all, left out of a list and `cord_space_not_found` to a verb
/// that names it, as a kind this build doesn't know reads
/// (`decode_space_row`). Its rows stay, and count toward the cord's
/// [`CORD_SPACE_COUNT_MAX`]: the cap bounds what the cord holds, so mounting
/// the kind again never finds a cord over it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordKindMounts {
    /// Lines, and the room verbs they run on.
    pub line: bool,
    /// Chat spaces, their messages' tables, and the chat verbs.
    pub chat: bool,
    /// Forum spaces, their threads' and posts' tables, and the forum verbs.
    pub forum: bool,
}

impl CordKindMounts {
    /// Every kind, as `cordd` mounts them.
    pub const ALL: Self = Self {
        line: true,
        chat: true,
        forum: true,
    };

    /// Whether `kind` is mounted.
    #[must_use]
    pub const fn is_mounted(self, kind: CordSpaceKind) -> bool {
        match kind {
            CordSpaceKind::Line => self.line,
            CordSpaceKind::Chat => self.chat,
            CordSpaceKind::Forum => self.forum,
        }
    }

    /// The mounted kinds' own tables, which migrate and which `/ready` expects
    /// only while their kind is mounted
    /// ([`crate::migrations`] §Kind namespaces): chat's
    /// ([`CORD_CHAT_SCHEMA`]) and the forum's ([`CORD_FORUM_SCHEMA`]). Lines
    /// have none: their rooms live in memory.
    #[must_use]
    pub fn schemas(self) -> Vec<CordKindSchema> {
        let Self {
            line: _,
            chat,
            forum,
        } = self;
        let mut schemas = Vec::new();
        if chat {
            schemas.push(CORD_CHAT_SCHEMA);
        }
        if forum {
            schemas.push(CORD_FORUM_SCHEMA);
        }
        schemas
    }
}

/// The space's fields in its cell's `data`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CordSpaceData {
    pub kind: CordSpaceKind,
    pub name: String,
    /// Whether only its listed members and the cord's managers see it
    /// (module doc); absent reads as open.
    #[serde(default)]
    pub restricted: bool,
    /// Its approval switch ([`crate::cord_approval`]): follow the cord's, or
    /// always wait. Absent reads as following the cord, and a value this
    /// build doesn't know as always waiting
    /// ([`CordSpaceApproval::from_stored`]).
    #[serde(default, deserialize_with = "deserialize_space_approval")]
    pub approval: CordSpaceApproval,
}

/// Read a stored space switch as [`CordSpaceApproval::from_stored`] does, so
/// a value this build doesn't know closes the space rather than hiding it.
fn deserialize_space_approval<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<CordSpaceApproval, D::Error> {
    let stored: Option<String> = Option::deserialize(deserializer)?;
    Ok(CordSpaceApproval::from_stored(stored.as_deref()))
}

/// Who a new space is open to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CordSpaceAudience {
    /// Everyone in the cord.
    Everyone,
    /// The cord's owners and stewards, and these actors, live members of
    /// the cord (at most [`CORD_SPACE_MEMBER_IDS_MAX`], each once).
    Restricted(Vec<Uuid>),
}

/// Validate and normalize a space name: the cord name rules
/// (`validate_name_under_cord_rules`), at most
/// [`CORD_SPACE_NAME_LENGTH_MAX`] characters.
///
/// # Errors
///
/// [`CordNameError`] naming the first rule the name breaks.
pub fn validate_cord_space_name(name: &str) -> Result<String, CordNameError> {
    validate_name_under_cord_rules(name, CORD_SPACE_NAME_LENGTH_MAX)
}

/// A space, read from its cell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordSpaceRow {
    pub id: Uuid,
    pub cord_id: Uuid,
    pub kind: CordSpaceKind,
    pub name: String,
    /// Whether only its listed members and the cord's managers see it.
    pub restricted: bool,
    /// Its approval switch ([`CordSpaceData::approval`]).
    pub approval: CordSpaceApproval,
    /// UTC ISO-8601, second precision.
    pub created_at: String,
}

/// Why a space verb was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordSpaceError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// The caller is a plain member, who may not manage spaces.
    #[error("only the cord's owner or stewards manage its spaces")]
    Forbidden,
    /// No live space under the cord has that id.
    #[error("no such space in the cord")]
    SpaceNotFound,
    /// The cord already holds [`CORD_SPACE_COUNT_MAX`] live spaces.
    #[error("the cord holds as many spaces as it may")]
    LimitReached,
    /// An actor named for a space's list isn't a live member of the cord.
    #[error("no such member of the cord")]
    MemberNotFound,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

/// Read the caller's role in the cord afresh ([`query_cord_member_role`])
/// and require that it may manage the cord's spaces: `CordNotFound` outside
/// the cord, `Forbidden` for a plain member.
async fn require_space_manager<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    caller_actor_id: Uuid,
) -> Result<(), CordSpaceError> {
    match query_cord_member_role(client, cord_id, caller_actor_id).await? {
        None => Err(CordSpaceError::CordNotFound),
        Some(role) if !role.can_manage() => Err(CordSpaceError::Forbidden),
        Some(_) => Ok(()),
    }
}

/// The [`CORD_SPACE_CELL_COLUMNS`] projection over the cell aliased `alias`.
fn space_columns(alias: &str) -> String {
    let timestamps = iso8601_timestamp_expr(&CORD_SPACE_CELL_COLUMNS, &["created_at"], alias);
    qualify_columns(&CORD_SPACE_CELL_COLUMNS, alias, |c| match c {
        "data" => Some(format!("{alias}.data::text")),
        _ => timestamps(c),
    })
}

/// Decode a [`space_columns`] row; `None` when its `data` doesn't parse as
/// [`CordSpaceData`] (a kind this build doesn't know), so it reads as no
/// space at all.
fn decode_space_row(row: &Row) -> Result<Option<CordSpaceRow>, CellError> {
    let cord_id: Option<Uuid> = row.get(col!(CORD_SPACE_CELL_COLUMNS, "parent_id"));
    let cord_id =
        cord_id.ok_or_else(|| CellError::Decode("a space cell has no parent".to_owned()))?;
    let data: String = row.get(col!(CORD_SPACE_CELL_COLUMNS, "data"));
    let Ok(data) = serde_json::from_str::<CordSpaceData>(&data) else {
        return Ok(None);
    };
    Ok(Some(CordSpaceRow {
        id: row.get(col!(CORD_SPACE_CELL_COLUMNS, "id")),
        cord_id,
        kind: data.kind,
        name: data.name,
        restricted: data.restricted,
        approval: data.approval,
        created_at: row.get(col!(CORD_SPACE_CELL_COLUMNS, "created_at")),
    }))
}

/// Whether the actor `actor` may see the space `space`: the one visibility
/// predicate (module doc §Who sees a space).
///
/// Over `cell` aliased `space` and an actor id expression (`$3`, or a
/// column such as `rg.actor_id`); every read of a space for a member goes
/// through it.
///
/// Open, or `actor` listed on it, or `actor` a live owner or steward of the
/// space's cord. It reads no membership beyond the managers' arm: every
/// caller has already required `actor` to be a live member of the cord, or
/// reads only live members, so a listed former or soft-deleted actor's row
/// admits no one. Its own aliases are prefixed `vis_`.
#[must_use]
pub fn cord_space_visible_sql(space: &str, actor: &str) -> String {
    format!(
        "(NOT COALESCE(({space}.data->>'restricted')::boolean, false)
          OR EXISTS (SELECT 1 FROM cord_space_member vis_m
                     WHERE vis_m.space_id = {space}.id AND vis_m.actor_id = {actor})
          OR EXISTS (SELECT 1 FROM role_grant vis_rg
                     JOIN actor vis_ac ON vis_ac.id = vis_rg.actor_id
                     JOIN account vis_a ON vis_a.id = vis_ac.account_id
                     WHERE {live}
                       AND vis_rg.scope_kind = '{CORD_SCOPE_KIND}'
                       AND vis_rg.scope_id = {space}.parent_id
                       AND vis_rg.actor_id = {actor}
                       AND vis_rg.role IN ('{CORD_OWNER}', '{CORD_STEWARD}')))",
        live = role_grant_live_sql("vis_rg", "vis_ac", "vis_a"),
    )
}

/// The `WHERE` that picks out a cord's live spaces, over `cell` as `c`:
/// the cord is `$1`, the space kind `$2`. `root_id` reaches the spine's
/// governing-root index; `parent_id` keeps it to the cord's direct
/// children.
pub(crate) const LIVE_SPACES_OF_CORD: &str = "c.root_id = $1 AND c.parent_id = $1 AND c.kind = $2
           AND c.deleted_at IS NULL";

/// The cord's live spaces of a kind in `mounts` that the actor `viewer_id`
/// may see ([`cord_space_visible_sql`]).
///
/// Oldest first (`created_at`, then id). Reads no membership: the caller has
/// already checked the reader is in the cord.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_spaces<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    viewer_id: Uuid,
    mounts: CordKindMounts,
) -> Result<Vec<CordSpaceRow>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c
         WHERE {LIVE_SPACES_OF_CORD} AND {visible}
         ORDER BY c.created_at, c.id",
        cols = space_columns("c"),
        visible = cord_space_visible_sql("c", "$3"),
    );
    let rows = client
        .query(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &viewer_id])
        .await?;
    let mut spaces = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some(space) = decode_space_row(row)?
            && mounts.is_mounted(space.kind)
        {
            spaces.push(space);
        }
    }
    Ok(spaces)
}

/// How many live spaces the cord holds, whatever their kind, mounted or not
/// ([`CordKindMounts`]).
async fn query_cord_space_count<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<i64, CellError> {
    let sql = format!("SELECT COUNT(*) FROM cell c WHERE {LIVE_SPACES_OF_CORD}");
    let row = client
        .query_one(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND])
        .await?;
    Ok(row.get(0))
}

/// The cord of the line `space_id`, when the actor `actor_id` may be on it
/// now.
///
/// The space is a live line, a direct child of a live cord, the actor
/// holds a live grant on that cord (`live_cord_grant_sql`: a live actor of a
/// live account), and may see the line ([`cord_space_visible_sql`]). `None`
/// for anything else, a space of a kind this build doesn't know included.
///
/// A plain read with no lock, the room authorizer's
/// ([`crate::cord_lines`]): it runs inside the room registry's reserve
/// window, under READ COMMITTED, so a membership change or a delete that
/// commits before it is seen, and one that commits after it evicts the join
/// in flight. It checks the cord's own liveness, which the space verbs
/// don't (nothing soft-deletes a cord yet), so no one joins or watches a
/// line of a deleted cord; a cord teardown, once built, must also evict the
/// cord's scope after it commits.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_line_cord_for_member<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<Uuid>, CellError> {
    let member = live_cord_grant_sql("1", "rg.scope_id = s.parent_id AND rg.actor_id = $4");
    let sql = format!(
        "SELECT {cols} FROM cell s
         JOIN cell cord ON cord.id = s.parent_id
         WHERE s.id = $3 AND s.kind = $5 AND s.root_id = s.parent_id
           AND s.deleted_at IS NULL
           AND cord.kind = $6 AND cord.deleted_at IS NULL
           AND EXISTS ({member})
           AND {visible}",
        cols = space_columns("s"),
        visible = cord_space_visible_sql("s", "$4"),
    );
    let Some(row) = client
        .query_opt(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &space_id,
                &actor_id,
                &CORD_SPACE_CELL_KIND,
                &CORD_CELL_KIND,
            ],
        )
        .await?
    else {
        return Ok(None);
    };
    Ok(decode_space_row(&row)?
        .filter(|space| space.kind == CordSpaceKind::Line)
        .map(|space| space.cord_id))
}

/// The live space `space_id` under the cord `cord_id`, when it's of a kind
/// in `mounts` and the actor `viewer_id` may see it
/// ([`cord_space_visible_sql`]). A plain read with no lock; it reads no
/// membership.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_space_get<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    viewer_id: Uuid,
    mounts: CordKindMounts,
) -> Result<Option<CordSpaceRow>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c WHERE c.id = $3 AND {LIVE_SPACES_OF_CORD} AND {visible}",
        cols = space_columns("c"),
        visible = cord_space_visible_sql("c", "$4"),
    );
    let Some(row) = client
        .query_opt(
            &sql,
            &[&cord_id, &CORD_SPACE_CELL_KIND, &space_id, &viewer_id],
        )
        .await?
    else {
        return Ok(None);
    };
    Ok(decode_space_row(&row)?.filter(|space| mounts.is_mounted(space.kind)))
}

/// The live spaces of the cord `cord_id` among `space_ids`, of a kind in
/// `mounts`, in no order.
///
/// A plain read with no lock; it reads no membership
/// and no visibility, so the caller has already read what's in them through
/// a reader's rule (the holds a decision reads beside, for one).
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_spaces_by_id<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_ids: &[Uuid],
    mounts: CordKindMounts,
) -> Result<Vec<CordSpaceRow>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c WHERE c.id = ANY($3) AND {LIVE_SPACES_OF_CORD}",
        cols = space_columns("c"),
    );
    let rows = client
        .query(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &space_ids])
        .await?;
    let mut spaces = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some(space) = decode_space_row(row)?.filter(|space| mounts.is_mounted(space.kind)) {
            spaces.push(space);
        }
    }
    Ok(spaces)
}

/// Lock the live space `space_id` under the cord `cord_id` until the
/// transaction ends, returning it; `None` when there's no such space, or
/// it's of a kind not in `mounts`.
async fn query_cord_space_lock<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    mounts: CordKindMounts,
) -> Result<Option<(CordSpaceRow, Value)>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c
         WHERE c.id = $3 AND {LIVE_SPACES_OF_CORD}
         FOR NO KEY UPDATE",
        cols = space_columns("c"),
    );
    let Some(row) = client
        .query_opt(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &space_id])
        .await?
    else {
        return Ok(None);
    };
    let Some(space) = decode_space_row(&row)?.filter(|space| mounts.is_mounted(space.kind)) else {
        return Ok(None);
    };
    let data: String = row.get(col!(CORD_SPACE_CELL_COLUMNS, "data"));
    let data: Value = serde_json::from_str(&data).map_err(|source| CellError::DecodeJson {
        column: "data",
        source,
    })?;
    Ok(Some((space, data)))
}

/// Create a space in the cord `cord_id` as the caller: its cell, as a child
/// of the cord's, the stamped grants, and, for a restricted space, its list.
///
/// The cord's owner or stewards only, by the role read under the cord's lock.
/// Refuses once the cord holds [`CORD_SPACE_COUNT_MAX`] live spaces. `name`
/// must already be validated ([`validate_cord_space_name`]). A restricted
/// space gets no member viewer grant (module doc §Who sees a space), and its
/// listed actors must be live members of the cord, whose accounts are locked
/// as a visibility change locks them (module doc). The cell's `created_by`
/// stays `NULL`; the caller records the creator in an audit event.
///
/// # Errors
///
/// [`CordSpaceError`] naming the refusal, or a driver failure.
pub async fn query_cord_space_create<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    caller_actor_id: Uuid,
    kind: CordSpaceKind,
    name: &str,
    audience: &CordSpaceAudience,
) -> Result<CordSpaceRow, CordSpaceError> {
    if query_cord_lock(client, cord_id).await?.is_none() {
        return Err(CordSpaceError::CordNotFound);
    }
    require_space_manager(client, cord_id, caller_actor_id).await?;
    let count = query_cord_space_count(client, cord_id).await?;
    if usize::try_from(count).map_or(true, |count| count >= CORD_SPACE_COUNT_MAX) {
        return Err(CordSpaceError::LimitReached);
    }
    let (restricted, listed) = match audience {
        CordSpaceAudience::Everyone => (false, &[][..]),
        CordSpaceAudience::Restricted(actor_ids) => (true, actor_ids.as_slice()),
    };
    lock_cord_space_listable(client, cord_id, listed).await?;
    let data = serde_json::json!(CordSpaceData {
        kind,
        name: name.to_owned(),
        restricted,
        approval: CordSpaceApproval::Cord,
    });
    let cell = query_cell_create(
        client,
        CellCreateQueryInput {
            kind: Some(CORD_SPACE_CELL_KIND),
            visibility: Some(CellVisibility::Private),
            parent_id: Some(cord_id),
            root_id: Some(cord_id),
            ..CellCreateQueryInput::new(&data)
        },
    )
    .await?;
    for (role, level) in CORD_STAMPED_GRANTS {
        if restricted && role == CORD_MEMBER {
            continue;
        }
        query_cell_grant_create(
            client,
            cell.id,
            level,
            &CellGrantPrincipalInput::Role {
                role: role.to_owned(),
                scope_id: Some(cord_id),
            },
            None,
        )
        .await?;
    }
    for actor_id in listed {
        query_cord_space_member_insert(client, cell.id, *actor_id).await?;
    }
    Ok(CordSpaceRow {
        id: cell.id,
        cord_id,
        kind,
        name: name.to_owned(),
        restricted,
        approval: CordSpaceApproval::Cord,
        created_at: cell.created_at,
    })
}

/// Rename the space `space_id` in the cord `cord_id` as the caller, keeping
/// the rest of its `data`.
///
/// The cord's owner or stewards only, by the role read afresh. A space of
/// a kind not in `mounts` is no space. `name` must already be validated
/// ([`validate_cord_space_name`]). The cell's `updated_by` stays `NULL`;
/// the caller records the renamer in an audit event. A change to who sees
/// the space takes the cord's lock first instead
/// ([`query_cord_space_lock_for_visibility`], then
/// [`query_cord_space_data_set`]).
///
/// # Errors
///
/// [`CordSpaceError`] naming the refusal, or a driver failure.
pub async fn query_cord_space_rename<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    caller_actor_id: Uuid,
    name: &str,
    mounts: CordKindMounts,
) -> Result<CordSpaceRow, CordSpaceError> {
    require_space_manager(client, cord_id, caller_actor_id).await?;
    let Some((space, _)) = query_cord_space_lock(client, cord_id, space_id, mounts).await? else {
        return Err(CordSpaceError::SpaceNotFound);
    };
    Ok(
        query_cord_space_data_set(client, &space, Some(name), None, mounts)
            .await?
            .space,
    )
}

/// Set the approval switch of the space `space_id` in the cord `cord_id`.
///
/// Only one of the cord's owners may ([`crate::cord_approval`] §Flips): the
/// role read afresh, then the space's row locked `FOR NO KEY UPDATE`, then
/// its `data` written as `approval`, keeping the rest. Answers the space as
/// it leaves it and the switch's change.
///
/// The cell's `updated_by` stays `NULL`; the caller audits who flipped it. A
/// space of a kind not in `mounts` is no space.
///
/// # Errors
///
/// [`CordApprovalError`] naming the refusal, or a driver failure.
pub async fn query_cord_space_approval_set<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    approval: CordSpaceApproval,
    mounts: CordKindMounts,
) -> Result<(CordSpaceRow, CordSwitchChange<CordSpaceApproval>), CordApprovalError> {
    require_cord_owner(client, cord_id, actor_id).await?;
    let Some((space, mut data)) = query_cord_space_lock(client, cord_id, space_id, mounts).await?
    else {
        return Err(CordApprovalError::SpaceNotFound);
    };
    let change = CordSwitchChange {
        old: space.approval,
        new: approval,
    };
    if !change.changed() {
        return Ok((space, change));
    }
    let Value::Object(fields) = &mut data else {
        return Err(CellError::Decode("space data is not an object".to_owned()).into());
    };
    fields.insert(
        "approval".to_owned(),
        Value::String(approval.as_str().to_owned()),
    );
    // the row is locked and live; a space names no actor
    query_cell_update(client, space.id, Some(&data), None, None, Some(None))
        .await?
        .ok_or(CordApprovalError::SpaceNotFound)?;
    Ok((CordSpaceRow { approval, ..space }, change))
}

/// Delete the space `space_id` in the cord `cord_id` as the caller: a soft
/// delete, so its cell and grants stay but nothing lists or finds it.
/// Returns the space as it was.
///
/// The cord's owner or stewards only, by the role read afresh. A space of
/// a kind not in `mounts` is no space. The cell's `updated_by` stays
/// `NULL`; the caller records who deleted it in an audit event.
///
/// # Errors
///
/// [`CordSpaceError`] naming the refusal, or a driver failure.
pub async fn query_cord_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    caller_actor_id: Uuid,
    mounts: CordKindMounts,
) -> Result<CordSpaceRow, CordSpaceError> {
    require_space_manager(client, cord_id, caller_actor_id).await?;
    let Some((space, _)) = query_cord_space_lock(client, cord_id, space_id, mounts).await? else {
        return Err(CordSpaceError::SpaceNotFound);
    };
    if !query_cell_delete(client, space_id).await? {
        return Err(CordSpaceError::SpaceNotFound);
    }
    Ok(space)
}

/// Require that each of `actor_ids` is a live member of the cord `cord_id`,
/// and lock their accounts `FOR KEY SHARE` in id order (module doc, a
/// visibility change): the members read with no lock, then their accounts
/// locked, then read again under the locks, so one purged or taken out of
/// the cord meanwhile is refused.
async fn lock_cord_space_listable<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_ids: &[Uuid],
) -> Result<(), CordSpaceError> {
    if actor_ids.is_empty() {
        return Ok(());
    }
    let sql = live_cord_grant_sql(
        "DISTINCT ac.id, a.id",
        "rg.scope_id = $3 AND ac.id = ANY($4)",
    );
    let read = || async {
        let rows = client
            .query(
                &sql,
                &[
                    &CORD_SCOPE_KIND,
                    &CORD_ROLES.as_slice(),
                    &cord_id,
                    &actor_ids,
                ],
            )
            .await
            .map_err(CellError::Db)?;
        let members: Vec<(Uuid, Uuid)> = rows.iter().map(|row| (row.get(0), row.get(1))).collect();
        if actor_ids
            .iter()
            .any(|id| !members.iter().any(|(actor_id, _)| actor_id == id))
        {
            return Err(CordSpaceError::MemberNotFound);
        }
        Ok(members)
    };
    let mut account_ids: Vec<Uuid> = read().await?.into_iter().map(|(_, a)| a).collect();
    account_ids.sort_unstable();
    account_ids.dedup();
    query_accounts_lock(client, &account_ids)
        .await
        .map_err(CellError::Db)?;
    read().await?;
    Ok(())
}

/// List the actor `actor_id` on the space `space_id`; `false` when they
/// already are.
async fn query_cord_space_member_insert<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    let inserted = client
        .execute(
            "INSERT INTO cord_space_member (space_id, actor_id) VALUES ($1, $2)
             ON CONFLICT (space_id, actor_id) DO NOTHING",
            &[&space_id, &actor_id],
        )
        .await?;
    Ok(inserted > 0)
}

/// Stamp the space `space_id`'s member viewer grant, scoped to the cord
/// `cord_id` (`present`), or drop it: an open space has it, a restricted
/// one doesn't (module doc §Who sees a space).
async fn query_cord_space_member_grant_set<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    cord_id: Uuid,
    present: bool,
) -> Result<(), CellError> {
    if present {
        for (role, level) in CORD_STAMPED_GRANTS {
            if role == CORD_MEMBER {
                query_cell_grant_create(
                    client,
                    space_id,
                    level,
                    &CellGrantPrincipalInput::Role {
                        role: role.to_owned(),
                        scope_id: Some(cord_id),
                    },
                    None,
                )
                .await?;
            }
        }
        return Ok(());
    }
    for (grant, _) in query_cell_grant_find_for_cell(client, space_id, None, None).await? {
        if grant.role.as_deref() == Some(CORD_MEMBER) && grant.scope_id == Some(cord_id) {
            query_cell_grant_delete(client, grant.id, None).await?;
        }
    }
    Ok(())
}

/// The live members of the cord `cord_id` who may see the space `space_id`
/// now ([`cord_space_visible_sql`]), sorted.
///
/// Every member of an open space; a restricted one's listed members and the
/// cord's managers. A plain read with no lock; a write that needs it exact
/// holds the space's audience locked (module doc, a visibility change).
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_space_viewers<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    let sql = live_cord_grant_sql(
        "DISTINCT rg.actor_id",
        &format!(
            "rg.scope_id = $3
             AND EXISTS (SELECT 1 FROM cell vs WHERE vs.id = $4 AND {visible})
             ORDER BY rg.actor_id",
            visible = cord_space_visible_sql("vs", "rg.actor_id"),
        ),
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &space_id,
            ],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// The cord `cord_id`'s live restricted spaces of a kind in `mounts` that
/// the actor `actor_id` may not see now ([`cord_space_visible_sql`]),
/// locked `FOR NO KEY UPDATE` in id order.
///
/// A demotion to member calls it once the new grant is in its transaction,
/// under the cord's lock, so no visibility change runs meanwhile, and having
/// locked every restricted space and its audience already
/// ([`query_cord_spaces_restricted_lock`]): the spaces the demotion closed to
/// the actor.
///
/// A promotion from member calls it before the role change, under the
/// cord's lock: the spaces the promotion will open to the actor.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_spaces_hidden_lock<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
    mounts: CordKindMounts,
) -> Result<Vec<CordSpaceRow>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c
         WHERE {LIVE_SPACES_OF_CORD} AND NOT {visible}
         ORDER BY c.id
         FOR NO KEY UPDATE",
        cols = space_columns("c"),
        visible = cord_space_visible_sql("c", "$3"),
    );
    let rows = client
        .query(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &actor_id])
        .await?;
    let mut spaces = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some(space) = decode_space_row(row)?
            && mounts.is_mounted(space.kind)
        {
            spaces.push(space);
        }
    }
    Ok(spaces)
}

/// The cord `cord_id`'s live restricted spaces of a kind in `mounts`,
/// locked `FOR NO KEY UPDATE` in id order.
///
/// A demotion to member locks them before it changes the role, under the
/// cord's lock: the spaces it may close to the member
/// (`crate::cord_member_actions` module doc).
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_spaces_restricted_lock<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    mounts: CordKindMounts,
) -> Result<Vec<CordSpaceRow>, CellError> {
    let sql = format!(
        "SELECT {cols} FROM cell c
         WHERE {LIVE_SPACES_OF_CORD}
           AND COALESCE((c.data->>'restricted')::boolean, false)
         ORDER BY c.id
         FOR NO KEY UPDATE",
        cols = space_columns("c"),
    );
    let rows = client
        .query(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND])
        .await?;
    let mut spaces = Vec::with_capacity(rows.len());
    for row in &rows {
        if let Some(space) = decode_space_row(row)?
            && mounts.is_mounted(space.kind)
        {
            spaces.push(space);
        }
    }
    Ok(spaces)
}

/// The actors listed on the space `space_id` of the cord `cord_id` who are
/// live members of it, sorted. A plain read with no lock.
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_space_listed<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    let member = live_cord_grant_sql("1", "rg.scope_id = $4 AND rg.actor_id = m.actor_id");
    let sql = format!(
        "SELECT m.actor_id FROM cord_space_member m
         WHERE m.space_id = $3 AND EXISTS ({member})
         ORDER BY m.actor_id"
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &space_id,
                &cord_id,
            ],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// A space's list as `cord_space_member_find` answers it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordSpaceList {
    pub restricted: bool,
    /// The listed live members, sorted; on an open space, empty unless the
    /// reader manages the cord (the list is the managers' draft then).
    pub actor_ids: Vec<Uuid>,
}

/// The list of the space `space_id` in the cord `cord_id`, as the actor
/// `actor_id` reads it: a live member of the cord who may see the space
/// (module doc §Who sees a space). Plain reads with no lock.
///
/// # Errors
///
/// [`CordSpaceError::CordNotFound`] outside the cord,
/// [`CordSpaceError::SpaceNotFound`] for a space that isn't a live space of
/// the cord the actor may see, or a driver failure.
pub async fn query_cord_space_list_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    mounts: CordKindMounts,
) -> Result<CordSpaceList, CordSpaceError> {
    let role = query_cord_member_role(client, cord_id, actor_id)
        .await?
        .ok_or(CordSpaceError::CordNotFound)?;
    let space = query_cord_space_get(client, cord_id, space_id, actor_id, mounts)
        .await?
        .ok_or(CordSpaceError::SpaceNotFound)?;
    let actor_ids = if space.restricted || role.can_manage() {
        query_cord_space_listed(client, cord_id, space.id).await?
    } else {
        Vec::new()
    };
    Ok(CordSpaceList {
        restricted: space.restricted,
        actor_ids,
    })
}

/// What a change to who sees a space did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordSpaceAudienceChange {
    /// The space as the change leaves it.
    pub space: CordSpaceRow,
    /// The actors whose list rows it wrote (an add) or dropped (a remove),
    /// in the order named; empty for a change to the flag alone.
    pub changed: Vec<Uuid>,
    /// The live members who see the space now and didn't, sorted.
    pub gained: Vec<Uuid>,
    /// The live members who saw the space and no longer do, sorted.
    pub lost: Vec<Uuid>,
}

impl CordSpaceAudienceChange {
    fn new(space: CordSpaceRow, changed: Vec<Uuid>, before: &[Uuid], after: &[Uuid]) -> Self {
        Self {
            space,
            changed,
            gained: after
                .iter()
                .filter(|id| !before.contains(id))
                .copied()
                .collect(),
            lost: before
                .iter()
                .filter(|id| !after.contains(id))
                .copied()
                .collect(),
        }
    }
}

/// Take the locks a change to who sees the space `space_id` in the cord
/// `cord_id` takes before its kind's (module doc, a visibility change).
///
/// The cord's row, then the caller's role read afresh, then `actor_ids`'
/// accounts once each is found a live member of the cord, then the space's
/// row.
/// Returns the space. The caller locks its audience next
/// (`crate::cord_kinds::CordKinds::lock_space_audience`), then writes.
///
/// # Errors
///
/// [`CordSpaceError`] naming the refusal: the cord's masks first, then a
/// space the cord doesn't hold, then an actor who isn't a live member; or a
/// driver failure.
pub async fn query_cord_space_lock_for_visibility<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    caller_actor_id: Uuid,
    actor_ids: &[Uuid],
    mounts: CordKindMounts,
) -> Result<CordSpaceRow, CordSpaceError> {
    if query_cord_lock(client, cord_id).await?.is_none() {
        return Err(CordSpaceError::CordNotFound);
    }
    require_space_manager(client, cord_id, caller_actor_id).await?;
    // the space is named before its members are; a manager sees every space
    if query_cord_space_get(client, cord_id, space_id, caller_actor_id, mounts)
        .await?
        .is_none()
    {
        return Err(CordSpaceError::SpaceNotFound);
    }
    lock_cord_space_listable(client, cord_id, actor_ids).await?;
    let (space, _) = query_cord_space_lock(client, cord_id, space_id, mounts)
        .await?
        .ok_or(CordSpaceError::SpaceNotFound)?;
    Ok(space)
}

/// Write `name` and `restricted`, each when given, to `space`, whose row and
/// audience the caller holds.
///
/// The caller took them with [`query_cord_space_lock_for_visibility`].
/// Restricting the space drops its member viewer grant, opening it stamps it
/// again, and its list stays either way. Answers whom it opened the space to
/// or closed it to.
///
/// # Errors
///
/// [`CordSpaceError::SpaceNotFound`] when the space is gone, or a driver
/// failure.
pub async fn query_cord_space_data_set<C: GenericClient + ?Sized>(
    client: &C,
    space: &CordSpaceRow,
    name: Option<&str>,
    restricted: Option<bool>,
    mounts: CordKindMounts,
) -> Result<CordSpaceAudienceChange, CordSpaceError> {
    let flips = restricted.is_some_and(|restricted| restricted != space.restricted);
    let before = if flips {
        query_cord_space_viewers(client, space.cord_id, space.id).await?
    } else {
        Vec::new()
    };
    let Some((locked, mut data)) =
        query_cord_space_lock(client, space.cord_id, space.id, mounts).await?
    else {
        return Err(CordSpaceError::SpaceNotFound);
    };
    let Value::Object(fields) = &mut data else {
        return Err(CellError::Decode("space data is not an object".to_owned()).into());
    };
    if let Some(name) = name {
        fields.insert("name".to_owned(), Value::String(name.to_owned()));
    }
    if let Some(restricted) = restricted {
        fields.insert("restricted".to_owned(), Value::Bool(restricted));
    }
    // the row is locked and live, so the update finds it; `updated_by:
    // Some(None)` writes `NULL`, as a space names no actor
    query_cell_update(client, space.id, Some(&data), None, None, Some(None))
        .await?
        .ok_or(CordSpaceError::SpaceNotFound)?;
    let updated = CordSpaceRow {
        name: name.map_or(locked.name, str::to_owned),
        restricted: restricted.unwrap_or(locked.restricted),
        ..locked
    };
    if !flips {
        return Ok(CordSpaceAudienceChange::new(updated, Vec::new(), &[], &[]));
    }
    query_cord_space_member_grant_set(client, space.id, space.cord_id, !updated.restricted).await?;
    let after = query_cord_space_viewers(client, space.cord_id, space.id).await?;
    Ok(CordSpaceAudienceChange::new(
        updated,
        Vec::new(),
        &before,
        &after,
    ))
}

/// List `actor_ids` on `space`, whose row and audience the caller holds.
///
/// The caller took them with [`query_cord_space_lock_for_visibility`], which
/// found each a live member and locked their accounts. An actor already
/// listed changes nothing.
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_space_members_add<C: GenericClient + ?Sized>(
    client: &C,
    space: &CordSpaceRow,
    actor_ids: &[Uuid],
) -> Result<CordSpaceAudienceChange, CellError> {
    let before = query_cord_space_viewers(client, space.cord_id, space.id).await?;
    let mut changed = Vec::new();
    for actor_id in actor_ids {
        if query_cord_space_member_insert(client, space.id, *actor_id).await? {
            changed.push(*actor_id);
        }
    }
    let after = query_cord_space_viewers(client, space.cord_id, space.id).await?;
    Ok(CordSpaceAudienceChange::new(
        space.clone(),
        changed,
        &before,
        &after,
    ))
}

/// Take `actor_ids` off `space`'s list, as
/// [`query_cord_space_members_add`] puts them on. An actor not listed
/// changes nothing.
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_space_members_remove<C: GenericClient + ?Sized>(
    client: &C,
    space: &CordSpaceRow,
    actor_ids: &[Uuid],
) -> Result<CordSpaceAudienceChange, CellError> {
    let before = query_cord_space_viewers(client, space.cord_id, space.id).await?;
    let rows = client
        .query(
            "DELETE FROM cord_space_member WHERE space_id = $1 AND actor_id = ANY($2)
             RETURNING actor_id",
            &[&space.id, &actor_ids],
        )
        .await?;
    let dropped: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    let changed = actor_ids
        .iter()
        .filter(|id| dropped.contains(id))
        .copied()
        .collect();
    let after = query_cord_space_viewers(client, space.cord_id, space.id).await?;
    Ok(CordSpaceAudienceChange::new(
        space.clone(),
        changed,
        &before,
        &after,
    ))
}

/// Drop `actor_ids` from every list of the cord `cord_id`'s spaces, deleted
/// ones included.
///
/// What remove, leave, and ban do in their transaction, under the cord's
/// lock and after the actors' grant revokes (module doc).
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_space_members_drop<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_ids: &[Uuid],
) -> Result<(), CellError> {
    if actor_ids.is_empty() {
        return Ok(());
    }
    client
        .execute(
            "DELETE FROM cord_space_member
             WHERE actor_id = ANY($3)
               AND space_id IN (SELECT c.id FROM cell c WHERE c.parent_id = $1 AND c.kind = $2)",
            &[&cord_id, &CORD_SPACE_CELL_KIND, &actor_ids],
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn space_columns_are_cell_columns() {
        assert_eq!(
            fuz_db::columns_not_in(
                &CORD_SPACE_CELL_COLUMNS,
                &fuz_cell::cell_queries::CELL_COLUMNS
            ),
            Vec::<&str>::new()
        );
    }

    #[test]
    fn space_names_follow_the_cord_name_rules() {
        assert_eq!(validate_cord_space_name("  the den  ").unwrap(), "the den");
        assert_eq!(validate_cord_space_name("   "), Err(CordNameError::Empty));
        assert_eq!(
            validate_cord_space_name("two\nlines"),
            Err(CordNameError::ForbiddenCharacter)
        );
        assert_eq!(
            validate_cord_space_name("\u{200B}"),
            Err(CordNameError::ForbiddenCharacter)
        );
        assert_eq!(
            validate_cord_space_name("a\u{200D}\u{200D}b"),
            Err(CordNameError::StrayJoiner)
        );
        let longest = "é".repeat(CORD_SPACE_NAME_LENGTH_MAX);
        assert_eq!(validate_cord_space_name(&longest).unwrap(), longest);
        assert_eq!(
            validate_cord_space_name(&"a".repeat(CORD_SPACE_NAME_LENGTH_MAX + 1)),
            Err(CordNameError::TooLong {
                length_max: CORD_SPACE_NAME_LENGTH_MAX
            })
        );
        assert_eq!(
            validate_cord_space_name("🧑\u{200D}💻 desk").unwrap(),
            "🧑\u{200D}💻 desk"
        );
    }

    #[test]
    fn space_data_round_trips_with_its_kind() {
        let data = serde_json::json!(CordSpaceData {
            kind: CordSpaceKind::Line,
            name: "the den".to_owned(),
            restricted: true,
            approval: CordSpaceApproval::Always,
        });
        assert_eq!(
            data,
            serde_json::json!({
                "kind": "line",
                "name": "the den",
                "restricted": true,
                "approval": "always",
            })
        );
        // a space written before visibility reads as open, and before
        // approval as following its cord
        let chat: CordSpaceData =
            serde_json::from_value(serde_json::json!({ "kind": "chat", "name": "x" })).unwrap();
        assert_eq!(chat.kind, CordSpaceKind::Chat);
        assert!(!chat.restricted);
        assert_eq!(chat.approval, CordSpaceApproval::Cord);
        // a switch this build doesn't know closes
        let unknown: CordSpaceData = serde_json::from_value(
            serde_json::json!({ "kind": "chat", "name": "x", "approval": "sometimes" }),
        )
        .unwrap();
        assert_eq!(unknown.approval, CordSpaceApproval::Always);
        for unknown in [
            serde_json::json!({ "kind": "board", "name": "x" }),
            serde_json::json!({ "kind": "Line", "name": "x" }),
            serde_json::json!({ "name": "x" }),
        ] {
            assert!(serde_json::from_value::<CordSpaceData>(unknown).is_err());
        }
    }
}
