//! Queries for the `cord_presence` and `cord_presence_cord` tables: whether
//! an actor shows on the online roster of the cords they're in
//! ([`crate::migrations`]).
//!
//! **The setting.** Each actor has a global flag (`cord_presence.visible`)
//! and, per cord, an override (`cord_presence_cord.visible`), on or off; no
//! row is the default, which is hidden for the flag and "follow the flag"
//! for an override. An actor is **shown** in a cord when its override says
//! so, or, with none, when its flag does ([`query_cord_roster_cord_ids`]
//! reads that, with membership, for the roster's authorizer). Nobody appears
//! on a roster until they turn it on.
//!
//! **Private to its actor.** Only the actor reads and writes its own rows,
//! and nothing is audited: whether someone chose to be seen is theirs. An
//! override is listed only for a cord its actor is a live member of
//! ([`query_cord_presence_get`]); one left behind by a removal, a leave, or a
//! ban stays, read by nothing until the actor comes back through a link, when
//! it's their choice again.
//!
//! **A set.** [`query_cord_presence_set`] writes the flag, the overrides, or
//! both, and answers which of the actor's cords it turned shown, and every
//! one of its cords it leaves hidden, so the verb can tell the actor's tabs
//! or withdraw its holds after commit (`crate::cord_presence_actions`): after
//! a set, the actor holds no cord's presence set its setting hides. Its locks:
//!
//! 1. the actor's account `FOR KEY SHARE`, so a purge of it is waited out
//!    (or waits for the set), never met midway through the inserts, which
//!    key-share the actor's row and the cords' cells;
//! 2. the named cords' membership, read unlocked: one the actor isn't a live
//!    member of is `cord_not_found` (the IDOR mask), all or nothing;
//! 3. the actor's `cord_presence` row, made when absent (`ON CONFLICT DO
//!    NOTHING`, which waits out a concurrent insert of it) and then locked
//!    `FOR UPDATE`, so two sets of one actor serialize whole, and each reads
//!    the shown cords the last one left;
//! 4. the actor's cords with their overrides (shown before), read from its
//!    own grants after that lock, then the writes; what's shown after
//!    follows from that read and the change, since nothing else writes the
//!    actor's rows meanwhile. This read can miss a cord an accept brings the
//!    actor into while the set is open; the roster's authorizer reads through
//!    the row this set holds ([`query_cord_roster_cord_ids`]), so a join that
//!    saw the actor in that cord either waited the set out and read its flag
//!    (that cord's override the set couldn't have named, so as the read saw
//!    it), or read before the lock, and then this read, coming after it,
//!    counts that cord.
//!
//! No one else writes these rows, the cascade of a purge aside, which the
//! account lock waits out; the cord's cell is only key-shared, which a
//! membership change's `FOR NO KEY UPDATE` on it never meets. So a set adds
//! no edge to cord's lock graph. Nor does a hold: its one statement may wait
//! on a set, holding no other lock, and a set waits on a hold only for that
//! statement.

use std::collections::{HashMap, HashSet};

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_member_queries::{live_cord_grant_sql, query_cord_ids_for_member};
use crate::cord_queries::CORD_CELL_KIND;
use crate::roles::{CORD_ROLES, CORD_SCOPE_KIND};

/// The `cord_presence` table's columns, in projection order.
pub const CORD_PRESENCE_COLUMNS: [&str; 3] = ["actor_id", "visible", "updated_at"];

/// The `cord_presence_cord` table's columns, in projection order.
pub const CORD_PRESENCE_CORD_COLUMNS: [&str; 4] = ["actor_id", "cord_id", "visible", "updated_at"];

/// The most cords one `cord_presence_set` names. The TS twin is
/// `CORD_PRESENCE_CORDS_MAX` in `cord_action_specs.ts`.
pub const CORD_PRESENCE_CORDS_MAX: usize = 256;

/// An actor's override in one cord.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordPresenceCord {
    pub cord_id: Uuid,
    pub visible: bool,
}

/// An actor's setting: the global flag, and the overrides in the cords
/// they're a live member of, by cord id.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CordPresence {
    pub visible: bool,
    pub cords: Vec<CordPresenceCord>,
}

/// What a set changes: the flag, when given, and each named cord's override,
/// set (`Some`) or cleared (`None`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CordPresenceChange {
    pub visible: Option<bool>,
    pub cords: Vec<(Uuid, Option<bool>)>,
}

/// What a set did: the setting as it now stands, the actor's cords it
/// turned shown, and every one of its cords it leaves hidden (shown before
/// or not), each in cord-id order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CordPresenceSet {
    pub presence: CordPresence,
    pub shown: Vec<Uuid>,
    pub hidden: Vec<Uuid>,
}

/// Why a set refused.
#[derive(Debug, thiserror::Error)]
pub enum CordPresenceError {
    /// A named cord isn't one the actor is a live member of, or the actor's
    /// account is gone.
    #[error("cord not found")]
    CordNotFound,
    #[error(transparent)]
    Cell(#[from] CellError),
}

impl From<fuz_db::tokio_postgres::Error> for CordPresenceError {
    fn from(e: fuz_db::tokio_postgres::Error) -> Self {
        Self::Cell(CellError::Db(e))
    }
}

/// The actor `actor_id`'s global flag: `false` with no row.
async fn query_cord_presence_visible<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
) -> Result<bool, CellError> {
    let row = client
        .query_opt(
            "SELECT visible FROM cord_presence WHERE actor_id = $1",
            &[&actor_id],
        )
        .await?;
    Ok(row.is_some_and(|row| row.get(0)))
}

/// Every live cord the actor `actor_id` is a live member of, by id, with
/// its override there (`None` with none).
async fn query_cord_presence_member_cords<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
) -> Result<Vec<(Uuid, Option<bool>)>, CellError> {
    // the actor's own grants first, then those cords alone: never a scan of
    // every cord
    let grants = live_cord_grant_sql("rg.scope_id", "rg.actor_id = $3");
    let granted: Vec<Uuid> = client
        .query(
            &grants,
            &[&CORD_SCOPE_KIND, &CORD_ROLES.as_slice(), &actor_id],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    if granted.is_empty() {
        return Ok(Vec::new());
    }
    let rows = client
        .query(
            "SELECT c.id, p.visible FROM cell c
             LEFT JOIN cord_presence_cord p ON p.cord_id = c.id AND p.actor_id = $2
             WHERE c.id = ANY($1::uuid[]) AND c.kind = $3 AND c.deleted_at IS NULL
             ORDER BY c.id",
            &[&granted, &actor_id, &CORD_CELL_KIND],
        )
        .await?;
    Ok(rows.iter().map(|row| (row.get(0), row.get(1))).collect())
}

/// The setting out of the flag and the member cords' overrides.
fn to_cord_presence(visible: bool, cords: &[(Uuid, Option<bool>)]) -> CordPresence {
    CordPresence {
        visible,
        cords: cords
            .iter()
            .filter_map(|(cord_id, visible)| {
                visible.map(|visible| CordPresenceCord {
                    cord_id: *cord_id,
                    visible,
                })
            })
            .collect(),
    }
}

/// The member cords the actor is shown in: the override, else the flag.
fn shown_cords(visible: bool, cords: &[(Uuid, Option<bool>)]) -> HashSet<Uuid> {
    cords
        .iter()
        .filter(|(_, overridden)| overridden.unwrap_or(visible))
        .map(|(cord_id, _)| *cord_id)
        .collect()
}

/// The actor `actor_id`'s setting: its flag, and its overrides in the live
/// cords it's a live member of. A plain read.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_presence_get<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
) -> Result<CordPresence, CellError> {
    let visible = query_cord_presence_visible(client, actor_id).await?;
    let cords = query_cord_presence_member_cords(client, actor_id).await?;
    Ok(to_cord_presence(visible, &cords))
}

/// Apply `change` to the actor `actor_id`'s setting (of the account
/// `account_id`).
///
/// Answers the setting after, the actor's cords it turned shown, and every
/// one of its cords it leaves hidden. The locks are the module doc's (§A
/// set).
///
/// `change.cords` names each cord at most once; the caller dedupes or
/// refuses.
///
/// # Errors
///
/// [`CordPresenceError::CordNotFound`] when a named cord isn't one the actor
/// is a live member of, or the account is gone; a driver failure.
pub async fn query_cord_presence_set<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
    account_id: Uuid,
    change: &CordPresenceChange,
) -> Result<CordPresenceSet, CordPresenceError> {
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordPresenceError::CordNotFound);
    }
    let named: Vec<Uuid> = change.cords.iter().map(|(cord_id, _)| *cord_id).collect();
    if !named.is_empty() {
        let members: HashSet<Uuid> = query_cord_ids_for_member(client, &named, actor_id)
            .await?
            .into_iter()
            .collect();
        if named.iter().any(|cord_id| !members.contains(cord_id)) {
            return Err(CordPresenceError::CordNotFound);
        }
    }
    // the actor's own row, locked: two sets of one actor serialize whole
    client
        .execute(
            "INSERT INTO cord_presence (actor_id, visible) VALUES ($1, false)
             ON CONFLICT (actor_id) DO NOTHING",
            &[&actor_id],
        )
        .await?;
    let row = client
        .query_one(
            "SELECT visible FROM cord_presence WHERE actor_id = $1 FOR UPDATE",
            &[&actor_id],
        )
        .await?;
    let visible_before: bool = row.get(0);
    let before = query_cord_presence_member_cords(client, actor_id).await?;

    if let Some(visible) = change.visible
        && visible != visible_before
    {
        client
            .execute(
                "UPDATE cord_presence SET visible = $2, updated_at = NOW() WHERE actor_id = $1",
                &[&actor_id, &visible],
            )
            .await?;
    }
    for (cord_id, visible) in &change.cords {
        match visible {
            Some(visible) => {
                client
                    .execute(
                        "INSERT INTO cord_presence_cord (actor_id, cord_id, visible)
                         VALUES ($1, $2, $3)
                         ON CONFLICT (actor_id, cord_id) DO UPDATE
                         SET visible = EXCLUDED.visible, updated_at = NOW()
                         WHERE cord_presence_cord.visible <> EXCLUDED.visible",
                        &[&actor_id, cord_id, visible],
                    )
                    .await?;
            }
            None => {
                client
                    .execute(
                        "DELETE FROM cord_presence_cord WHERE actor_id = $1 AND cord_id = $2",
                        &[&actor_id, cord_id],
                    )
                    .await?;
            }
        }
    }

    // the cords after, from the read before: the writes are the actor's own,
    // under its row's lock, so nothing else moved them
    let visible_after = change.visible.unwrap_or(visible_before);
    let overrides: HashMap<Uuid, Option<bool>> = change.cords.iter().copied().collect();
    let after: Vec<(Uuid, Option<bool>)> = before
        .iter()
        .map(|(cord_id, visible)| {
            (
                *cord_id,
                overrides.get(cord_id).copied().unwrap_or(*visible),
            )
        })
        .collect();
    let shown_before = shown_cords(visible_before, &before);
    let shown_after = shown_cords(visible_after, &after);
    let mut shown: Vec<Uuid> = shown_after.difference(&shown_before).copied().collect();
    shown.sort_unstable();
    // every cord the set leaves hidden, shown before or not: a hold racing
    // the set can read its new flag beside the overrides as of its own
    // start, and hold the actor where the set hides it
    // (`query_cord_roster_cord_ids`), so the withdrawal reaches that hold too
    let hidden: Vec<Uuid> = after
        .iter()
        .map(|(cord_id, _)| *cord_id)
        .filter(|cord_id| !shown_after.contains(cord_id))
        .collect();
    Ok(CordPresenceSet {
        presence: to_cord_presence(visible_after, &after),
        shown,
        hidden,
    })
}

/// Which of the cords `cord_ids` the actor `actor_id` may hold the presence
/// set of now, to show on its roster.
///
/// A live cord it's a live member of ([`query_cord_ids_for_member`]'s rule)
/// where it's shown (its override there, else its flag, else hidden). One
/// read for the whole list, in no promised order; any other id is simply
/// absent.
///
/// The hold's read in the cords' presence authorizer (`crate::cord_sets`),
/// run inside the presence registry's reserve window under READ COMMITTED,
/// as one statement on the request's client, holding nothing past it. Its
/// first relation is the actor's `cord_presence` row, taken `FOR KEY SHARE`,
/// which meets only a set's `FOR UPDATE` on it; with no row, no set ever
/// committed and nothing is shown (an override is only ever written beside
/// the row). So:
///
/// - a read that reaches the row while a set holds it waits the set out, and
///   reads the flag as the set left it but the overrides (and membership) as
///   of the statement's start, which can hold the actor in a cord the racing
///   set hides by an override; every set therefore withdraws the actor's
///   holds in each of its cords it leaves hidden, so none outlives the set's
///   effects;
/// - a read that takes the row first makes a set wait for it, so the set's
///   read of the actor's cords comes after it and counts every cord this
///   read saw the actor in, accepts that committed meanwhile included: a
///   cord the set hides is one its withdrawal reaches, the hold in flight or
///   admitted.
///
/// A removal that commits before the read is seen, and one after it reaches
/// the hold in flight through its eviction.
///
/// # Errors
///
/// [`CellError`] on a driver failure.
pub async fn query_cord_roster_cord_ids<C: GenericClient + ?Sized>(
    client: &C,
    cord_ids: &[Uuid],
    actor_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    if cord_ids.is_empty() {
        return Ok(Vec::new());
    }
    let member = live_cord_grant_sql("1", "rg.scope_id = c.id AND rg.actor_id = $4");
    let sql = format!(
        "SELECT c.id
         FROM (SELECT visible FROM cord_presence WHERE actor_id = $4 FOR KEY SHARE) g
         JOIN cell c ON c.id = ANY($3::uuid[]) AND c.kind = $5 AND c.deleted_at IS NULL
         LEFT JOIN cord_presence_cord p ON p.cord_id = c.id AND p.actor_id = $4
         WHERE EXISTS ({member}) AND COALESCE(p.visible, g.visible)"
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_override_wins_over_the_flag() {
        let (a, b, c) = (Uuid::from_u128(1), Uuid::from_u128(2), Uuid::from_u128(3));
        let cords = [(a, None), (b, Some(true)), (c, Some(false))];
        assert_eq!(shown_cords(false, &cords), HashSet::from([b]));
        assert_eq!(shown_cords(true, &cords), HashSet::from([a, b]));
        assert_eq!(
            to_cord_presence(true, &cords),
            CordPresence {
                visible: true,
                cords: vec![
                    CordPresenceCord {
                        cord_id: b,
                        visible: true
                    },
                    CordPresenceCord {
                        cord_id: c,
                        visible: false
                    },
                ],
            }
        );
    }
}
