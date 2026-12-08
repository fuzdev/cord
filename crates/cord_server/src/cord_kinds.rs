//! The space kinds a binary mounts, and their state.
//!
//! A binary names the kinds it mounts ([`CordKindMounts`], a required choice
//! on [`crate::runtime::RunAppOptions`]; `cordd` mounts them all), and
//! [`CordKinds`] holds each mounted kind's state on [`crate::app::CordApp`],
//! `None` for a kind left out, so an unmounted kind has no state and no
//! verbs. A kind's own verbs mount with it ([`CordKinds::action_specs`]):
//! lines bring the spine's room verbs, so a binary without lines mounts
//! none of them.
//!
//! The core verbs know no kind. Remove, leave, and ban tell
//! `CordKinds::queue_members_left` whom they took out of a cord, and a
//! space delete tells `CordKinds::queue_space_deleted` which space went;
//! each dispatches, once the change commits, to the mounted kinds it
//! concerns. The space verbs read and write through the mounts, so a space
//! of an unmounted kind reads as no space ([`CordKindMounts`] holds the
//! rule).

use std::sync::Arc;

use fuz_actions::room::IceEnv;
use fuz_actions::{
    ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, PostCommitEffects,
    action_handler,
};
use fuz_realtime::ConnectionRegistry;
use serde_json::Value;
use uuid::Uuid;

use crate::cord_lines::{
    CordLineSpecsError, CordLines, queue_cord_line_close, queue_cord_line_evictions,
};
use crate::cord_space_queries::{CordKindMounts, CordSpaceKind, CordSpaceRow};

/// Each mounted kind's state, held by [`crate::app::CordApp`]; a kind left
/// unmounted is `None`.
///
/// Every field is `Arc`-backed, so `Clone` is cheap.
#[derive(Clone, Debug)]
pub struct CordKinds {
    /// The lines' rooms ([`crate::cord_lines`]), when lines are mounted.
    pub line: Option<CordLines>,
}

impl CordKinds {
    /// The kinds in `mounts`, the lines' rooms over `connections`, the
    /// registry `/api/ws` serves, their joins answering `ice`'s servers.
    #[must_use]
    pub fn new(mounts: CordKindMounts, connections: Arc<ConnectionRegistry>, ice: IceEnv) -> Self {
        Self {
            line: mounts.line.then(|| CordLines::new(connections, ice)),
        }
    }

    /// The kinds mounted here.
    #[must_use]
    pub const fn mounts(&self) -> CordKindMounts {
        CordKindMounts {
            line: self.line.is_some(),
        }
    }

    /// The mounted kinds' own verbs: the room verbs, when lines are mounted.
    ///
    /// # Errors
    ///
    /// [`CordKindSpecsError`] when a kind's verbs don't build (a build
    /// defect).
    pub fn action_specs(&self) -> Result<Vec<ActionSpec>, CordKindSpecsError> {
        let mut specs = Vec::new();
        if let Some(lines) = &self.line {
            specs.extend(lines.action_specs()?);
        }
        Ok(specs)
    }

    /// Once the request's transaction commits, tell the mounted kinds that
    /// `actor_ids` left the cord `cord_id`: the lines evict their seats,
    /// joins in flight, and watches under the cord.
    pub(crate) fn queue_members_left(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        actor_ids: &[Uuid],
    ) {
        if let Some(lines) = &self.line {
            queue_cord_line_evictions(effects, &lines.registry, cord_id, actor_ids.to_vec());
        }
    }

    /// Once the request's transaction commits, tell the space's kind that
    /// `space` was deleted: a line closes its room.
    pub(crate) fn queue_space_deleted(&self, effects: &PostCommitEffects, space: &CordSpaceRow) {
        match space.kind {
            CordSpaceKind::Line => {
                if let Some(lines) = &self.line {
                    queue_cord_line_close(effects, &lines.registry, space.id);
                }
            }
        }
    }
}

/// Why a mounted kind's verbs didn't build.
#[derive(Debug, thiserror::Error)]
pub enum CordKindSpecsError {
    /// The lines' room verbs.
    #[error(transparent)]
    Line(#[from] CordLineSpecsError),
}

/// An action handler that takes the kinds beside its params and context,
/// for the core verbs that tell the kinds what they changed.
pub(crate) fn cord_kinds_handler<F>(kinds: &Arc<CordKinds>, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, Arc<CordKinds>) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let kinds = Arc::clone(kinds);
    action_handler(move |params, ctx| handle(params, ctx, Arc::clone(&kinds)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(mounts: CordKindMounts) -> CordKinds {
        CordKinds::new(
            mounts,
            Arc::new(ConnectionRegistry::new()),
            IceEnv::default(),
        )
    }

    #[test]
    fn the_mounts_round_trip() {
        for mounts in [CordKindMounts::ALL, CordKindMounts { line: false }] {
            assert_eq!(kinds(mounts).mounts(), mounts);
        }
    }

    #[test]
    fn the_room_verbs_mount_with_lines() {
        let all = kinds(CordKindMounts::ALL)
            .action_specs()
            .expect("the verbs build");
        assert!(all.iter().any(|spec| spec.method == "room_join"));
        let none = kinds(CordKindMounts { line: false })
            .action_specs()
            .expect("the verbs build");
        assert!(none.is_empty());
    }
}
