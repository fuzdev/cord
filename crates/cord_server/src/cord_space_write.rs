//! The steps every write to a persisted space takes before its own, whatever
//! the kind, so none reaches the space's counter past its gate, or learns
//! whom to push to without checking its writer again.
//!
//! 1. [`query_cord_space_write_gate`]: the writer's account row `FOR KEY
//!    SHARE`, then the gate ([`crate::cord_space_gate`]), answering the
//!    writer's role.
//! 2. What the write locks that must come before the counter, if anything: a
//!    create's files, a body's mentioned accounts
//!    ([`crate::cord_mention_queries`] §Locks), a delete's author's account
//!    ([`query_cord_space_write_author_lock`]).
//! 3. The counter, in the mode of what the write does, then the writer checked
//!    again against the space's audience, which this step answers
//!    ([`CordPushAudience`]): [`query_cord_space_write_lock_to_number`] for a
//!    write that takes a number, which then takes it
//!    ([`query_cord_space_next_seq`] for a new message), or
//!    [`query_cord_space_write_lock_to_change`] for a change to a row already
//!    numbered that takes none. Every write to a forum takes one, a change
//!    included ([`crate::cord_forum_queries`] §Change numbers), so only chat's
//!    changes lock to change.
//!
//! Each step takes what the one before it answered, so the order holds by
//! type (that step 2 comes before the counter, and that all run in one
//! transaction, is the caller's to keep). A read set takes only the first,
//! since its marker's row is its actor's own.
//!
//! **Locks.** The steps take no cord lock and add nothing to the membership
//! changes' order (`cord_member_queries`).
//!
//! The account row comes first because the spine's purge holds it `FOR
//! UPDATE` before it deletes the account's actors (the spine's contract in
//! `fuz_auth::account_queries`): a purge that commits first is waited out, and
//! the gate then finds no member, while a write that holds the row first makes
//! the purge wait until it commits, after which the purge's cascade nulls the
//! new row's `author_id` like the rest. `FOR KEY SHARE` conflicts with nothing
//! else the spine takes on the row, so a write never waits on a login or a
//! soft delete.
//!
//! The counter orders the space's writes
//! ([`crate::cord_space_counter_queries`] §Locks). Taking a number takes it
//! `FOR NO KEY UPDATE`: numbering writes to one space run one at a time from
//! there to commit, and those to different spaces don't meet, so a lookup of a
//! nonce under it is exact (a repeat sees the first once that commits, and
//! takes no number, leaving no gap). Changing a row with no number takes it
//! `FOR KEY SHARE`, which doesn't conflict with a numbering write's, so such a
//! change never waits on one.
//!
//! **The re-check.** The gate read came before the counter, which a change to
//! who sees the space locks too
//! (`crate::cord_kinds::CordKinds::lock_space_audience`). A change that
//! committed while the write waited there (a list removal, restricting the
//! space, a demotion) is seen only once the write holds the counter, so the
//! audience is read then, and a writer it no longer admits is
//! [`CordSpaceGateError::SpaceNotFound`], as the gate would answer after the
//! change, a repeat of a nonce included: nothing lands, or is changed, by
//! someone who can no longer see the space. A change that comes after waits
//! for the write to commit, so the audience is exact for its push.
//!
//! **A space delete** drops the counter row in its transaction, after locking
//! the space's cell (`FOR NO KEY UPDATE`, which a written row's foreign-key
//! `KEY SHARE` on the cell doesn't conflict with, so a write never waits on
//! the delete holding anything it needs). A write that reached the counter
//! first, in either mode, makes the delete wait, and lands before it; one that
//! reaches it after the delete commits finds no counter and is
//! [`CordSpaceGateError::SpaceNotFound`], even if its gate read saw the space
//! live. So nothing is written or changed in a space after its delete.
//!
//! **A membership change** that commits before the gate's read is honored. One
//! that commits after it takes no lock a write holds (a demotion that closes a
//! restricted space aside) and doesn't stop a write to an open space: the two
//! serialize as the write first, and the cord set's publish fence holds the
//! write's push until the change's eviction has run ([`crate::cord_sets`]).
//! In a restricted space the re-check reads the
//! viewers afresh, so one that commits before it refuses the write.
//!
//! **Approval.** A write that may wait ([`crate::cord_approval`]) locks its
//! counter through [`query_cord_space_write_route_to_number`] or
//! [`query_cord_space_write_route_to_change`], which read the switches under
//! the counter beside the audience, weigh the writer's exemption (the gate's
//! read of their role), and answer a [`CordSpaceRoute`]: `Write`, the
//! numbering or audience the write goes on with, or `Hold`, the same held
//! inside a [`CordSpaceHolding`], which gives it up only to
//! [`CordSpaceHolding::take`]. Taking spends a [`CordHoldTaking`], which only
//! approval makes, and deletes the hold it names under the counter (the hold's
//! row is lib.rs §Lock order, after step 10). So no write that waits reaches its
//! number or its row but through approving its hold, and approval, writing as
//! the author through the same route, asks the question once: its answer
//! decides nothing but whether a hold is taken as well
//! ([`CordSpaceRoute::approved`]). A write that never waits (a delete, a
//! reaction, a forum's pin or lock) locks its counter through
//! [`query_cord_space_write_lock_to_number`] or
//! [`query_cord_space_write_lock_to_change`], asking nothing.
//!
//! Call these inside one transaction; the locks are held until it ends.

use deadpool_postgres::GenericClient;
use fuz_auth::RequestActorContext;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_approval::{cord_post_exempt, cord_post_waits, query_cord_approval_switches};
use crate::cord_authz::CordRole;
use crate::cord_hold_queries::{CordHoldError, CordHoldTaking, query_cord_hold_take};
use crate::cord_sets::CordPushAudience;
use crate::cord_space_counter_queries::CordCountedKind;
use crate::cord_space_gate::{CordSpaceGateError, query_cord_space_for_member};
use crate::cord_space_queries::query_cord_space_viewers;

/// Who writes, and where: the actor and their account, and the space and cord
/// the write names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordSpaceWriter {
    pub cord_id: Uuid,
    pub space_id: Uuid,
    /// The writing actor.
    pub actor_id: Uuid,
    /// The writing actor's account.
    pub account_id: Uuid,
}

impl CordSpaceWriter {
    /// The request's actor, writing to the space `space_id` of the cord
    /// `cord_id`.
    #[must_use]
    pub const fn of_request(auth: &RequestActorContext, cord_id: Uuid, space_id: Uuid) -> Self {
        Self {
            cord_id,
            space_id,
            actor_id: auth.actor.id,
            account_id: auth.account.id,
        }
    }
}

/// A write past its gate: its writer's account is locked, and they're a
/// member who saw the space as the gate read it. Made only by
/// [`query_cord_space_write_gate`], and what the counter's locks take.
#[derive(Debug)]
#[must_use = "a write goes on to lock its space's counter"]
pub struct CordSpaceWriteGated {
    writer: CordSpaceWriter,
    counted: CordCountedKind,
    role: CordRole,
}

impl CordSpaceWriteGated {
    /// The writer's role in the cord, as the gate read it, which moderation
    /// weighs.
    #[must_use]
    pub const fn role(&self) -> CordRole {
        self.role
    }
}

/// A space's counter held to take a number from it. Made only by
/// [`query_cord_space_write_lock_to_number`].
#[derive(Debug)]
pub struct CordSpaceNumbering {
    /// Who the write's push may reach, its writer among them.
    pub audience: CordPushAudience,
    space_id: Uuid,
    counted: CordCountedKind,
}

impl CordSpaceNumbering {
    /// The space whose counter is held.
    #[must_use]
    pub const fn space_id(&self) -> Uuid {
        self.space_id
    }
}

/// Lock `writer`'s account row `FOR KEY SHARE`, then pass the gate of the
/// space they name, a space of the kind `counted`: a write's first step
/// (module doc).
///
/// # Errors
///
/// [`CordSpaceGateError::CordNotFound`] when the account is purged or the
/// actor isn't in the cord, [`CordSpaceGateError::SpaceNotFound`] when the
/// cord holds no such space of the kind they see, or a driver failure.
pub async fn query_cord_space_write_gate<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    counted: CordCountedKind,
) -> Result<CordSpaceWriteGated, CordSpaceGateError> {
    // a purge that holds the account is waited out, and its account is gone
    client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&writer.account_id],
        )
        .await
        .map_err(CellError::Db)?
        .ok_or(CordSpaceGateError::CordNotFound)?;
    let (_, role) = query_cord_space_for_member(
        client,
        writer.cord_id,
        writer.space_id,
        writer.actor_id,
        counted.kind(),
    )
    .await?;
    Ok(CordSpaceWriteGated {
        writer: *writer,
        counted,
        role,
    })
}

/// Lock `FOR KEY SHARE` the account that wrote the row `id` of the space, a
/// delete's step between the gate and the counter.
///
/// A purge of the author writes the row, so the delete waits it out before
/// the counter, or makes it wait, never meeting it at the row. The author is
/// read unlocked, then locked: a purge that commits meanwhile is waited out
/// here, holding nothing it writes, and nulls the author the caller then
/// reads under the counter. A row the space doesn't hold, or one whose author
/// is purged, locks nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_write_author_lock<C: GenericClient + ?Sized>(
    client: &C,
    gated: &CordSpaceWriteGated,
    id: Uuid,
) -> Result<(), CellError> {
    let sql = format!(
        "SELECT a.account_id FROM {} w
         JOIN actor a ON a.id = w.author_id
         WHERE w.id = $1 AND w.space_id = $2",
        gated.counted.written_table(),
    );
    let Some(author) = client
        .query_opt(&sql, &[&id, &gated.writer.space_id])
        .await?
    else {
        return Ok(());
    };
    let account_id: Uuid = author.get(0);
    client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?;
    Ok(())
}

/// Lock the space's counter `FOR NO KEY UPDATE`, to take a number, asking
/// nothing of approval.
///
/// It checks the writer again against the space's audience (module doc §The
/// re-check). A forum's delete and thread update take it, which never wait
/// (module doc §Approval).
///
/// # Errors
///
/// [`CordSpaceGateError::SpaceNotFound`] when the space was deleted, or closed
/// to the writer, since the gate's read, or a driver failure.
pub async fn query_cord_space_write_lock_to_number<C: GenericClient + ?Sized>(
    client: &C,
    gated: CordSpaceWriteGated,
) -> Result<CordSpaceNumbering, CordSpaceGateError> {
    let (space_id, counted) = (gated.writer.space_id, gated.counted);
    let (audience, _) = lock_counter(client, gated, "FOR NO KEY UPDATE").await?;
    Ok(CordSpaceNumbering {
        audience,
        space_id,
        counted,
    })
}

/// Where a write goes once its counter is held and approval asked (module
/// doc §Approval): on, or to wait.
#[derive(Debug)]
#[must_use = "a write goes on, or waits"]
pub enum CordSpaceRoute<T> {
    /// The write goes on with what it holds.
    Write(T),
    /// The write waits: what it holds is given up only to taking a hold.
    Hold(CordSpaceHolding<T>),
}

impl<T> CordSpaceRoute<T> {
    /// The approval path's: whichever way the question came out, take the
    /// hold `taking` names for `writer`, its author, then go on (module doc
    /// §Approval). Answering `Write` (the author exempt now, or the switches
    /// turned off) changes nothing but that the hold was asked for twice.
    ///
    /// # Errors
    ///
    /// As [`CordSpaceHolding::take`].
    pub async fn approved<C: GenericClient + ?Sized>(
        self,
        client: &C,
        writer: &CordSpaceWriter,
        taking: &CordHoldTaking,
    ) -> Result<T, CordHoldError> {
        match self {
            Self::Write(held) => {
                query_cord_hold_take(client, writer, taking).await?;
                Ok(held)
            }
            Self::Hold(holding) => holding.take(client, taking).await,
        }
    }
}

/// A write that waits, what it held kept from it (module doc §Approval).
#[derive(Debug)]
pub struct CordSpaceHolding<T> {
    held: T,
    writer: CordSpaceWriter,
}

impl<T> CordSpaceHolding<T> {
    /// Who writes, and where: what the hold is kept under.
    #[must_use]
    pub const fn writer(&self) -> &CordSpaceWriter {
        &self.writer
    }

    /// Take the hold `taking` names, the writer's own, at the revision its
    /// decider read, and answer what the write held: the one way past a
    /// hold (module doc §Approval).
    ///
    /// # Errors
    ///
    /// [`CordHoldError::NotFound`] when it isn't the writer's open hold in
    /// the space, [`CordHoldError::Changed`] when its words changed since,
    /// or a driver failure.
    pub async fn take<C: GenericClient + ?Sized>(
        self,
        client: &C,
        taking: &CordHoldTaking,
    ) -> Result<T, CordHoldError> {
        query_cord_hold_take(client, &self.writer, taking).await?;
        Ok(self.held)
    }
}

impl CordSpaceHolding<CordSpaceNumbering> {
    /// Who a push about the space may reach, as read under the counter.
    #[must_use]
    pub const fn audience(&self) -> &CordPushAudience {
        &self.held.audience
    }
}

impl CordSpaceHolding<CordPushAudience> {
    /// Who a push about the space may reach, as read under the counter.
    #[must_use]
    pub const fn audience(&self) -> &CordPushAudience {
        &self.held
    }
}

impl CordSpaceRoute<CordSpaceNumbering> {
    /// Who a push about the space may reach, whichever the route.
    #[must_use]
    pub const fn audience(&self) -> &CordPushAudience {
        match self {
            Self::Write(numbering) => &numbering.audience,
            Self::Hold(holding) => holding.audience(),
        }
    }
}

/// Lock the space's counter `FOR NO KEY UPDATE`, to take a number, check the
/// writer again against the space's audience, then ask whether the write
/// waits (module doc §Approval).
///
/// # Errors
///
/// As [`query_cord_space_write_lock_to_number`].
pub async fn query_cord_space_write_route_to_number<C: GenericClient + ?Sized>(
    client: &C,
    gated: CordSpaceWriteGated,
) -> Result<CordSpaceRoute<CordSpaceNumbering>, CordSpaceGateError> {
    let (writer, counted) = (gated.writer, gated.counted);
    let (audience, waits) = lock_counter(client, gated, "FOR NO KEY UPDATE").await?;
    let numbering = CordSpaceNumbering {
        audience,
        space_id: writer.space_id,
        counted,
    };
    Ok(route(numbering, writer, waits))
}

/// Lock the space's counter `FOR KEY SHARE`, to change a row already
/// numbered, check the writer again against the space's audience, then ask
/// whether the change waits (module doc §Approval).
///
/// # Errors
///
/// As [`query_cord_space_write_lock_to_number`].
pub async fn query_cord_space_write_route_to_change<C: GenericClient + ?Sized>(
    client: &C,
    gated: CordSpaceWriteGated,
) -> Result<CordSpaceRoute<CordPushAudience>, CordSpaceGateError> {
    let writer = gated.writer;
    let (audience, waits) = lock_counter(client, gated, "FOR KEY SHARE").await?;
    Ok(route(audience, writer, waits))
}

/// The route a write takes once it's asked whether it `waits`.
const fn route<T>(held: T, writer: CordSpaceWriter, waits: bool) -> CordSpaceRoute<T> {
    if waits {
        CordSpaceRoute::Hold(CordSpaceHolding { held, writer })
    } else {
        CordSpaceRoute::Write(held)
    }
}

/// Lock the space's counter `FOR KEY SHARE`, to change a row already numbered,
/// then check the writer again against the space's audience.
///
/// Answers that audience, who the change's push may reach (module doc §The
/// re-check).
///
/// # Errors
///
/// As [`query_cord_space_write_lock_to_number`].
pub async fn query_cord_space_write_lock_to_change<C: GenericClient + ?Sized>(
    client: &C,
    gated: CordSpaceWriteGated,
) -> Result<CordPushAudience, CordSpaceGateError> {
    Ok(lock_counter(client, gated, "FOR KEY SHARE").await?.0)
}

/// Take the space's next number from its counter, which `numbering` holds.
///
/// Chat's alone: a forum's post takes its change number in the same update
/// ([`crate::cord_forum_queries`] §Change numbers).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_space_next_seq<C: GenericClient + ?Sized>(
    client: &C,
    numbering: &CordSpaceNumbering,
) -> Result<i64, CellError> {
    let sql = format!(
        "UPDATE {} SET last_seq = last_seq + 1
         WHERE space_id = $1
         RETURNING last_seq",
        numbering.counted.table(),
    );
    Ok(client.query_one(&sql, &[&numbering.space_id]).await?.get(0))
}

/// Lock the counter in the mode `lock` names, then read the space's audience
/// and refuse a writer it leaves out, then read the approval switches and
/// answer whether a post by this writer waits: every counter lock's one
/// body.
async fn lock_counter<C: GenericClient + ?Sized>(
    client: &C,
    gated: CordSpaceWriteGated,
    lock: &'static str,
) -> Result<(CordPushAudience, bool), CordSpaceGateError> {
    let CordSpaceWriter {
        cord_id,
        space_id,
        actor_id,
        ..
    } = gated.writer;
    // a live space of a counted kind has its counter; a delete that committed
    // since the gate's read took it away
    let sql = format!(
        "SELECT 1 FROM {} WHERE space_id = $1 {lock}",
        gated.counted.table(),
    );
    client
        .query_opt(&sql, &[&space_id])
        .await
        .map_err(CellError::Db)?
        .ok_or(CordSpaceGateError::SpaceNotFound)?;
    let audience = query_cord_space_audience(client, cord_id, space_id).await?;
    if !audience.reaches(actor_id) {
        return Err(CordSpaceGateError::SpaceNotFound);
    }
    let switches = query_cord_approval_switches(client, space_id).await?;
    Ok((
        audience,
        cord_post_waits(switches, cord_post_exempt(gated.role)),
    ))
}

/// Who a push about the space `space_id` of the cord `cord_id` may reach now:
/// everyone in the cord while the space is open, else its viewers
/// ([`query_cord_space_viewers`]). A space whose row is missing is read as
/// closed, and has none.
async fn query_cord_space_audience<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
) -> Result<CordPushAudience, CellError> {
    let open = client
        .query_opt(
            "SELECT COALESCE((c.data->>'restricted')::boolean, false) FROM cell c
             WHERE c.id = $1",
            &[&space_id],
        )
        .await?
        .is_some_and(|row| !row.get::<_, bool>(0));
    if open {
        return Ok(CordPushAudience::Everyone);
    }
    Ok(CordPushAudience::Actors(
        query_cord_space_viewers(client, cord_id, space_id).await?,
    ))
}
