//! The attachment sweep, which erases the bytes of files no message carries.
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
//! **One pass** ([`cord_chat_attachment_sweep_pass`]) is one transaction:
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
//!    database's clock, less the grace, with `cord_chat_attachment.hash` as
//!    a reference when the table exists
//!    ([`CORD_CHAT_ATTACHMENT_FACT_REFERENCE`]). A fact goes when no live
//!    cell's refs and no attachment row name it, and neither it nor any
//!    holder's put is within the grace: an upload never sent goes a grace
//!    after it was put, and a deleted message's file a grace after its last
//!    put, so a file put again by anyone stays a grace longer. A create
//!    naming a file swept meanwhile is refused `cord_chat_attachment_not_held`,
//!    as for one never put, and the client uploads it again.
//!
//! Once the transaction commits, each deleted fact's file under the facts
//! directory is unlinked (an embedded fact had its bytes in its row). A file
//! already gone is fine; any other failure is logged at `warn` and the file
//! left. The unlinks skip a hash that has a `fact` row again by then (the
//! same bytes put again since the delete, whose file is that put's), and
//! run on a blocking task, so a shutdown dropping the pass doesn't cut them
//! short. A commit that fails after landing, or a crash between the commit
//! and the unlinks, leaves those files on disk with no row: unreachable,
//! never served, and taking space only. One window stays open: the store
//! writes a put's file before its row, so the same bytes put again, their
//! file landing before an unlink and their row committing after the check,
//! lose that file to the unlink; a later put of those bytes writes it back.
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
use fuz_crypto::ContentHash;
use fuz_db::{DbError, commit_checked};
use fuz_fact::{FactError, FactReferenceColumn, OrphanFact, fact_disk_join, parse_fact_file_url};
use fuz_http::CancellationToken;
use tokio::task::JoinHandle;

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
/// rolls back, unless the commit itself is what failed.
#[derive(Debug, thiserror::Error)]
pub enum CordChatAttachmentSweepError {
    /// No connection from the pool.
    #[error("no database connection")]
    Pool(#[from] deadpool_postgres::PoolError),
    /// A statement of cord's own failed.
    #[error("a sweep statement failed")]
    Query(#[from] fuz_db::tokio_postgres::Error),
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
            if swept.leftover_rows > 0 || !swept.facts.is_empty() {
                tracing::info!(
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

/// One pass (module doc): drop the attachment rows left on deleted
/// messages, delete the facts nothing references and no one has put within
/// `grace`, commit, then unlink their files under `facts_dir`.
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
        (&[CORD_CHAT_ATTACHMENT_FACT_REFERENCE], leftover_rows)
    } else {
        (&[], 0)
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
    let files_unlinked = unlink_swept_files(&client, facts_dir, &facts).await;
    Ok(CordChatAttachmentSwept {
        leftover_rows,
        facts,
        files_unlinked,
    })
}

/// Unlink the files of the facts a committed pass deleted, answering how
/// many it removed.
///
/// A hash with a `fact` row again (the same bytes put since the delete) is
/// skipped: its file is that put's. A malformed `external_url` names no
/// file this pass can bind, and one naming another fact's file is
/// corruption; both are skipped with a log that echoes neither the URL (the
/// column is free text) nor the hash (hashes go no higher than `debug`). The removals run on a blocking task, which a
/// dropped pass doesn't cancel.
async fn unlink_swept_files(
    client: &impl deadpool_postgres::GenericClient,
    facts_dir: &Path,
    facts: &[OrphanFact],
) -> usize {
    let on_disk: Vec<&OrphanFact> = facts
        .iter()
        .filter(|fact| fact.external_url.is_some())
        .collect();
    if on_disk.is_empty() {
        return 0;
    }
    let hashes: Vec<&str> = on_disk.iter().map(|fact| fact.hash.as_str()).collect();
    let back: Vec<String> = match client
        .query(
            "SELECT hash FROM fact WHERE hash = ANY($1::text[])",
            &[&hashes],
        )
        .await
    {
        Ok(rows) => rows.iter().map(|row| row.get(0)).collect(),
        Err(e) => {
            // unsure which came back, so unlink none
            let error: &(dyn std::error::Error + 'static) = &e;
            tracing::warn!(error, "cord attachment sweep: reading re-put facts failed");
            return 0;
        }
    };
    let mut paths = Vec::new();
    for fact in on_disk {
        if back.contains(&fact.hash) {
            continue;
        }
        if let Some(path) = swept_file_path(facts_dir, fact) {
            paths.push(path);
        }
    }
    let removing = tokio::task::spawn_blocking(move || {
        let mut removed = 0;
        for path in paths {
            match std::fs::remove_file(&path) {
                Ok(()) => removed += 1,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    // the path names the hash, so only at debug
                    tracing::debug!(path = %path.display(), "cord attachment sweep: unlink failed");
                    tracing::warn!(
                        error = %fuz_sys::cli::format_error_chain(&e),
                        "cord attachment sweep: unlink failed"
                    );
                }
            }
        }
        removed
    });
    removing.await.unwrap_or_else(|e| {
        let error: &(dyn std::error::Error + 'static) = &e;
        tracing::warn!(error, "cord attachment sweep: the unlinks stopped");
        0
    })
}

/// The file a deleted fact's `external_url` names under `facts_dir`, when
/// it's the canonical form and names this fact's own file.
fn swept_file_path(facts_dir: &Path, fact: &OrphanFact) -> Option<PathBuf> {
    let external_url = fact.external_url.as_deref()?;
    let Ok(hash) = ContentHash::parse_fact_hash(&fact.hash) else {
        tracing::warn!("cord attachment sweep: unparseable hash; not unlinking its file");
        return None;
    };
    let Some(parsed) = parse_fact_file_url(external_url) else {
        tracing::warn!("cord attachment sweep: non-canonical external_url; not unlinking");
        return None;
    };
    if !parsed.addresses(&hash) {
        tracing::error!(
            "cord attachment sweep: external_url addresses another fact's file; not unlinking"
        );
        return None;
    }
    Some(fact_disk_join(facts_dir, &parsed))
}

#[cfg(test)]
mod tests {
    use fuz_fact::{FactStore, PgFactStore, PutOptions};
    use fuz_testing::{TestEngine, TestingDbOptions, fresh_test_db};

    use super::*;
    use crate::router::cord_base_migration_namespaces;

    /// A hash the delete took that has a `fact` row again by the unlinks (the
    /// same bytes put since) keeps its file: the file is the new put's.
    #[tokio::test]
    async fn the_unlinks_skip_a_fact_put_again_since_the_delete() {
        let db = fresh_test_db(TestingDbOptions {
            suite: "cord_server",
            migrations: &cord_base_migration_namespaces(),
            setup_sql: None,
            engine: TestEngine::Any,
        })
        .await;
        let dir =
            std::env::temp_dir().join(format!("cord_sweep_unit_facts_{}", uuid::Uuid::new_v4()));
        let store = PgFactStore::new((*db).clone()).with_disk_root(dir.clone());
        let bytes = vec![9_u8; fuz_fact::FACT_EMBEDDED_THRESHOLD_DEFAULT + 1];
        let put = || {
            store.put(
                &bytes,
                PutOptions {
                    content_type: None,
                    refs: None,
                    holder: None,
                },
            )
        };
        put().await.expect("the put");

        // no grace: the pass takes the fact and unlinks its file
        let swept = cord_chat_attachment_sweep_pass(&db, &dir, Duration::ZERO)
            .await
            .expect("the pass");
        assert_eq!(swept.facts.len(), 1);
        assert_eq!(swept.files_unlinked, 1);
        let fact = &swept.facts[0];
        let path = swept_file_path(&dir, fact).expect("a canonical file");
        assert!(!path.exists());

        // the same bytes put again: the file is back, and its row
        put().await.expect("the put again");
        assert!(path.is_file());
        let client = db.get().await.expect("pool.get");
        assert_eq!(unlink_swept_files(&client, &dir, &swept.facts).await, 0);
        assert!(path.is_file(), "the new put's file stays");
    }
}
