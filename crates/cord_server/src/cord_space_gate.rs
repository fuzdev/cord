//! The gate every read and write of a persisted space kind's content
//! passes: a live member of the cord, then a live space of that cord and
//! kind they may see.
//!
//! **Who sees a kind's space.** The gate is a pair over one membership
//! read, `query_cord_space_gate_member` (a live member of the cord,
//! `query_cord_member_role`, read afresh): [`query_cord_space_for_member`]
//! for one named space, a live space of that cord and kind, and
//! [`query_cord_spaces_for_member`] for every live space of the cord of that
//! kind. Anyone outside the cord is [`CordSpaceGateError::CordNotFound`],
//! before any space is looked up (the IDOR mask); a member naming a space
//! that isn't a live space of the cord of that kind (missing, deleted,
//! another cord's, or another kind's, or one the member may not see) is
//! [`CordSpaceGateError::SpaceNotFound`]. Per-space visibility narrows the
//! pair, and only the pair, through the space reads' one predicate
//! (`crate::cord_space_queries` §Who sees a space): a member who can't see a
//! restricted space reads, writes, and counts nothing in it.
//!
//! **The write's re-check.** A kind's write passes the gate, then locks the
//! space's counter, which a change to who sees the space locks too
//! (`crate::cord_kinds::CordKinds::lock_space_audience`). The gate read came
//! before the counter, so a change that committed while the write waited
//! there is seen only once it holds it: [`query_cord_space_write_audience`]
//! reads the space's audience then and refuses an actor it no longer admits,
//! as the gate would after the change.
//!
//! Each kind's own error converts from [`CordSpaceGateError`]
//! (`crate::cord_chat_queries::CordChatError` for chat,
//! `crate::cord_forum_queries::CordForumError` for the forum), so its verbs answer
//! the gate's refusals as their own.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_authz::CordRole;
use crate::cord_member_queries::query_cord_member_role;
use crate::cord_space_queries::{
    CordKindMounts, CordSpaceKind, CordSpaceRow, query_cord_space_audience, query_cord_space_get,
    query_cord_spaces,
};

/// Why the gate refused a read or write of a kind's space.
#[derive(Debug, thiserror::Error)]
pub enum CordSpaceGateError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// No live space of the kind under the cord has that id.
    #[error("no such space of the kind in the cord")]
    SpaceNotFound,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

/// Require that the actor `actor_id` is a live member of the cord `cord_id`
/// now: the membership read both gates share (module doc).
///
/// Answers their role, as read.
///
/// # Errors
///
/// [`CordSpaceGateError::CordNotFound`] when the actor isn't in the cord, or
/// a driver failure.
async fn query_cord_space_gate_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<CordRole, CordSpaceGateError> {
    query_cord_member_role(client, cord_id, actor_id)
        .await?
        .ok_or(CordSpaceGateError::CordNotFound)
}

/// The space `space_id` of kind `kind` of the cord `cord_id`, when the actor
/// `actor_id` may see it now: the gate of every read and write that names a
/// space (module doc).
///
/// The actor's role is read afresh (`query_cord_space_gate_member`: a live
/// grant on a live actor of a live account), then the space: a live space of
/// the cord of kind `kind` that the actor may see
/// (`crate::cord_space_queries::cord_space_visible_sql`). A plain read with
/// no lock.
/// Answers the space and the actor's role as read, which moderation weighs.
///
/// # Errors
///
/// [`CordSpaceGateError::CordNotFound`] when the actor isn't in the cord,
/// [`CordSpaceGateError::SpaceNotFound`] when it holds no such space of the
/// kind, or a driver failure.
pub async fn query_cord_space_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    kind: CordSpaceKind,
) -> Result<(CordSpaceRow, CordRole), CordSpaceGateError> {
    let role = query_cord_space_gate_member(client, cord_id, actor_id).await?;
    let space = query_cord_space_get(client, cord_id, space_id, actor_id, CordKindMounts::ALL)
        .await?
        .filter(|space| space.kind == kind)
        .ok_or(CordSpaceGateError::SpaceNotFound)?;
    Ok((space, role))
}

/// The live spaces of kind `kind` of the cord `cord_id` the actor `actor_id`
/// may see now (`crate::cord_space_queries::cord_space_visible_sql`), oldest
/// first.
///
/// The gate of every read across a cord's spaces of a kind, the sibling of
/// [`query_cord_space_for_member`] (module doc). A plain read with no lock.
///
/// # Errors
///
/// [`CordSpaceGateError::CordNotFound`] when the actor isn't in the cord, or
/// a driver failure.
pub async fn query_cord_spaces_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
    kind: CordSpaceKind,
) -> Result<Vec<CordSpaceRow>, CordSpaceGateError> {
    query_cord_space_gate_member(client, cord_id, actor_id).await?;
    let mut spaces = query_cord_spaces(client, cord_id, actor_id, CordKindMounts::ALL).await?;
    spaces.retain(|space| space.kind == kind);
    Ok(spaces)
}

/// Who a write's push may reach, read holding the space's counter.
///
/// [`query_cord_space_audience`]: `None` for everyone in the cord, an open
/// space's, else the restricted space's viewers. Refuses the writing actor
/// `actor_id` when the space is restricted and they aren't among them.
///
/// The write's gate read came before the counter, so a change to who sees
/// the space (a list removal, restricting it, a demotion) that committed
/// while the write waited at the counter isn't in the gate's read; this is
/// where the write sees it, and the actor then reads the space as missing,
/// as the gate would have answered after the change (module doc). An open
/// space has no audience to check.
///
/// # Errors
///
/// [`CordSpaceGateError::SpaceNotFound`] when the actor no longer sees the
/// space, or a driver failure.
pub async fn query_cord_space_write_audience<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<Vec<Uuid>>, CordSpaceGateError> {
    let audience = query_cord_space_audience(client, cord_id, space_id).await?;
    if audience
        .as_ref()
        .is_some_and(|viewers| !viewers.contains(&actor_id))
    {
        return Err(CordSpaceGateError::SpaceNotFound);
    }
    Ok(audience)
}
