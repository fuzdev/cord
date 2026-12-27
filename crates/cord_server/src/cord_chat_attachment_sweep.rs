//! The attachment sweep, which erases the bytes of files no message carries
//! and no held post does, and the words and files of posts refused long
//! enough ago.
//!
//! A message's files are facts in the spine's fact store
//! ([`crate::cord_chat_attachment_queries`]). A delete drops the message's
//! `cord_chat_attachment` rows but leaves the bytes, and an upload that's
//! never sent leaves a fact no message names. This sweep deletes those facts
//! and their files once they've gone untouched for
//! [`CORD_CHAT_ATTACHMENT_SWEEP_GRACE`].
//!
//! [`crate::runtime::run_app`] runs [`spawn_cord_chat_attachment_sweep`]
//! beside the server, with a database, on the spine's periodic task loop
//! ([`fuz_http::spawn_periodic`]): a pass at startup, after migrations, then
//! one every [`CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL`], until shutdown, unless
//! the server's [`CordChatAttachmentSweepSchedule`] is `Off`.
//!
//! **One pass** ([`cord_chat_attachment_sweep_pass`]) first erases the
//! refused holds kept past
//! [`CORD_HOLD_REFUSED_KEEP_SECONDS`](crate::cord_hold_queries::CORD_HOLD_REFUSED_KEEP_SECONDS)
//! since their refusal, in a transaction of its own
//! ([`crate::cord_hold_queries::query_cord_holds_refused_expire`]), so the
//! files they carried are orphans by the time the rest reads, and a lock
//! that expiry takes on a hold is never held while the orphan sweep waits on
//! a fact. The rest is one transaction:
//!
//! 1. It reads whether `cord_chat_attachment` exists (`to_regclass`, which
//!    takes no lock). The table is chat's, and a binary that doesn't mount
//!    chat still finds it wherever chat once migrated, its rows kept: they
//!    still name their facts, so the sweep names the table whenever it
//!    exists, never by what's mounted. A sweep not told of it would fail on
//!    its `RESTRICT` foreign key, deleting nothing.
//! 2. With the table, it drops the attachment rows left on deleted messages:
//!    a delete drops a message's rows in its transaction, but a binary from
//!    before that rule (one a rollback put back) deleted messages without
//!    them, and a row keeps its fact whatever its message. No verb reads
//!    them (a tombstone answers no files).
//! 3. It runs the fact store's orphan sweep
//!    ([`fuz_fact::query_orphan_facts_delete`]) past a cutoff of now, by the
//!    database's clock, less the grace, with `cord_hold_attachment.hash`, a
//!    held post's files, always as a reference
//!    ([`CORD_HOLD_ATTACHMENT_FACT_REFERENCE`]), and
//!    `cord_chat_attachment.hash` when that table exists
//!    ([`CORD_CHAT_ATTACHMENT_FACT_REFERENCE`]). A fact goes when no live
//!    cell's refs, no attachment row, and no held post name it, and neither
//!    it nor any holder's put is within the grace: an upload never sent goes
//!    a grace after it was put, and a deleted message's file a grace after
//!    its last put, so a file put again by anyone stays a grace longer. A
//!    create naming a file swept meanwhile is refused
//!    `cord_chat_attachment_not_held`, as for one never put, and the client
//!    uploads it again.
//!
//! Once the transaction commits, [`fuz_fact::unlink_deleted_fact_files`]
//! unlinks each deleted fact's file under the facts directory (an embedded
//! fact had its bytes in its row). It skips a hash that has a `fact` row
//! again by then (the same bytes put again since the delete, whose file is
//! that put's) and logs a file it can't remove. Its unlinks, once started,
//! run to the end even when a shutdown drops the pass. Its doc has the rest
//! it leaves alone and the one window where a put can lose its file. A commit
//! that fails after landing, or a crash between the commit and the unlinks,
//! leaves those files on disk with no row: unreachable, never served, and
//! taking space only.
//!
//! **Locks.** The pass takes no cord lock and waits on no writer of a fact:
//!
//! - A message create naming files takes their `fact` rows `FOR KEY SHARE`
//!   before it reads possession, and its attachment rows' inserts take them
//!   again for their foreign key. The orphan sweep locks its candidates `FOR
//!   UPDATE SKIP LOCKED`, which conflicts, so a fact a create in flight
//!   holds is skipped this pass; a create reaching a fact the sweep holds
//!   waits, then finds it and its holders gone and is refused as above.
//! - A message delete drops its message's attachment rows, which takes no
//!   lock on `fact`. The leftover-row delete reads only messages already
//!   deleted, and a delete of one changes nothing and touches none of its
//!   rows, so the two never meet; the rows a delete in flight is dropping
//!   are on a live message, which step 2 doesn't read.
//! - A purge deletes its actors' `fact_holder` rows by cascade, rows the
//!   orphan sweep's delete cascades into too; the spine's sweep takes the
//!   holders' accounts `FOR KEY SHARE` first, so a purge is waited out
//!   rather than met midway (`fuz_fact::query_orphan_facts_delete` §Locks).
//!   No purge cascade reaches `cord_chat_attachment`, so step 2's row locks
//!   meet no purge, and a purge holds nothing the pass waits on past the
//!   account.
//!
//! Failures never stop the server: a failed pass is logged at `warn` and
//! the next tick tries again.

use std::path::{Path, PathBuf};
use std::time::Duration;

use deadpool_postgres::Pool;
use fuz_cell::CellError;
use fuz_db::{DbError, commit_checked};
use fuz_fact::{FactError, FactReferenceColumn, OrphanFact, unlink_deleted_fact_files};
use fuz_http::CancellationToken;
use tokio::task::JoinHandle;

use crate::cord_hold_queries::query_cord_holds_refused_expire;

/// How often the attachment sweep runs after its startup pass (an hour).
pub const CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL: Duration = Duration::from_hours(1);

/// How long a file no message carries is kept past its last put (a day), so
/// an upload has time to be sent and a pass never races a fresh one.
pub const CORD_CHAT_ATTACHMENT_SWEEP_GRACE: Duration = Duration::from_hours(24);

/// The reference the orphan sweep is told of while `cord_chat_attachment`
/// exists: a message's file keeps its fact.
pub const CORD_CHAT_ATTACHMENT_FACT_REFERENCE: FactReferenceColumn = FactReferenceColumn {
    table: "cord_chat_attachment",
    column: "hash",
};

/// The reference the orphan sweep is always told of: a held post's file keeps
/// its fact until the hold is decided ([`crate::cord_hold_queries`]). The
/// table is the base chain's, so it always exists.
pub const CORD_HOLD_ATTACHMENT_FACT_REFERENCE: FactReferenceColumn = FactReferenceColumn {
    table: "cord_hold_attachment",
    column: "hash",
};

/// Whether a server runs the attachment sweep beside itself, and how often.
///
/// A required choice, as the invite sweep's is: `cordd` runs it
/// [`Every`](Self::Every) [`CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL`], and
/// `testing_cordd` turns it [`Off`](Self::Off), so no pass deletes beside the
/// cross-backend suites; the database suites drive the pass directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordChatAttachmentSweepSchedule {
    /// A pass when the server starts serving, then one per `interval`,
    /// which must be nonzero.
    Every { interval: Duration },
    /// No sweep.
    Off,
}

/// What one pass swept.
#[derive(Debug, Clone, Default)]
pub struct CordChatAttachmentSwept {
    /// Refused holds whose words and files were erased, kept past their
    /// time.
    pub refused_expired: u64,
    /// Attachment rows dropped from deleted messages.
    pub leftover_rows: u64,
    /// The facts deleted, in hash order.
    pub facts: Vec<OrphanFact>,
    /// The files unlinked after the commit.
    pub files_unlinked: usize,
}

impl CordChatAttachmentSwept {
    /// The bytes the deleted facts held.
    #[must_use]
    pub fn bytes(&self) -> i64 {
        self.facts.iter().map(|fact| fact.size).sum()
    }
}

/// Why a pass failed. Nothing it deleted is unlinked, and the transaction
/// rolls back, unless the commit itself is what failed; an expiry already
/// committed stands.
#[derive(Debug, thiserror::Error)]
pub enum CordChatAttachmentSweepError {
    /// No connection from the pool.
    #[error("no database connection")]
    Pool(#[from] deadpool_postgres::PoolError),
    /// A statement of cord's own failed.
    #[error("a sweep statement failed")]
    Query(#[from] fuz_db::tokio_postgres::Error),
    /// The refused holds' expiry failed past the driver.
    #[error("the refused holds' expiry failed")]
    Hold(#[source] CellError),
    /// The fact store's orphan sweep failed.
    #[error("the orphan fact sweep failed")]
    Fact(#[from] FactError),
    /// The `COMMIT` failed, or [`commit_checked`]'s pre-commit probe found
    /// the transaction aborted and rolled it back.
    #[error("commit failed")]
    Commit(#[source] DbError),
}

/// Spawn the attachment sweep, which runs until `shutdown` is cancelled: a
/// pass now, then one every `interval`, each over the facts under
/// `facts_dir` with [`CORD_CHAT_ATTACHMENT_SWEEP_GRACE`].
///
/// Shutdown drops a pass in progress, which rolls back unless it has
/// committed; its unlinks, once started, run to the end. The handle resolves
/// once the sweep has stopped.
///
/// # Panics
///
/// If `interval` is zero, or when called outside a tokio runtime.
pub fn spawn_cord_chat_attachment_sweep(
    pool: Pool,
    facts_dir: PathBuf,
    interval: Duration,
    shutdown: CancellationToken,
) -> JoinHandle<()> {
    fuz_http::spawn_periodic("cord attachment sweep", interval, shutdown, move || {
        let pool = pool.clone();
        let facts_dir = facts_dir.clone();
        async move {
            let swept = cord_chat_attachment_sweep_pass(
                &pool,
                &facts_dir,
                CORD_CHAT_ATTACHMENT_SWEEP_GRACE,
            )
            .await?;
            if swept.refused_expired > 0 || swept.leftover_rows > 0 || !swept.facts.is_empty() {
                tracing::info!(
                    refused_expired = swept.refused_expired,
                    leftover_rows = swept.leftover_rows,
                    facts = swept.facts.len(),
                    bytes = swept.bytes(),
                    files_unlinked = swept.files_unlinked,
                    "swept the chat files no message carries"
                );
            }
            Ok::<(), CordChatAttachmentSweepError>(())
        }
    })
}

/// One pass (module doc).
///
/// Erase the refused holds kept past their time and commit, then drop the
/// attachment rows left on deleted messages, delete the facts nothing
/// references and no one has put within `grace`, commit, then unlink their
/// files under `facts_dir`.
///
/// # Errors
///
/// [`CordChatAttachmentSweepError`] when the pool, a statement, the orphan
/// sweep, or the commit fails; nothing is unlinked then.
pub async fn cord_chat_attachment_sweep_pass(
    pool: &Pool,
    facts_dir: &Path,
    grace: Duration,
) -> Result<CordChatAttachmentSwept, CordChatAttachmentSweepError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let refused_expired = query_cord_holds_refused_expire(&tx)
        .await
        .map_err(|e| match e {
            CellError::Db(e) => CordChatAttachmentSweepError::Query(e),
            other => CordChatAttachmentSweepError::Hold(other),
        })?;
    commit_checked(tx)
        .await
        .map_err(CordChatAttachmentSweepError::Commit)?;
    let tx = client.transaction().await?;
    // dropping `tx` uncommitted rolls it back
    let has_attachments: bool = tx
        .query_one(
            "SELECT to_regclass('cord_chat_attachment') IS NOT NULL",
            &[],
        )
        .await?
        .get(0);
    let (references, leftover_rows): (&[FactReferenceColumn], u64) = if has_attachments {
        let leftover_rows = tx
            .execute(
                "DELETE FROM cord_chat_attachment
                 WHERE EXISTS (
                   SELECT 1 FROM cord_chat_message m
                   WHERE m.id = cord_chat_attachment.message_id AND m.deleted_at IS NOT NULL
                 )",
                &[],
            )
            .await?;
        (
            &[
                CORD_HOLD_ATTACHMENT_FACT_REFERENCE,
                CORD_CHAT_ATTACHMENT_FACT_REFERENCE,
            ],
            leftover_rows,
        )
    } else {
        (&[CORD_HOLD_ATTACHMENT_FACT_REFERENCE], 0)
    };
    let cutoff: String = tx
        .query_one(
            "SELECT (NOW() - make_interval(secs => $1))::text",
            &[&grace.as_secs_f64()],
        )
        .await?
        .get(0);
    let facts = fuz_fact::query_orphan_facts_delete(&tx, references, &cutoff).await?;
    commit_checked(tx)
        .await
        .map_err(CordChatAttachmentSweepError::Commit)?;
    for fact in &facts {
        tracing::debug!(hash = fact.hash, size = fact.size, "swept a chat file");
    }
    let files_unlinked = unlink_deleted_fact_files(&client, facts_dir, &facts).await;
    Ok(CordChatAttachmentSwept {
        refused_expired,
        leftover_rows,
        facts,
        files_unlinked,
    })
}
