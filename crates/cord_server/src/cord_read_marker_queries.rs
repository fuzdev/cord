//! Queries for the `cord_read_marker` table: how far each actor has read in
//! each space ([`crate::migrations`]).
//!
//! A marker is private to its actor: it's read and written only for the
//! caller, never shown to another member. It only moves forward
//! ([`query_cord_read_marker_advance`]), so two tabs reporting out of order
//! never move it back. Absent, it reads as `0`, nothing read. Every write of
//! a marker is one upsert (`cord_read_marker_upsert_sql`), which keeps that
//! rule.
//!
//! These are the table's primitives. Moving someone up to what a space holds
//! as they join its cord or come to see it is
//! [`crate::cord_space_counter_queries`] §Reading through, and what a marker
//! counts against is the kind's, so its gates and bounds are there (chat's in
//! [`crate::cord_chat_queries`]). A forum's posts are seen out of order, so
//! there it's the baseline under what's read past it
//! ([`crate::cord_forum_read_queries`]).

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

/// The `cord_read_marker` table's columns, in projection order.
pub const CORD_READ_MARKER_COLUMNS: [&str; 3] = ["actor_id", "space_id", "seq"];

/// The statement that moves markers forward to the rows `source` answers,
/// `(actor_id, space_id, seq)`, creating each that's absent; one already past
/// its `seq` stays.
pub(crate) fn cord_read_marker_upsert_sql(source: &str) -> String {
    format!(
        "INSERT INTO cord_read_marker (actor_id, space_id, seq)
         {source}
         ON CONFLICT (actor_id, space_id)
         DO UPDATE SET seq = GREATEST(cord_read_marker.seq, EXCLUDED.seq)"
    )
}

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
    let sql = format!(
        "{} RETURNING seq",
        cord_read_marker_upsert_sql("VALUES ($1, $2, $3)"),
    );
    let row = client
        .query_one(&sql, &[&actor_id, &space_id, &seq])
        .await?;
    Ok(row.get(0))
}
