//! Queries for forum spaces, over the `cord_forum` namespace's tables
//! ([`crate::migrations::CORD_FORUM_SCHEMA`]).
//!
//! A forum space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Forum`](crate::cord_space_queries::CordSpaceKind::Forum),
//! with a counter row in `cord_forum_space` made in the transaction that
//! creates it ([`query_cord_forum_space_create`]) and dropped in the one
//! that deletes it ([`query_cord_forum_space_delete`]), as a chat space's
//! is ([`crate::cord_chat_queries`]). The counter is what will number the
//! space's threads and posts; nothing takes a number from it yet, since the
//! forum has no verbs.
//!
//! **Locks.** A change to who sees a forum space takes the counter `FOR
//! UPDATE` after the space's row ([`query_cord_forum_space_audience_lock`],
//! through `CordKinds::lock_space_audience`), as it
//! takes a chat space's: a forum write will read its push audience under the
//! counter, so it reads it wholly before the change or wholly after. The
//! counter's row lock is the only one this module takes, and only a
//! visibility change and a space delete take it, each holding the space's
//! row first, so it adds no edge.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

/// `cord_forum_space`'s columns.
pub const CORD_FORUM_SPACE_COLUMNS: [&str; 2] = ["space_id", "last_seq"];

/// Make the counter row of the new forum space `space_id`, in the
/// transaction that creates the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_create<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "INSERT INTO cord_forum_space (space_id) VALUES ($1)",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Drop the counter row of the forum space `space_id`, in the transaction
/// that deletes the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_forum_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Lock the forum space `space_id`'s counter `FOR UPDATE`.
///
/// A change to who sees the space takes it, holding the space's row (module
/// doc §Locks). A space with no counter (deleted) locks nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_forum_space_audience_lock<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .query_opt(
            "SELECT 1 FROM cord_forum_space WHERE space_id = $1 FOR UPDATE",
            &[&space_id],
        )
        .await?;
    Ok(())
}
