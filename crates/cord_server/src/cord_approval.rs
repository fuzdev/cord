//! Approval: whether a post waits for an owner's or steward's approval
//! before anyone else reads it, and the three switches that say so.
//!
//! **The switches.** Each layer only adds a wait:
//!
//! - the instance's, in `cord_setting` (one row, [`CORD_SETTING_COLUMNS`]):
//!   "approval required in every cord", an instance admin's, starting off.
//!   A missing row reads as on, so losing it closes, never opens;
//! - the cord's, `approval_required` in its cell's `data`
//!   ([`crate::cord_queries::CordData`]), its owners', starting on. Absent
//!   reads as on, so a cord made before approval existed closes;
//! - a space's, `approval` in its cell's `data`
//!   ([`crate::cord_space_queries::CordSpaceData`]), its cord's owners':
//!   [`CordSpaceApproval::Cord`], following the cord, or
//!   [`CordSpaceApproval::Always`]. Absent reads as following the cord, and a
//!   space's create writes it.
//!
//! **The policy.** A post waits when any layer says so and its writer isn't
//! exempt ([`cord_post_waits`]). The exemption beats every layer: someone has
//! to post to approve, and owners and stewards decide, so they post without
//! waiting ([`crate::cord_authz::CordRole::can_post_without_approval`]). It's
//! a permission the two roles hold, never a test of the role, so a later
//! grant can give it to a member too (a cord-scoped role registered with no
//! grant path, read beside the membership role); nothing builds that yet,
//! and nothing is counted per member.
//!
//! **Where it's asked.** Once per write, under the space's counter, as the
//! write reads its audience ([`crate::cord_space_write`] §Approval), after
//! the kind's own validity checks, so a waiting post is always one that
//! could have been written. The exemption is the gate's read of the writer's
//! role, as for whether they see an open space.
//!
//! **Flips.** A switch's write locks its cord's row ([`query_cord_approval_set`])
//! or its space's ([`crate::cord_space_queries::query_cord_space_approval_set`]),
//! or the instance's row, never a counter: a write reads the switches plainly
//! under its counter, so one that read the old value is ordered before the
//! flip. That's harmless either way: turning approval on never pulls back
//! what was written, and turning it off leaves what waits waiting, to be
//! decided one by one. The instance's switch pushes nothing; a write's answer
//! says whether it waited.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_cell::cell_queries::{query_cell_get, query_cell_update};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::cord_authz::CordRole;
use crate::cord_member_queries::{query_cord_lock, query_cord_member_role};
use crate::cord_queries::{CordRow, query_cord_get};

/// `cord_setting`'s columns: the instance's settings, one row (module doc).
pub const CORD_SETTING_COLUMNS: [&str; 3] = ["id", "approval_required", "updated_at"];

/// What a space's own switch says: follow its cord's, or always wait.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CordSpaceApproval {
    /// Posts wait when the cord's or the instance's switch says so.
    #[default]
    Cord,
    /// Posts always wait, whatever the cord's and the instance's switches.
    Always,
}

impl CordSpaceApproval {
    /// Its wire and `data` string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Cord => "cord",
            Self::Always => "always",
        }
    }

    /// The switch a stored string names. Absent is [`Self::Cord`], as a
    /// space made before approval existed; a value this build doesn't know
    /// reads as [`Self::Always`], so it closes rather than opens.
    #[must_use]
    pub fn from_stored(stored: Option<&str>) -> Self {
        match stored {
            None | Some("cord") => Self::Cord,
            Some(_) => Self::Always,
        }
    }
}

/// The three switches over one space, as read together.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordApprovalSwitches {
    /// The instance's: approval required in every cord.
    pub instance: bool,
    /// The cord's.
    pub cord: bool,
    /// The space's.
    pub space: CordSpaceApproval,
}

impl CordApprovalSwitches {
    /// Whether any layer asks posts to wait, before the exemption.
    #[must_use]
    pub const fn require(self) -> bool {
        self.instance || self.cord || matches!(self.space, CordSpaceApproval::Always)
    }
}

/// Whether a post waits: any layer of `switches` asks for approval, and its
/// writer isn't `exempt` (module doc §The policy). The exemption beats every
/// layer.
#[must_use]
pub const fn cord_post_waits(switches: CordApprovalSwitches, exempt: bool) -> bool {
    !exempt && switches.require()
}

/// Whether a writer holding `role` is exempt from approval: today the role's
/// own permission ([`CordRole::can_post_without_approval`]). A member's
/// explicit grant of the permission would join it here.
#[must_use]
pub const fn cord_post_exempt(role: CordRole) -> bool {
    role.can_post_without_approval()
}

/// Read the switches over the space `space_id`: its own, its cord's (its
/// parent cell), and the instance's row. A plain read with no lock; a write
/// calls it holding the space's counter (module doc §Flips).
///
/// A space whose row is gone reads every layer as on.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_approval_switches<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<CordApprovalSwitches, CellError> {
    let instance = query_cord_setting_approval_required(client).await?;
    let row = client
        .query_opt(
            "SELECT s.data->>'approval',
                    COALESCE((c.data->>'approval_required')::boolean, true)
             FROM cell s JOIN cell c ON c.id = s.parent_id
             WHERE s.id = $1",
            &[&space_id],
        )
        .await?;
    // a space gone reads as every switch on
    let gone = CordApprovalSwitches {
        instance,
        cord: true,
        space: CordSpaceApproval::Always,
    };
    Ok(row.map_or(gone, |row| CordApprovalSwitches {
        instance,
        cord: row.get(1),
        space: CordSpaceApproval::from_stored(row.get::<_, Option<&str>>(0)),
    }))
}

/// The instance's approval switch; a missing row reads as on (module doc).
/// A plain read with no lock.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_setting_approval_required<C: GenericClient + ?Sized>(
    client: &C,
) -> Result<bool, CellError> {
    Ok(client
        .query_opt(
            "SELECT approval_required FROM cord_setting WHERE id = 1",
            &[],
        )
        .await?
        .is_none_or(|row| row.get(0)))
}

/// Set the instance's approval switch to `required`, answering what it was
/// (a missing row read as on) and what it is.
///
/// The caller is an instance admin, as the verb's gate checks. Writes the
/// row whether or not it was there, locking it.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_setting_approval_set<C: GenericClient + ?Sized>(
    client: &C,
    required: bool,
) -> Result<CordSwitchChange<bool>, CellError> {
    let old = client
        .query_opt(
            "SELECT approval_required FROM cord_setting WHERE id = 1 FOR UPDATE",
            &[],
        )
        .await?
        .is_none_or(|row| row.get(0));
    client
        .execute(
            "INSERT INTO cord_setting (id, approval_required) VALUES (1, $1)
             ON CONFLICT (id) DO UPDATE
               SET approval_required = EXCLUDED.approval_required, updated_at = NOW()",
            &[&required],
        )
        .await?;
    Ok(CordSwitchChange { old, new: required })
}

/// A switch's value before a flip and after it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordSwitchChange<T> {
    pub old: T,
    pub new: T,
}

impl<T: PartialEq> CordSwitchChange<T> {
    /// Whether the flip changed anything.
    pub fn changed(&self) -> bool {
        self.old != self.new
    }
}

/// Why a switch's flip was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordApprovalError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// No live space under the cord has that id.
    #[error("no such space in the cord")]
    SpaceNotFound,
    /// Only the cord's owners flip its switches.
    #[error("only the cord's owners change whether posts wait")]
    Forbidden,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

/// Require that the actor `actor_id` is an owner of the cord `cord_id`, by
/// the role read afresh: [`CordApprovalError::CordNotFound`] outside the
/// cord, [`CordApprovalError::Forbidden`] for anyone else in it. Only owners
/// flip a cord's and a space's switches, so a steward can't exempt anyone
/// by opening it.
pub(crate) async fn require_cord_owner<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CordApprovalError> {
    match query_cord_member_role(client, cord_id, actor_id).await? {
        None => Err(CordApprovalError::CordNotFound),
        Some(CordRole::Owner) => Ok(()),
        Some(_) => Err(CordApprovalError::Forbidden),
    }
}

/// Set the cord `cord_id`'s approval switch to `required` as `actor_id`.
///
/// Only one of its owners may: the cord's row locked `FOR NO KEY UPDATE`
/// first, then the role read afresh, then its `data` written, keeping the
/// rest. Answers the cord and the switch's change.
///
/// The cell's `updated_by` stays `NULL`, as for a rename
/// ([`crate::cord_queries`]); the caller audits who flipped it.
///
/// # Errors
///
/// [`CordApprovalError`] naming the refusal, or a driver failure.
pub async fn query_cord_approval_set<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
    required: bool,
) -> Result<(CordRow, CordSwitchChange<bool>), CordApprovalError> {
    let Some(locked) = query_cord_lock(client, cord_id).await? else {
        return Err(CordApprovalError::CordNotFound);
    };
    require_cord_owner(client, cord_id, actor_id).await?;
    let change = CordSwitchChange {
        old: locked.approval_required,
        new: required,
    };
    if !change.changed() {
        return Ok((locked, change));
    }
    let cell = query_cell_get(client, cord_id)
        .await?
        .ok_or(CordApprovalError::CordNotFound)?;
    let mut data = cell.data;
    let Value::Object(fields) = &mut data else {
        return Err(CellError::Decode("cord data is not an object".to_owned()).into());
    };
    fields.insert("approval_required".to_owned(), Value::Bool(required));
    // `updated_by: Some(None)` writes `NULL`, as a rename does: a cord names
    // no actor
    query_cell_update(client, cord_id, Some(&data), None, None, Some(None), true)
        .await?
        .ok_or(CordApprovalError::CordNotFound)?;
    let cord = query_cord_get(client, cord_id)
        .await?
        .ok_or(CordApprovalError::CordNotFound)?;
    Ok((cord, change))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every row of the policy's truth table: each layer alone, every
    /// combination, under the exemption and without it.
    #[test]
    fn a_post_waits_when_any_layer_asks_and_its_writer_isnt_exempt() {
        for instance in [false, true] {
            for cord in [false, true] {
                for space in [CordSpaceApproval::Cord, CordSpaceApproval::Always] {
                    let switches = CordApprovalSwitches {
                        instance,
                        cord,
                        space,
                    };
                    let asks = instance || cord || space == CordSpaceApproval::Always;
                    assert_eq!(switches.require(), asks, "{switches:?}");
                    assert_eq!(cord_post_waits(switches, false), asks, "{switches:?}");
                    // the exemption beats every layer, the instance's included
                    assert!(!cord_post_waits(switches, true), "{switches:?}");
                }
            }
        }
        let open = CordApprovalSwitches {
            instance: false,
            cord: false,
            space: CordSpaceApproval::Cord,
        };
        assert!(!cord_post_waits(open, false));
    }

    #[test]
    fn owners_and_stewards_are_exempt_and_members_arent() {
        assert!(cord_post_exempt(CordRole::Owner));
        assert!(cord_post_exempt(CordRole::Steward));
        assert!(!cord_post_exempt(CordRole::Member));
    }

    #[test]
    fn a_space_switch_reads_closed_when_unknown() {
        assert_eq!(
            CordSpaceApproval::from_stored(None),
            CordSpaceApproval::Cord
        );
        assert_eq!(
            CordSpaceApproval::from_stored(Some("cord")),
            CordSpaceApproval::Cord
        );
        assert_eq!(
            CordSpaceApproval::from_stored(Some("always")),
            CordSpaceApproval::Always
        );
        assert_eq!(
            CordSpaceApproval::from_stored(Some("never")),
            CordSpaceApproval::Always
        );
        for approval in [CordSpaceApproval::Cord, CordSpaceApproval::Always] {
            assert_eq!(
                CordSpaceApproval::from_stored(Some(approval.as_str())),
                approval
            );
            assert_eq!(
                serde_json::to_value(approval).unwrap(),
                serde_json::json!(approval.as_str())
            );
        }
    }
}
