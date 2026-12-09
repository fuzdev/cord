//! Queries for the `cord_read_marker` table: how far each actor has read in
//! each space ([`crate::migrations`]).
//!
//! A marker is private to its actor: it's read and written only for the
//! caller, never shown to another member. It only moves forward
//! ([`query_cord_read_marker_advance`]), so two tabs reporting out of order
//! never move it back. Absent, it reads as `0`, nothing read.
//!
//! These are the table's primitives; what a marker counts against is the
//! kind's, so its gates and bounds are there (chat's in
//! [`crate::cord_chat_queries`]).

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

/// The `cord_read_marker` table's columns, in projection order.
pub const CORD_READ_MARKER_COLUMNS: [&str; 3] = ["actor_id", "space_id", "seq"];

/// Move the actor `actor_id`'s marker in the space `space_id` up to `seq`,
/// creating it when absent, and answer the marker as stored: `seq`, or the
/// marker's own when it's already past it.
///
/// `seq` must already be bounded by the caller (at least `0`, at most what
/// the space holds). The upsert locks the marker's row, which only its own
/// actor's writes take.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_read_marker_advance<C: GenericClient + ?Sized>(
    client: &C,
    actor_id: Uuid,
    space_id: Uuid,
    seq: i64,
) -> Result<i64, CellError> {
    let row = client
        .query_one(
            "INSERT INTO cord_read_marker (actor_id, space_id, seq) VALUES ($1, $2, $3)
             ON CONFLICT (actor_id, space_id)
             DO UPDATE SET seq = GREATEST(cord_read_marker.seq, EXCLUDED.seq)
             RETURNING seq",
            &[&actor_id, &space_id, &seq],
        )
        .await?;
    Ok(row.get(0))
}
