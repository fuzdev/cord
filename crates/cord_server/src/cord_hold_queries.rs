//! Queries for what waits for approval: `cord_hold` and the files a held
//! post carries, `cord_hold_attachment` ([`crate::migrations`]).
//!
//! A **hold** is a post or an edit a member wrote where approval is asked
//! ([`crate::cord_approval`]): its words wait here, read by its author and
//! the cord's owners and stewards alone, until one of them approves it,
//! which writes it through the kind's ordinary write as its author, or
//! refuses it, or its author withdraws it. The table is the base chain's and
//! names no kind; what's held is a kind's to write (`act` `create`, a new
//! post, or `edit`, new words for the written post `edits_id`), so the kind
//! validates it and writes it ([`crate::cord_kinds::CordKinds`]). A forum's
//! hold also names its thread (`thread_id`), a held reply's or edit's, set as
//! it's held.
//!
//! **What a hold keeps.** A create keeps its nonce, unique per author and
//! space beside the written rows' (a write looks for its nonce among the
//! written rows first, then here, holding the counter:
//! [`query_cord_hold_by_nonce`]). An edit has none; a post has at most one
//! edit held, waiting or refused, and another edit of it replaces its words
//! ([`query_cord_hold_edit_set`]). The author may change a hold's words while
//! it waits ([`query_cord_hold_words_set`]). An approved hold is deleted as
//! its post is written, the written row then carrying the nonce.
//!
//! **The revision.** A hold's `revision` counts every change to it, as a
//! chat message's does: its author's new words, a refusal, sending it again,
//! a withdrawal or a dismissal, an approval, a drop that's pushed, and the
//! expiry. Every copy a verb answers or pushes carries the number its change
//! made, a deleted row's included ([`cord_hold_approved`], and the erased
//! copy a withdrawn edit or a drop answers), so a reader keeps the copy with
//! the higher one and needs nothing else. The same words change nothing. Both
//! decisions name the revision their decider read, so nobody approves or
//! refuses words they didn't read, and an approval begun before another
//! decider's refusal can't overrule it unseen: undoing a refusal is
//! approving the refused hold at its own revision.
//!
//! **A refusal keeps the words.** A refused hold keeps its words and files,
//! still read by its author and its deciders alone, for
//! [`CORD_HOLD_REFUSED_KEEP_SECONDS`] from the refusal. Its author may copy
//! it, change it, which sends it again as waiting, under the cap
//! ([`query_cord_hold_reopen`]), or dismiss it, a withdrawal; a decider may
//! approve it after all. A stale retry of a refused create's send answers
//! "not approved", as for any closed create. Withdrawn, or past the keep, its
//! words and files are erased ([`query_cord_hold_close`],
//! [`query_cord_holds_refused_expire`]): a create leaves a tombstone holding
//! its nonce, an edit nothing. The author never learns who refused it.
//!
//! **The cap.** An author holds at most [`CORD_HOLD_PER_AUTHOR_MAX`] waiting
//! holds in a cord; a refused one doesn't count until it's sent again. Each
//! write counts plainly, so writes racing each other may pass it by as many
//! as race, never further.
//!
//! **What drops a hold.** A purge of its author (the foreign key's cascade);
//! leaving, removal, and a ban, for the member's holds in that cord
//! ([`query_cord_holds_drop_authors`]), and an accept, for any a write in
//! flight left behind them; a space's delete, for the space's
//! ([`query_cord_holds_drop_space`]); and a post's delete, or an edit of it
//! written rather than held, for its held edit ([`query_cord_hold_edit_drop`]),
//! so approving one later never writes over newer words. An edit back to the
//! post's own words, through the kind's edit or `cord_hold_update`, withdraws
//! its held edit too, since nothing is left to approve; so a post's revision
//! moves while an edit of it is held only as that edit is approved. Only
//! these last are pushed, as withdrawn; the others' change is pushed, or ends
//! the reader's watch.
//!
//! **Who reads one.** Its author and the cord's live owners and stewards
//! who see its space, which managers always do; to anyone else in the cord a
//! hold is no hold, as a missing one reads ([`query_cord_holds_for_reader`]).
//! A hold whose author is no longer a live member of the cord reads as none
//! too, as does one whose words are erased. A list names which holds it
//! reads, or reads them all.
//!
//! **What a hold is about.** Beside a hold, read apart from it, is what a
//! decision on it needs from the written posts ([`CordHoldContext`]): the
//! words a held edit would replace, the post a held reply answers, and the
//! thread a forum hold is in. Each kind reads its own
//! (`CordKinds::hold_contexts`). The words a held edit replaces can't change
//! while it waits: a written edit of its post, and a delete, drop it (§What
//! drops a hold), and the author's only other edit of the post changes the
//! held words instead, so what's read is what approving it replaces for as
//! long as it waits. The post a reply answers is read as it stands, since
//! anyone who may can edit or delete it meanwhile.
//!
//! **Locks.** A hold's row comes after the space's counter, after a chat edit's
//! message row, and before a forum's post and thread rows: lib.rs §Lock order,
//! after step 10. A write that holds takes its counter first
//! ([`crate::cord_space_write`]), then inserts or changes its hold; a decision
//! and the author's own changes lock it `FOR UPDATE` as their last lock, so two
//! meet only there, the second reading what the first wrote. Approval takes it
//! under the counter, the last step of the kind's write before it writes
//! ([`crate::cord_space_write::CordSpaceHolding::take`]). The drops take it
//! from their own places: a removal under the cord's lock and after the
//! accounts, which a write holding the counter never waits on, a space delete
//! after the counter, and a post's delete or written edit under a chat
//! message's row, or under a forum's counter before the post's row. The expiry
//! takes the refused rows it erases alone, skipping any locked, in a
//! transaction of its own.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_attachments::{CordAttachment, CordAttachmentDraft, CordAttachmentFile};
use crate::cord_member_queries::live_cord_grant_sql;
use crate::cord_space_queries::{CORD_SPACE_CELL_KIND, cord_space_visible_sql};
use crate::cord_space_write::CordSpaceWriter;
use crate::roles::{CORD_OWNER, CORD_ROLES, CORD_SCOPE_KIND, CORD_STEWARD};

/// The most open holds one author keeps in one cord (module doc §The cap).
///
/// Enough for a burst of conversation before anyone who approves comes by,
/// few enough that the queue stays something a person reads through. The TS
/// twin is `CORD_HOLD_PER_AUTHOR_MAX` in `cord_action_specs.ts`.
pub const CORD_HOLD_PER_AUTHOR_MAX: usize = 20;

/// How long a refused hold keeps its words and files for its author, from
/// the refusal, before the attachment sweep erases them (module doc §A
/// refusal keeps the words): thirty days.
///
/// Long enough for an author who comes by now and then to find what wasn't
/// approved and copy or change it, short enough that words nobody approved
/// don't stay on the instance for good. The TS twin is
/// `CORD_HOLD_REFUSED_KEEP_SECONDS` in `cord_action_specs.ts`.
pub const CORD_HOLD_REFUSED_KEEP_SECONDS: u32 = 30 * 24 * 60 * 60;

/// `cord_hold`'s columns, every read's projection, decoded by name.
pub const CORD_HOLD_COLUMNS: [&str; 16] = [
    "id",
    "cord_id",
    "space_id",
    "author_id",
    "act",
    "parent_id",
    "thread_id",
    "edits_id",
    "edits_revision",
    "title",
    "body",
    "nonce",
    "revision",
    "closed_as",
    "created_at",
    "updated_at",
];

/// `cord_hold_attachment`'s columns.
pub const CORD_HOLD_ATTACHMENT_COLUMNS: [&str; 6] =
    ["hold_id", "ordinal", "hash", "name", "content_type", "size"];

/// What a hold holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordHoldAct {
    /// A new post.
    Create,
    /// New words for a written post.
    Edit,
}

impl CordHoldAct {
    /// Its stored and wire string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Edit => "edit",
        }
    }
}

/// Where a hold stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CordHoldState {
    /// It waits.
    Waiting,
    /// An owner or steward approved it, and it was written.
    Approved,
    /// An owner or steward refused it; its words stay, for a while (module
    /// doc §A refusal keeps the words).
    Refused,
    /// Its author withdrew it, or dismissed it once refused, or it was
    /// dropped as its post was deleted or edited (module doc §What drops a
    /// hold).
    Withdrawn,
    /// Refused, then kept past [`CORD_HOLD_REFUSED_KEEP_SECONDS`]: a create's
    /// tombstone, never on the wire, since no read answers one.
    Expired,
}

impl CordHoldState {
    /// Its wire string, and, for the ones a closed row keeps, its stored one.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Approved => "approved",
            Self::Refused => "refused",
            Self::Withdrawn => "withdrawn",
            Self::Expired => "expired",
        }
    }
}

/// A hold, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordHoldRow {
    pub id: Uuid,
    pub cord_id: Uuid,
    pub space_id: Uuid,
    pub author_id: Uuid,
    pub act: CordHoldAct,
    /// The kind's: the post a reply answers.
    pub parent_id: Option<Uuid>,
    /// A forum's: the thread a held reply or edit belongs to, `None` for a
    /// held thread and in chat.
    pub thread_id: Option<Uuid>,
    /// An edit's written post.
    pub edits_id: Option<Uuid>,
    /// An edit's: its written post's `revision` as it was held.
    pub edits_revision: Option<i32>,
    /// A forum opening post's.
    pub title: Option<String>,
    /// Empty once erased.
    pub body: String,
    /// A create's.
    pub nonce: Option<String>,
    /// Every change to it, `0` as held (module doc §The revision).
    pub revision: i32,
    /// [`CordHoldState::Waiting`] while open, else how it closed.
    pub state: CordHoldState,
    /// UTC ISO-8601, second precision, as `updated_at` is.
    pub created_at: String,
    pub updated_at: String,
    /// Its files, by ordinal; empty once erased. Not a column: filled by
    /// each read that answers one.
    pub attachments: Vec<CordAttachment>,
}

impl CordHoldRow {
    /// Whether it still waits.
    #[must_use]
    pub const fn is_open(&self) -> bool {
        matches!(self.state, CordHoldState::Waiting)
    }

    /// Whether it keeps its words: it waits, or was refused (module doc §A
    /// refusal keeps the words). Only such a hold is read, approved, or
    /// changed.
    #[must_use]
    pub const fn keeps_words(&self) -> bool {
        matches!(self.state, CordHoldState::Waiting | CordHoldState::Refused)
    }
}

/// What a decision on a hold needs beside it, read from the written posts
/// (module doc §What a hold is about): `CordHoldContextJson` in
/// `cord_action_specs.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordHoldContext {
    pub hold_id: Uuid,
    /// The title of a held reply's or edit's thread, `None` for a thread
    /// whose opening post is deleted, for a held thread, and in chat.
    pub thread_title: Option<String>,
    /// A held edit's post as it stands, `None` for a create.
    pub replaces: Option<CordHoldReplaces>,
    /// The post a held reply answers, `None` for anything else.
    pub answers: Option<CordHoldAnswers>,
}

impl CordHoldContext {
    /// No context for `hold_id` yet.
    #[must_use]
    pub const fn new(hold_id: Uuid) -> Self {
        Self {
            hold_id,
            thread_title: None,
            replaces: None,
            answers: None,
        }
    }

    /// Whether it says nothing, as for a new chat message, which is about
    /// nothing written.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.thread_title.is_none() && self.replaces.is_none() && self.answers.is_none()
    }
}

/// The words a held edit would replace: its post's own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordHoldReplaces {
    /// An opening post's title, `None` for any other post.
    pub title: Option<String>,
    pub body: String,
    /// The files the post carries, which an edit keeps: a chat message's,
    /// `0` in a forum. With any, the edit's words may be blank.
    pub attachment_count: i64,
}

/// The post a held reply answers, as it stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordHoldAnswers {
    pub post_id: Uuid,
    /// Its author, purged since or not; `None` names nobody.
    pub author_id: Option<Uuid>,
    /// Empty once it's deleted.
    pub body: String,
    pub deleted: bool,
}

/// Why a hold was refused, or a write that would hold.
#[derive(Debug, thiserror::Error)]
pub enum CordHoldError {
    /// No hold the caller may read has that id in that space.
    #[error("no such hold")]
    NotFound,
    /// The author holds as many waiting holds in the cord as they may.
    #[error("the author holds as many posts waiting as they may")]
    LimitReached,
    /// The hold changed since the decider read it: its words, or another
    /// decision.
    #[error("the held post changed")]
    Changed,
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
}

impl From<fuz_db::tokio_postgres::Error> for CordHoldError {
    fn from(e: fuz_db::tokio_postgres::Error) -> Self {
        Self::Db(CellError::Db(e))
    }
}

/// The [`CORD_HOLD_COLUMNS`] projection over the row aliased `alias`.
fn hold_columns(alias: &str) -> String {
    qualify_columns(
        &CORD_HOLD_COLUMNS,
        alias,
        iso8601_timestamp_expr(&CORD_HOLD_COLUMNS, &["created_at", "updated_at"], alias),
    )
}

/// Decode a [`hold_columns`] row.
fn decode_hold_row(row: &Row) -> Result<CordHoldRow, CellError> {
    let act: &str = row.get(col!(CORD_HOLD_COLUMNS, "act"));
    let act = match act {
        "create" => CordHoldAct::Create,
        "edit" => CordHoldAct::Edit,
        other => return Err(CellError::Decode(format!("not a hold act: {other}"))),
    };
    let closed_as: Option<&str> = row.get(col!(CORD_HOLD_COLUMNS, "closed_as"));
    let state = match closed_as {
        None => CordHoldState::Waiting,
        Some("refused") => CordHoldState::Refused,
        Some("withdrawn") => CordHoldState::Withdrawn,
        Some("expired") => CordHoldState::Expired,
        Some(other) => return Err(CellError::Decode(format!("not a hold close: {other}"))),
    };
    Ok(CordHoldRow {
        id: row.get(col!(CORD_HOLD_COLUMNS, "id")),
        cord_id: row.get(col!(CORD_HOLD_COLUMNS, "cord_id")),
        space_id: row.get(col!(CORD_HOLD_COLUMNS, "space_id")),
        author_id: row.get(col!(CORD_HOLD_COLUMNS, "author_id")),
        act,
        parent_id: row.get(col!(CORD_HOLD_COLUMNS, "parent_id")),
        thread_id: row.get(col!(CORD_HOLD_COLUMNS, "thread_id")),
        edits_id: row.get(col!(CORD_HOLD_COLUMNS, "edits_id")),
        edits_revision: row.get(col!(CORD_HOLD_COLUMNS, "edits_revision")),
        title: row.get(col!(CORD_HOLD_COLUMNS, "title")),
        body: row.get(col!(CORD_HOLD_COLUMNS, "body")),
        nonce: row.get(col!(CORD_HOLD_COLUMNS, "nonce")),
        revision: row.get(col!(CORD_HOLD_COLUMNS, "revision")),
        state,
        created_at: row.get(col!(CORD_HOLD_COLUMNS, "created_at")),
        updated_at: row.get(col!(CORD_HOLD_COLUMNS, "updated_at")),
        attachments: Vec::new(),
    })
}

/// Fill each of `holds`' `attachments`, in one read, by ordinal; an erased
/// hold has none.
async fn query_cord_hold_attachments_fill<C: GenericClient + ?Sized>(
    client: &C,
    holds: &mut [CordHoldRow],
) -> Result<(), CellError> {
    let ids: Vec<Uuid> = holds
        .iter()
        .filter(|h| h.keeps_words())
        .map(|h| h.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT hold_id, ordinal, name, content_type, size FROM cord_hold_attachment
             WHERE hold_id = ANY($1)
             ORDER BY hold_id, ordinal",
            &[&ids],
        )
        .await?;
    for row in &rows {
        let hold_id: Uuid = row.get(0);
        if let Some(hold) = holds.iter_mut().find(|h| h.id == hold_id) {
            hold.attachments.push(CordAttachment {
                ordinal: row.get(1),
                name: row.get(2),
                content_type: row.get(3),
                size: row.get(4),
            });
        }
    }
    Ok(())
}

/// Decode `rows` and fill their files.
async fn decode_holds<C: GenericClient + ?Sized>(
    client: &C,
    rows: &[Row],
) -> Result<Vec<CordHoldRow>, CellError> {
    let mut holds = rows
        .iter()
        .map(decode_hold_row)
        .collect::<Result<Vec<_>, _>>()?;
    query_cord_hold_attachments_fill(client, &mut holds).await?;
    Ok(holds)
}

/// One row read, decoded, and its files filled.
async fn decode_one<C: GenericClient + ?Sized>(
    client: &C,
    row: Option<Row>,
) -> Result<Option<CordHoldRow>, CellError> {
    let Some(row) = row else {
        return Ok(None);
    };
    Ok(decode_holds(client, &[row]).await?.pop())
}

/// The files the hold `hold_id` carries, as a write names them: what
/// approving it writes (`CordKinds::write_hold`).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_hold_attachment_drafts<C: GenericClient + ?Sized>(
    client: &C,
    hold_id: Uuid,
) -> Result<Vec<CordAttachmentDraft>, CellError> {
    let rows = client
        .query(
            "SELECT hash, name, content_type FROM cord_hold_attachment
             WHERE hold_id = $1 ORDER BY ordinal",
            &[&hold_id],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|row| CordAttachmentDraft {
            hash: row.get(0),
            name: row.get(1),
            content_type: row.get(2),
        })
        .collect())
}

/// The hold the author `author_id` keeps under `nonce` in the space `space_id`,
/// in any state: a write's lookup after the written rows' (module doc
/// §What a hold keeps).
///
/// The caller holds the space's counter, so a hold of this nonce committed
/// before is seen.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_by_nonce<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    author_id: Uuid,
    nonce: &str,
) -> Result<Option<CordHoldRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_hold h
         WHERE h.space_id = $1 AND h.author_id = $2 AND h.nonce = $3",
        hold_columns("h"),
    );
    let row = client
        .query_opt(&sql, &[&space_id, &author_id, &nonce])
        .await?;
    decode_one(client, row).await
}

/// What a kind's create or edit did where approval is asked
/// ([`crate::cord_approval`]): it was written, or it waits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CordPostSent<W> {
    /// Written, as the kind's `W` says.
    Written(W),
    /// Held for approval, boxed: a hold is the larger.
    Waiting(Box<CordPostHeld>),
}

impl<W> CordPostSent<W> {
    /// What was written, or `None` for what waits.
    pub fn written(self) -> Option<W> {
        match self {
            Self::Written(written) => Some(written),
            Self::Waiting(_) => None,
        }
    }

    /// What waits, or `None` for what was written.
    pub fn waiting(self) -> Option<Box<CordPostHeld>> {
        match self {
            Self::Written(_) => None,
            Self::Waiting(held) => Some(held),
        }
    }
}

/// A create or an edit held for approval.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordPostHeld {
    /// The hold, open.
    pub hold: CordHoldRow,
    /// Whether this call held it or changed its words, so the hold's push
    /// goes out; `false` for a repeat of its nonce, or the same words.
    pub changed: bool,
}

/// What a write that waits holds: its words and, for a create, its nonce
/// and files.
#[derive(Debug, Clone, Copy)]
pub struct CordHoldDraft<'a> {
    pub act: CordHoldAct,
    pub parent_id: Option<Uuid>,
    /// A forum reply's or edit's thread.
    pub thread_id: Option<Uuid>,
    pub edits_id: Option<Uuid>,
    /// An edit's: its written post's `revision`.
    pub edits_revision: Option<i32>,
    pub title: Option<&'a str>,
    /// Validated by the kind.
    pub body: &'a str,
    /// A create's, validated.
    pub nonce: Option<&'a str>,
    /// A create's files, locked and possessed already
    /// (`crate::cord_attachments::query_cord_attachments_admit`).
    pub attachments: &'a [CordAttachmentDraft],
}

/// Refuse a hold waiting anew past the author `author_id`'s cap in the cord
/// `cord_id` (module doc §The cap).
async fn check_cord_hold_cap<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    author_id: Uuid,
) -> Result<(), CordHoldError> {
    let open: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM cord_hold
             WHERE cord_id = $1 AND author_id = $2 AND closed_as IS NULL",
            &[&cord_id, &author_id],
        )
        .await?
        .get(0);
    if usize::try_from(open).map_or(true, |open| open >= CORD_HOLD_PER_AUTHOR_MAX) {
        return Err(CordHoldError::LimitReached);
    }
    Ok(())
}

/// Hold `draft` as `writer`'s, under the author's cap, answering the new
/// hold. The caller holds the space's counter and routed the write to wait
/// ([`crate::cord_space_write::CordSpaceRoute::Hold`]).
///
/// # Errors
///
/// [`CordHoldError::LimitReached`] past the cap, or a driver failure.
pub async fn query_cord_hold_insert<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    draft: &CordHoldDraft<'_>,
) -> Result<CordHoldRow, CordHoldError> {
    check_cord_hold_cap(client, writer.cord_id, writer.actor_id).await?;
    let sql = format!(
        "INSERT INTO cord_hold
             (cord_id, space_id, author_id, act, parent_id, edits_id, title, body, nonce,
              thread_id, edits_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING {}",
        hold_columns("cord_hold"),
    );
    let row = client
        .query_one(
            &sql,
            &[
                &writer.cord_id,
                &writer.space_id,
                &writer.actor_id,
                &draft.act.as_str(),
                &draft.parent_id,
                &draft.edits_id,
                &draft.title,
                &draft.body,
                &draft.nonce,
                &draft.thread_id,
                &draft.edits_revision,
            ],
        )
        .await?;
    let mut hold = decode_hold_row(&row)?;
    for (ordinal, attachment) in (0_i32..).zip(draft.attachments) {
        let row = client
            .query_one(
                "INSERT INTO cord_hold_attachment
                     (hold_id, ordinal, hash, name, content_type, size)
                 SELECT $1, $2, f.hash, $4, $5, f.size FROM fact f WHERE f.hash = $3
                 RETURNING size",
                &[
                    &hold.id,
                    &ordinal,
                    &attachment.hash,
                    &attachment.name,
                    &attachment.content_type,
                ],
            )
            .await?;
        hold.attachments.push(CordAttachment {
            ordinal,
            name: attachment.name.clone(),
            content_type: attachment.content_type.clone(),
            size: row.get(0),
        });
    }
    Ok(hold)
}

/// The written post an edit is held for: its id, its `revision` now, and a
/// forum post's thread.
#[derive(Debug, Clone, Copy)]
pub struct CordHoldEdits {
    pub id: Uuid,
    pub revision: i32,
    pub thread_id: Option<Uuid>,
}

/// Hold an edit of the written post `edits` as `writer`'s: `body`, and
/// `title`, a forum opening post's new title, `None` keeping the post's.
///
/// The held edit, new or replaced, records the post's revision as its
/// `edits_revision`.
///
/// A new edit replaces what waits, its title included: `None` replaces a
/// held title too, keeping the post's once approved, as a written edit
/// does. (The author's own change of a hold, `cord_hold_update`, passes
/// the held title on when it names none.)
///
/// The post's held edit, locked `FOR UPDATE`, has its words replaced: a
/// waiting one's `revision` bumped (a body the same as the one waiting
/// changes nothing), a refused one sent again as waiting under the author's
/// cap ([`query_cord_hold_reopen`]). With none, a new edit is held under the
/// cap. Answers the hold, and whether this call changed it.
///
/// The caller never holds an edit back to the post's own words: it withdraws
/// what's held instead ([`query_cord_hold_edit_drop`]), since nothing is left
/// to approve.
///
/// The caller holds the space's counter, in the mode that orders its edits
/// (chat's, with the message's row; a forum's, alone), and routed the edit to
/// wait; that keeps two of these from racing to insert.
///
/// # Errors
///
/// [`CordHoldError::LimitReached`] past the cap, or a driver failure.
pub async fn query_cord_hold_edit_set<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    edits: CordHoldEdits,
    title: Option<&str>,
    body: &str,
) -> Result<(CordHoldRow, bool), CordHoldError> {
    let CordHoldEdits {
        id: edits_id,
        revision: edits_revision,
        thread_id,
    } = edits;
    let sql = format!(
        "SELECT {} FROM cord_hold h
         WHERE h.edits_id = $1 AND h.space_id = $2
         FOR UPDATE",
        hold_columns("h"),
    );
    let held = client
        .query_opt(&sql, &[&edits_id, &writer.space_id])
        .await?;
    match decode_one(client, held).await? {
        Some(held) if held.is_open() => {
            query_cord_hold_words_set(client, &held, title, body, Some(edits_revision)).await
        }
        Some(refused) => {
            let reopened =
                query_cord_hold_reopen(client, &refused, title, body, Some(edits_revision)).await?;
            Ok((reopened, true))
        }
        None => {
            let hold = query_cord_hold_insert(
                client,
                writer,
                &CordHoldDraft {
                    act: CordHoldAct::Edit,
                    parent_id: None,
                    thread_id,
                    edits_id: Some(edits_id),
                    edits_revision: Some(edits_revision),
                    title,
                    body,
                    nonce: None,
                    attachments: &[],
                },
            )
            .await?;
            Ok((hold, true))
        }
    }
}

/// Replace the words of `hold`, open and locked by the caller, with `title`
/// and `body`, bumping its `revision`; the same words change nothing.
/// Answers the hold, and whether this call changed it.
///
/// An edit held again names its post's `edits_revision`; `None` keeps it.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_words_set<C: GenericClient + ?Sized>(
    client: &C,
    hold: &CordHoldRow,
    title: Option<&str>,
    body: &str,
    edits_revision: Option<i32>,
) -> Result<(CordHoldRow, bool), CordHoldError> {
    if hold.body == body
        && hold.title.as_deref() == title
        && edits_revision.is_none_or(|r| hold.edits_revision == Some(r))
    {
        return Ok((hold.clone(), false));
    }
    let sql = format!(
        "UPDATE cord_hold
         SET title = $2, body = $3, revision = revision + 1, updated_at = NOW(),
             edits_revision = COALESCE($4, edits_revision)
         WHERE id = $1
         RETURNING {}",
        hold_columns("cord_hold"),
    );
    let row = client
        .query_one(&sql, &[&hold.id, &title, &body, &edits_revision])
        .await?;
    let mut updated = decode_hold_row(&row)?;
    updated.attachments.clone_from(&hold.attachments);
    Ok((updated, true))
}

/// Send the refused `hold`, locked by the caller, again as waiting.
///
/// `title` and `body` become its words, its `revision` bumped, and an edit's
/// `edits_revision` its post's when named, under its author's cap: what its
/// author's change of it does (module doc §A refusal keeps the words). Its
/// files stay. Answers the hold, waiting.
///
/// # Errors
///
/// [`CordHoldError::LimitReached`] past the cap, or a driver failure.
pub async fn query_cord_hold_reopen<C: GenericClient + ?Sized>(
    client: &C,
    hold: &CordHoldRow,
    title: Option<&str>,
    body: &str,
    edits_revision: Option<i32>,
) -> Result<CordHoldRow, CordHoldError> {
    debug_assert_eq!(hold.state, CordHoldState::Refused);
    check_cord_hold_cap(client, hold.cord_id, hold.author_id).await?;
    let sql = format!(
        "UPDATE cord_hold
         SET closed_as = NULL, title = $2, body = $3, revision = revision + 1,
             updated_at = NOW(), edits_revision = COALESCE($4, edits_revision)
         WHERE id = $1
         RETURNING {}",
        hold_columns("cord_hold"),
    );
    let row = client
        .query_one(&sql, &[&hold.id, &title, &body, &edits_revision])
        .await?;
    let mut reopened = decode_hold_row(&row)?;
    reopened.attachments.clone_from(&hold.attachments);
    Ok(reopened)
}

/// The hold `hold_id` in the space `space_id`, locked `FOR UPDATE`: a
/// decision's and its author's own changes' last lock (module doc §Locks).
/// `None` when the space holds no such hold.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_lock<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    hold_id: Uuid,
) -> Result<Option<CordHoldRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_hold h WHERE h.id = $1 AND h.space_id = $2 FOR UPDATE",
        hold_columns("h"),
    );
    let row = client.query_opt(&sql, &[&hold_id, &space_id]).await?;
    decode_one(client, row).await
}

/// The hold `hold_id` in the space `space_id`, with no lock. `None` when
/// the space holds no such hold.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_get<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    hold_id: Uuid,
) -> Result<Option<CordHoldRow>, CellError> {
    let sql = format!(
        "SELECT {} FROM cord_hold h WHERE h.id = $1 AND h.space_id = $2",
        hold_columns("h"),
    );
    let row = client.query_opt(&sql, &[&hold_id, &space_id]).await?;
    decode_one(client, row).await
}

/// What approving a hold names: the hold, and the revision its decider read.
/// Only the approval verb makes one, and only
/// [`crate::cord_space_write::CordSpaceHolding::take`] spends it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordHoldTaking {
    pub(crate) hold_id: Uuid,
    pub(crate) revision: i32,
}

impl CordHoldTaking {
    /// Approve the hold `hold_id` at `revision`.
    #[must_use]
    pub(crate) const fn new(hold_id: Uuid, revision: i32) -> Self {
        Self { hold_id, revision }
    }

    /// The hold it names.
    #[must_use]
    pub const fn hold_id(&self) -> Uuid {
        self.hold_id
    }
}

/// Take the hold `taking` names for `writer`, its author writing it now:
/// locked `FOR UPDATE`, then checked waiting or refused, in the writer's
/// space, theirs, and at the decider's revision, then deleted with its files
/// (module doc §Locks).
///
/// # Errors
///
/// [`CordHoldError::NotFound`] for a hold whose words are erased, or that
/// isn't the writer's or in the space; [`CordHoldError::Changed`] for one
/// changed since the decider read it (new words, or a refusal); or a driver
/// failure.
pub(crate) async fn query_cord_hold_take<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    taking: &CordHoldTaking,
) -> Result<(), CordHoldError> {
    let hold = query_cord_hold_lock(client, writer.space_id, taking.hold_id)
        .await?
        .filter(|hold| hold.keeps_words() && hold.author_id == writer.actor_id)
        .ok_or(CordHoldError::NotFound)?;
    if hold.revision != taking.revision {
        return Err(CordHoldError::Changed);
    }
    client
        .execute("DELETE FROM cord_hold WHERE id = $1", &[&hold.id])
        .await?;
    Ok(())
}

/// Close `hold`, locked by the caller, as `state`, bumping its `revision`.
///
/// Refused, it must wait, and keeps its words and files, the refusal's time
/// its `updated_at` (module doc §A refusal keeps the words). Withdrawn, it
/// may wait or be refused, and its words and files are erased: a create
/// leaves a tombstone, its nonce kept; an edit is deleted.
///
/// Answers the hold as closed, at its new revision, a deleted edit's too.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_close<C: GenericClient + ?Sized>(
    client: &C,
    hold: &CordHoldRow,
    state: CordHoldState,
) -> Result<CordHoldRow, CellError> {
    if state == CordHoldState::Refused {
        debug_assert!(hold.is_open());
        let sql = format!(
            "UPDATE cord_hold
             SET closed_as = 'refused', revision = revision + 1, updated_at = NOW()
             WHERE id = $1
             RETURNING {}",
            hold_columns("cord_hold"),
        );
        let row = client.query_one(&sql, &[&hold.id]).await?;
        let mut refused = decode_hold_row(&row)?;
        refused.attachments.clone_from(&hold.attachments);
        return Ok(refused);
    }
    debug_assert_eq!(state, CordHoldState::Withdrawn);
    client
        .execute(
            "DELETE FROM cord_hold_attachment WHERE hold_id = $1",
            &[&hold.id],
        )
        .await?;
    match hold.act {
        CordHoldAct::Edit => {
            client
                .execute("DELETE FROM cord_hold WHERE id = $1", &[&hold.id])
                .await?;
            Ok(cord_hold_erased(hold, state))
        }
        CordHoldAct::Create => {
            let sql = format!(
                "UPDATE cord_hold
                 SET closed_as = $2, body = '', title = CASE WHEN title IS NULL THEN NULL ELSE '' END,
                     revision = revision + 1, updated_at = NOW()
                 WHERE id = $1
                 RETURNING {}",
                hold_columns("cord_hold"),
            );
            let row = client.query_one(&sql, &[&hold.id, &state.as_str()]).await?;
            decode_hold_row(&row)
        }
    }
}

/// `hold` as it reads once it has left as `state` with its words erased: what
/// an approval, and a drop that's pushed, answer of the row they deleted. The
/// deleting is a change, so its `revision` is one past the row's (module doc
/// §The revision).
fn cord_hold_erased(hold: &CordHoldRow, state: CordHoldState) -> CordHoldRow {
    CordHoldRow {
        body: String::new(),
        title: hold.title.as_ref().map(|_| String::new()),
        revision: hold.revision + 1,
        state,
        attachments: Vec::new(),
        ..hold.clone()
    }
}

/// `hold` as its approval left it, deleted as its post was written: for the
/// answer and the push, it reads as [`CordHoldState::Approved`], its words
/// gone, one revision past the one approved.
#[must_use]
pub fn cord_hold_approved(hold: &CordHoldRow) -> CordHoldRow {
    cord_hold_erased(hold, CordHoldState::Approved)
}

/// The holds of the cord `cord_id` that keep their words, waiting or
/// refused, that the actor `reader_id` may read.
///
/// Every one in a space they see when `managing` (an owner or steward), else
/// their own; only those of `hold_ids` when it's given. Holds of authors no
/// longer live members, and of spaces deleted or of a kind not among `kinds`
/// (the mounted kinds that hold), read as none. Oldest first. A plain read
/// with no lock: the one rule for who reads a hold, which every read of one
/// goes through.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_holds_for_reader<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    reader_id: Uuid,
    managing: bool,
    space_id: Option<Uuid>,
    hold_ids: Option<&[Uuid]>,
    kinds: &[&str],
) -> Result<Vec<CordHoldRow>, CellError> {
    let author_live = live_cord_grant_sql("1", "rg.scope_id = $3 AND rg.actor_id = h.author_id");
    let sql = format!(
        "SELECT {cols} FROM cord_hold h
         JOIN cell s ON s.id = h.space_id
         WHERE h.cord_id = $3 AND (h.closed_as IS NULL OR h.closed_as = 'refused')
           AND ($5 OR h.author_id = $4)
           AND ($6::uuid IS NULL OR h.space_id = $6)
           AND ($9::uuid[] IS NULL OR h.id = ANY($9))
           AND s.parent_id = $3 AND s.kind = $7 AND s.deleted_at IS NULL
           AND s.data->>'kind' = ANY($8::text[])
           AND {visible}
           AND EXISTS ({author_live})
         ORDER BY h.created_at, h.id",
        cols = hold_columns("h"),
        visible = cord_space_visible_sql("s", "$4"),
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &reader_id,
                &managing,
                &space_id,
                &CORD_SPACE_CELL_KIND,
                &kinds,
                &hold_ids,
            ],
        )
        .await?;
    decode_holds(client, &rows).await
}

/// The cord `cord_id`'s live owners and stewards, sorted: who decides what
/// waits, and, with its author, whom a hold's push reaches.
///
/// Managers see every space, so none is left out for where the hold is. A plain
/// read.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_hold_deciders<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
) -> Result<Vec<Uuid>, CellError> {
    let sql = live_cord_grant_sql(
        "DISTINCT rg.actor_id",
        "rg.scope_id = $3 AND rg.role = ANY($4::text[]) ORDER BY rg.actor_id",
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &[CORD_OWNER, CORD_STEWARD].as_slice(),
            ],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

/// Drop every hold `actor_ids` keep in the cord `cord_id`, open or closed.
///
/// What leaving, removal, and a ban do after the member's grants, and what
/// an accept does for whatever a write in flight left behind (module doc
/// §What drops a hold).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_holds_drop_authors<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_ids: &[Uuid],
) -> Result<(), CellError> {
    if actor_ids.is_empty() {
        return Ok(());
    }
    client
        .execute(
            "DELETE FROM cord_hold WHERE cord_id = $1 AND author_id = ANY($2)",
            &[&cord_id, &actor_ids],
        )
        .await?;
    Ok(())
}

/// Drop every hold of the space `space_id`, in the transaction that deletes
/// it, after its counter.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_holds_drop_space<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute("DELETE FROM cord_hold WHERE space_id = $1", &[&space_id])
        .await?;
    Ok(())
}

/// Drop the held edit of the written post `edits_id`, waiting or refused.
///
/// In the transaction that deletes the post, writes an edit of it, or edits
/// it back to its own words, holding its row (module doc §What drops a
/// hold). Answers what it dropped, read as
/// [`CordHoldState::Withdrawn`] with its words erased, for the caller to push.
///
/// # Errors
///
/// [`CellError`] on a driver or decode failure.
pub async fn query_cord_hold_edit_drop<C: GenericClient + ?Sized>(
    client: &C,
    edits_id: Uuid,
) -> Result<Vec<CordHoldRow>, CellError> {
    let sql = format!(
        "DELETE FROM cord_hold WHERE edits_id = $1 RETURNING {}",
        hold_columns("cord_hold"),
    );
    client
        .query(&sql, &[&edits_id])
        .await?
        .iter()
        .map(|row| {
            Ok(cord_hold_erased(
                &decode_hold_row(row)?,
                CordHoldState::Withdrawn,
            ))
        })
        .collect()
}

/// Erase every refused hold kept past [`CORD_HOLD_REFUSED_KEEP_SECONDS`]
/// since its refusal, answering how many.
///
/// A create's words and files go, its row staying `expired` for its nonce, and
/// an edit's row goes (module doc §A refusal keeps the words). The attachment
/// sweep's first step, in a transaction of its own that the caller commits,
/// before the orphan sweep reads what still references a fact.
///
/// The rows are locked `FOR UPDATE SKIP LOCKED`, so the expiry waits on no
/// one: a refused hold being sent again, approved, dismissed, or dropped is
/// left to that, and one still refused after is erased by a later pass.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_holds_refused_expire<C: GenericClient + ?Sized>(
    client: &C,
) -> Result<u64, CellError> {
    let ids: Vec<Uuid> = client
        .query(
            "SELECT id FROM cord_hold
             WHERE closed_as = 'refused'
               AND updated_at < NOW() - make_interval(secs => $1)
             FOR UPDATE SKIP LOCKED",
            &[&f64::from(CORD_HOLD_REFUSED_KEEP_SECONDS)],
        )
        .await?
        .iter()
        .map(|row| row.get(0))
        .collect();
    if ids.is_empty() {
        return Ok(0);
    }
    client
        .execute(
            "DELETE FROM cord_hold_attachment WHERE hold_id = ANY($1)",
            &[&ids],
        )
        .await?;
    let edits = client
        .execute(
            "DELETE FROM cord_hold WHERE id = ANY($1) AND act = 'edit'",
            &[&ids],
        )
        .await?;
    let creates = client
        .execute(
            "UPDATE cord_hold
             SET closed_as = 'expired', body = '',
                 title = CASE WHEN title IS NULL THEN NULL ELSE '' END,
                 revision = revision + 1, updated_at = NOW()
             WHERE id = ANY($1) AND act = 'create'",
            &[&ids],
        )
        .await?;
    Ok(edits + creates)
}

/// The file at `ordinal` of the hold `hold_id` in the space `space_id`,
/// waiting or refused.
///
/// For a reader the caller found may read the hold (its author, or an owner
/// or steward who sees the space): the held-file read route's.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_hold_attachment_file<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    hold_id: Uuid,
    ordinal: i32,
) -> Result<Option<CordAttachmentFile>, CellError> {
    let row = client
        .query_opt(
            "SELECT a.hash, a.name, a.content_type, a.size
             FROM cord_hold_attachment a
             JOIN cord_hold h ON h.id = a.hold_id
             WHERE a.hold_id = $1 AND a.ordinal = $2
               AND h.space_id = $3 AND (h.closed_as IS NULL OR h.closed_as = 'refused')",
            &[&hold_id, &ordinal, &space_id],
        )
        .await?;
    Ok(row.map(|row| CordAttachmentFile {
        hash: row.get(0),
        name: row.get(1),
        content_type: row.get(2),
        size: row.get(3),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_strings_are_the_tables() {
        assert_eq!(CordHoldAct::Create.as_str(), "create");
        assert_eq!(CordHoldAct::Edit.as_str(), "edit");
        for (state, wire) in [
            (CordHoldState::Waiting, "waiting"),
            (CordHoldState::Approved, "approved"),
            (CordHoldState::Refused, "refused"),
            (CordHoldState::Withdrawn, "withdrawn"),
            (CordHoldState::Expired, "expired"),
        ] {
            assert_eq!(state.as_str(), wire);
        }
    }
}
