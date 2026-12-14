//! Queries for the counters of the space kinds that number what's written
//! in them, and for reading a member through one.
//!
//! A space of a counted kind ([`CordCountedKind`]) has one counter row in its
//! kind's own table, made in the transaction that creates the space
//! ([`query_cord_space_counter_create`]) and dropped in the one that deletes
//! it ([`query_cord_space_counter_delete`]), so a deleted space keeps what
//! was written in it but loses its counter. `last_seq` is the newest number
//! it has given out, `0` before the first. A number is taken only by a write
//! that holds the counter to number a row
//! ([`crate::cord_space_write::query_cord_space_next_seq`]), so numbers follow
//! commit order, strictly increasing, with no gap a committed write leaves. A
//! forum's counter gives out a second run of numbers beside it, `last_change`,
//! one to every write to the space ([`crate::cord_forum_queries`] §Change
//! numbers).
//!
//! **Locks.** The counter's row is where a space's writes, a change to who
//! sees it, and its delete meet:
//!
//! - a write numbering a new row takes it `FOR NO KEY UPDATE`, and one
//!   changing a row already numbered `FOR KEY SHARE`
//!   ([`crate::cord_space_write`]): two numbering writes run one at a time,
//!   while a change never waits on one. A forum numbers its changes too, so
//!   each of its writes takes it `FOR NO KEY UPDATE`;
//! - a change to who sees the space takes it `FOR UPDATE`
//!   ([`query_cord_space_counter_audience_lock`]), and the space's delete
//!   drops it, both after the space's row; each conflicts with either write's
//!   lock, so each is wholly before a write or wholly after it.
//!
//! **Reading through.** Someone who joins a cord, or comes to see a space of
//! it, starts with nothing unread there: their read marker
//! ([`crate::cord_read_marker_queries`]) moves up to the counter. Which kinds
//! do so is [`crate::cord_kinds::CordKinds`]' to say.
//!
//! A join ([`query_cord_space_read_all`], from an invite accept, which holds
//! the cord's row lock and has just granted the joiner their role) reads the
//! cord's live spaces of the kind and their counters with no lock and upserts
//! the joiner's markers. Its inserts take foreign-key `KEY SHARE` locks on
//! the joiner's actor row, which the grant's insert already holds, and on
//! each space's cell, which a space delete's `FOR NO KEY UPDATE` doesn't
//! conflict with; the marker rows it may update are the joiner's own. So it
//! adds no edge: a space create waits on the cord's lock and starts the
//! joiner at `0`, a delete that commits first leaves its space out (a later
//! one finds the marker beside what was written there, where markers stay),
//! and writes that commit after the insert's snapshot land past the marker,
//! unread, which is what they are to the joiner.
//!
//! Someone who gains one space ([`query_cord_space_read_through`]) may be
//! mid-purge, since a purge doesn't take the cord's lock (its account held
//! `FOR UPDATE`, its actor row deleted, uncommitted). So it locks the actors'
//! accounts `FOR KEY SHARE` in id order first (a lock the caller may already
//! hold, a stronger one included: a no-op then), waiting out such a purge,
//! then upserts, in one statement, the markers of those whose actors still
//! exist. The upsert key-shares those actors, whose accounts it holds, and
//! the space's cell, which the caller holds; the marker rows it may update
//! are theirs. `FOR KEY SHARE` meets only a purge's `FOR UPDATE`, and a purge
//! never waits on a cord's row, a space's, or a counter, so waiting on it
//! holding them closes no cycle.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_read_marker_queries::cord_read_marker_upsert_sql;
use crate::cord_space_queries::{CORD_SPACE_CELL_KIND, CordSpaceKind, LIVE_SPACES_OF_CORD};

/// The space kinds whose spaces have a counter, a closed set: each names its
/// table, so no SQL here is built from input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordCountedKind {
    /// Numbers a chat space's messages.
    Chat,
    /// Numbers a forum space's threads and posts.
    Forum,
}

impl CordCountedKind {
    /// The counted kind a space of `kind` is; `None` for a line, which keeps
    /// nothing to number.
    #[must_use]
    pub const fn of(kind: CordSpaceKind) -> Option<Self> {
        match kind {
            CordSpaceKind::Line => None,
            CordSpaceKind::Chat => Some(Self::Chat),
            CordSpaceKind::Forum => Some(Self::Forum),
        }
    }

    /// The space kind it is.
    #[must_use]
    pub const fn kind(self) -> CordSpaceKind {
        match self {
            Self::Chat => CordSpaceKind::Chat,
            Self::Forum => CordSpaceKind::Forum,
        }
    }

    /// Its counters' table, `space_id` and `last_seq` among its columns.
    pub(crate) const fn table(self) -> &'static str {
        match self {
            Self::Chat => "cord_chat_space",
            Self::Forum => "cord_forum_space",
        }
    }

    /// The table of what's written in its spaces, `id`, `space_id`, and
    /// `author_id` among its columns.
    pub(crate) const fn written_table(self) -> &'static str {
        match self {
            Self::Chat => "cord_chat_message",
            Self::Forum => "cord_forum_post",
        }
    }
}

/// Make the counter row of the new space `space_id` of the kind `counted`, in
/// the transaction that creates the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_counter_create<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    space_id: Uuid,
) -> Result<(), CellError> {
    let sql = format!("INSERT INTO {} (space_id) VALUES ($1)", counted.table());
    client.execute(&sql, &[&space_id]).await?;
    Ok(())
}

/// Drop the counter row of the space `space_id`, in the transaction that
/// deletes the space.
///
/// A write waiting at the counter is ordered before the delete, and one after
/// it finds no counter (module doc §Locks). What was written stays.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_counter_delete<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    space_id: Uuid,
) -> Result<(), CellError> {
    let sql = format!("DELETE FROM {} WHERE space_id = $1", counted.table());
    client.execute(&sql, &[&space_id]).await?;
    Ok(())
}

/// Lock the space `space_id`'s counter `FOR UPDATE`.
///
/// A change to who sees the space takes it, holding the space's row (module
/// doc §Locks), so every write's push reads its audience wholly before the
/// change or wholly after it. A space with no counter (deleted) locks
/// nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_counter_audience_lock<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    space_id: Uuid,
) -> Result<(), CellError> {
    let sql = format!(
        "SELECT 1 FROM {} WHERE space_id = $1 FOR UPDATE",
        counted.table()
    );
    client.query_opt(&sql, &[&space_id]).await?;
    Ok(())
}

/// The newest number the space `space_id` has given out, `0` before the
/// first; `None` when it has no counter (deleted). A plain read with no lock.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_counter_last_seq<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    space_id: Uuid,
) -> Result<Option<i64>, CellError> {
    let sql = format!(
        "SELECT last_seq FROM {} WHERE space_id = $1",
        counted.table()
    );
    Ok(client
        .query_opt(&sql, &[&space_id])
        .await?
        .map(|row| row.get(0)))
}

/// Move the actor `actor_id`'s read marker in every live space of the kind
/// `counted` of the cord `cord_id` up to its newest number, in one statement.
///
/// The accept that brings them into the cord calls it once their grant lands
/// (`crate::cord_kinds::CordKinds::member_joined_rows`), so a newcomer starts
/// with nothing unread, and a former member coming back is moved forward past
/// what was written while they were away. A space with nothing written yet
/// gets no row, which reads the same.
///
/// No gate: the caller has just made the actor a member, in its own
/// transaction. The locks are the module doc's (§Reading through).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_read_all<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CellError> {
    let sql = cord_read_marker_upsert_sql(&format!(
        "SELECT $3, s.space_id, s.last_seq
         FROM {} s JOIN cell c ON c.id = s.space_id
         WHERE {LIVE_SPACES_OF_CORD} AND s.last_seq > 0",
        counted.table(),
    ));
    client
        .execute(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &actor_id])
        .await?;
    Ok(())
}

/// Move the read markers of `actor_ids` in the space `space_id` up to its
/// newest number.
///
/// Someone who comes to see the space (added to its list, the space opened,
/// or promoted from member past its list) starts with nothing unread in it,
/// as a joiner does ([`query_cord_space_read_all`]).
///
/// No gate: the caller has just let the actors see the space, in its own
/// transaction, holding the cord's row and the space's row, and, for a change
/// to who sees the space, its counter, so the newest number read is the
/// newest there is. A promotion doesn't hold the counter: a write committing
/// meanwhile lands past the marker, unread, which it is to them. A space with
/// nothing written yet gets no rows, which reads the same. A purge of one of
/// the actors is waited out, and they're then left out (module doc §Reading
/// through).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_read_through<C: GenericClient + ?Sized>(
    client: &C,
    counted: CordCountedKind,
    space_id: Uuid,
    actor_ids: &[Uuid],
) -> Result<(), CellError> {
    if actor_ids.is_empty() {
        return Ok(());
    }
    let last_seq = query_cord_space_counter_last_seq(client, counted, space_id)
        .await?
        .unwrap_or(0);
    if last_seq == 0 {
        return Ok(());
    }
    client
        .query(
            "SELECT a.id FROM account a
             WHERE a.id IN (SELECT ac.account_id FROM actor ac WHERE ac.id = ANY($1))
             ORDER BY a.id
             FOR KEY SHARE",
            &[&actor_ids],
        )
        .await?;
    // under the locks, an actor whose purge committed while one waited is gone
    let sql =
        cord_read_marker_upsert_sql("SELECT ac.id, $2, $3 FROM actor ac WHERE ac.id = ANY($1)");
    client
        .execute(&sql, &[&actor_ids, &space_id, &last_seq])
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_counted_kind_is_its_space_kind() {
        assert_eq!(CordCountedKind::of(CordSpaceKind::Line), None);
        for (counted, table) in [
            (CordCountedKind::Chat, "cord_chat_space"),
            (CordCountedKind::Forum, "cord_forum_space"),
        ] {
            assert_eq!(CordCountedKind::of(counted.kind()), Some(counted));
            assert_eq!(counted.table(), table);
        }
    }
}
