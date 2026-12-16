//! Queries for chat spaces and their messages, over the `cord_chat`
//! namespace's tables ([`crate::migrations::CORD_CHAT_SCHEMA`]).
//!
//! A chat space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Chat`], with a counter row in `cord_chat_space`
//! ([`crate::cord_space_counter_queries`]), which a deleted one loses while
//! it keeps its messages. Its messages are rows of `cord_chat_message`, each
//! with its place in the space, `seq`, taken from the counter: strictly
//! increasing in commit order, with no gap a committed message leaves, so a
//! reader pages by it and a reader catching up asks for what's after the last
//! one it has.
//!
//! **Who sees a chat space.** Every read and write of a space's messages
//! and read markers goes through one of a gate pair over one membership
//! read ([`crate::cord_space_gate`], with [`CordSpaceKind::Chat`]):
//! [`query_cord_space_for_member`] for one named space, a live chat space of
//! that cord, and
//! [`query_cord_spaces_for_member`] for every live chat space of the
//! cord. Anyone outside the cord is [`CordChatError::CordNotFound`], before
//! any space is looked up (the IDOR mask); a member naming a space that
//! isn't a live chat space of the cord (missing, deleted, another cord's, or
//! another kind's, or one the member may not see) is
//! [`CordChatError::SpaceNotFound`]. Per-space visibility narrows the pair,
//! and only the pair, through the space reads' one predicate
//! (`crate::cord_space_queries` §Who sees a space): a member who can't see a
//! restricted space reads, writes, and counts nothing in it.
//!
//! **Read state.** Each actor's read marker in a chat space
//! ([`crate::cord_read_marker_queries`]) is the `seq` they've read through,
//! private to them. Setting it ([`query_cord_chat_read_set`]) only moves it
//! forward, and never past the space's newest message, so a client can't
//! mark unwritten messages read. What's unread
//! ([`query_cord_chat_unread_list`]) is the messages past the marker that
//! someone else wrote and nobody deleted, counted up to
//! [`CORD_CHAT_UNREAD_COUNT_MAX`]. "Someone else" is another actor than the
//! reader's, as the marker is the reader actor's. A deleted space keeps its
//! markers with its messages, and a member who leaves keeps theirs; neither
//! is read again unless the member and the space are both live.
//!
//! **The nonce.** Each message carries the client's `nonce`, an opaque key
//! the author's client mints per message it sends, unique per author and
//! space: a create naming a nonce its author already used in the space
//! answers that message, writing nothing (whatever body it carries), so a
//! send retried after a lost answer posts once, and a reader catching up
//! can tell its own message by it. One deleted since is answered as its
//! tombstone. A purge nulls the author, after which no one can repeat their
//! nonce; rows with a null author never collide.
//!
//! **Edits and deletes.** A message's author may replace its body
//! ([`query_cord_chat_message_update`]); nobody else may, and a purged
//! author's message stays as written. The body an edit replaces is kept in
//! `cord_chat_revision` (no verb reads it back yet), and each edit bumps the
//! message's `revision` and stamps `edited_at`. The author may delete their
//! own message, and an owner or steward another's
//! ([`query_cord_chat_message_delete`]) by [`CordRole::can_remove`]'s tiers
//! against the author's role in the cord now, or, for an author no longer a
//! live member, against their newest cord grant's role, as a ban judges a
//! former member: an owner deletes anyone's, a steward a plain member's, a
//! current or former one, and either a purged author's. Authorship is the
//! actor's, not the account's: a delete through another actor of the
//! author's account is a moderated one, weighed by the tiers and audited. A
//! delete empties the body, drops the message's revisions (its text is
//! gone, not hidden), bumps `revision`, and records whether the author took
//! it down (`deleted_by_author`). The row stays, a tombstone in its place,
//! still counted by `seq`. An edit of a deleted message is
//! [`CordChatError::MessageNotFound`], ahead of whose it is, as is a message
//! the space doesn't hold; an edit to the body it has changes nothing, and
//! so does a repeated delete by anyone who may delete the message, while
//! anyone else is refused as for a live one. `revision` orders the copies of
//! one message a reader may hold, whatever order they arrive in.
//!
//! **Mentions.** A message's body may name members by `@username`
//! (`crate::cord_text` §Mentions reads the names). The server resolves them
//! ([`crate::cord_mention_queries`]) as the message is written, against the
//! cord's live members then: each name reaches every live actor of its
//! account in the cord, an unknown name, a former member's, a purged one's,
//! or a soft-deleted account's reaches no one, and nothing a body names
//! refuses the message. The author's own account is never mentioned, none of
//! its actors, since a name is the person who wrote it. Past
//! [`crate::cord_mention_queries::CORD_MENTION_MAX`] actors, in the body's
//! order, the later names reach no one. What's
//! resolved is stored as `cord_chat_mention` rows and answered with the
//! message as its `mentions` (sorted actor ids), so a later rule of who may
//! mention whom lands in one place. The body stays plain text. An edit
//! resolves its new body afresh against the members then, replacing the
//! rows; an edit whose body and resolved mentions both match the message's
//! changes nothing, while the same body reaching a different set (a member
//! who has joined, or one mentioned who has gone, since) is a change
//! (written; where it waits, the body alone decides, § Approval). A
//! mention an edit adds to a message past a reader's marker counts as one
//! for them; one before it doesn't, as the message is read. A delete drops
//! the rows with the revisions, and a purge of a mentioned actor takes
//! theirs. The unread list counts, per space, the messages past the
//! reader's marker that mention them, capped as the unread count is; no row
//! is of the reader's own message or a deleted one, so the mentions are
//! among the unread, and the count, read in a statement of its own, is
//! clamped to the unread count, so a message committing between the two
//! reads never makes it more.
//!
//! **Reactions.** Any live member may react to a live message with one of
//! [`CORD_REACTION_EMOJIS`], and take their reaction back
//! ([`query_cord_chat_reaction_set`]): one `cord_chat_reaction` row per
//! message, actor, and emoji. Each change bumps the message's
//! `reaction_revision`, apart from `revision`, so a reader holding two
//! snapshots of a message's reactions keeps the higher; adding a reaction the
//! actor has, or removing one they don't, changes nothing. A deleted message
//! takes none and gives none up ([`CordChatError::MessageNotFound`]). Every
//! read that answers a message answers its reactions too, each palette emoji
//! someone reacted with, in the palette's order, its actors in the order
//! they reacted (the row's `created_at`, then id). An edit leaves them alone.
//! A delete drops them, bumping `reaction_revision` when it dropped any, so
//! a late snapshot can't bring them back. A purge of a reactor takes their
//! rows without bumping it: no message changes, and a reader keeps the purged
//! actor's reaction until its next page or change of that message. A member
//! who leaves or is removed keeps their reactions, as their messages stay.
//! Reactions are never unread and never counted.
//!
//! **Approval.** Where approval is asked ([`crate::cord_approval`]), a
//! member's create and edit wait: a create is held with its nonce and files,
//! an edit as new words for the message, which stand meanwhile; another edit
//! of it while one is held replaces the held words, sending a refused one
//! again, and an edit back to the words it has holds nothing and withdraws
//! any edit of it held, waiting or refused, since nothing is left to approve
//! ([`crate::cord_hold_queries`]). Each is asked after its own rules
//! pass, so what waits could have been written, and under the counter, so a
//! create repeating its nonce finds the written message first, then the
//! hold: waiting, it answers it again; closed any other way, it's
//! [`CordChatError::NotApproved`]. A delete and a reaction never wait. A
//! delete drops the message's held edit, and so does an edit written rather
//! than held (approval turned off meanwhile, or its author now exempt), so
//! approving the older words later never writes over newer ones; each
//! answers what it dropped, for its push. Approving a hold writes it through
//! these same writes as its author ([`query_cord_chat_hold_write`]): the
//! author's gate is checked afresh, their mentions resolved afresh, and the
//! hold taken under the counter, after an edit's message row, as the write's
//! last step before it writes.
//!
//! **Locks.** Every write takes the steps of [`crate::cord_space_write`],
//! which holds what each buys: the writer's account, the gate, then the
//! space's counter (with [`CordCountedKind::Chat`]) and the writer checked
//! again against the space's audience. What's chat's own comes between the
//! gate and the counter, or after the counter.
//!
//! A create locks the facts its files name right after the gate
//! (`crate::cord_attachments` §Locks), then the accounts its body mentions,
//! then the counter to number its message, keeps the mentions only within the
//! audience read there, looks for the nonce, then takes its number and
//! inserts.
//!
//! The mentions are resolved as [`crate::cord_mention_queries`] §Locks says:
//! the accounts of the members the body names, at most
//! [`crate::cord_mention_queries::CORD_MENTION_MAX`] actors' worth, locked
//! `FOR KEY SHARE` in id order. So a purge of a mentioned member is waited
//! out, and the read then finds them gone and mentions no one, or waits for
//! the create to commit, after which its cascade takes the new mention row.
//! The step adds no edge: `FOR KEY SHARE` conflicts only with a purge's `FOR
//! UPDATE` and its delete (the spine's revoke and last-admin guard take `FOR
//! NO KEY UPDATE`, and a ban `FOR KEY SHARE`, none of which conflict); the
//! step comes before the counter, so a create never waits on an account while
//! holding the counter; and a purge holding a mentioned account needs nothing
//! a create holds by then (the author's account and the other named ones, key
//! share, which it doesn't write): the counter not at all, and the new
//! message's rows only once the create commits. The mention rows' inserts
//! take foreign-key `KEY SHARE` locks on the mentioned actors, whose accounts
//! are already held, on the new message, and on the space's cell, which a
//! space delete's `FOR NO KEY UPDATE` doesn't conflict with.
//!
//! An edit, a delete, or a reaction takes the counter to change a message,
//! then the message's row `FOR NO KEY UPDATE`, by its id and space, and
//! applies the rules to the locked row. Two changes to one message run one at
//! a time from its row, the second reading what the first wrote. A purge's
//! cascade nulls `author_id` and `deleted_by` with an update of the row: the
//! author's own edit or delete holds the author's account first, so a purge
//! is waited out (the gate then finds no member) or waits for it; a
//! moderator's delete locks the author's account too, before the counter
//! (below), so it either waits there until the purge commits, then reads the
//! author nulled (a purged author's message), or holds the account first and
//! makes the purge wait for it. The author's role, which a moderated delete
//! weighs (live, else their newest grant's), is a plain read with no lock, as
//! the actor's own is: the other managing writes read roles afresh without
//! the cord's lock too, and a role change that commits after the read
//! serializes as the delete first. No change adds an edge to the membership
//! changes' order.
//!
//! An edit locks the accounts its new body names right after the gate, as a
//! create does, before the counter and the message's row. Then, holding the
//! message's row, and only once it will write, it locks `FOR KEY SHARE`, in id
//! order, the accounts of the actors the message's mention rows name, before
//! it replaces those rows. Without that step it could deadlock with a purge
//! of a mentioned account: one name mentions every live actor of its account,
//! so the message holds several rows of that account, which the edit's delete
//! takes in key order while the purge's cascade takes them actor by actor, in
//! an order of its own. Under the row lock those rows only shrink (every verb
//! that writes them holds the row; a purge only deletes), so the set read is
//! the set replaced. A purge of one of those accounts that holds it first is
//! waited out while the edit holds the message's row, which that purge doesn't
//! write (the message is its live author's, whose account the edit holds, and
//! no message mentions its author's account), nor anything else the edit holds
//! by then: the message's held edit, dropped or, approving, taken already, is
//! its author's alone, and an approval holds its decider's account from its
//! first step. One that comes after waits at the account until the edit
//! commits, its cascade then finding the rows replaced. Only the mention rows'
//! accounts: an edit leaves the reactions alone, so a reactor's purge never
//! meets it. No edge is added: `FOR KEY SHARE` meets only a purge.
//!
//! A delete drops rows from two tables a purge's cascade deletes from too, a
//! message's mentions and its reactions (an actor may be both, the author may
//! have reacted, and an account with several actors has a row for each), so it
//! locks their accounts first and never meets a purge there midway. After the
//! gate it reads the author's account with no lock and locks it `FOR KEY
//! SHARE`, before the counter: a purge of the author, which writes the
//! message's row, is waited out holding nothing it needs, or waits at the
//! account. Then, holding the message's row, it locks `FOR KEY SHARE`, in id order, the
//! accounts of every actor with a mention or reaction row on the message,
//! before it drops either. Under the row lock those rows only shrink (every
//! verb that writes them holds the row; a purge only deletes), so the set
//! read is the set dropped. A purge of one of those accounts that holds it
//! first is waited out while the delete holds the row, which that purge
//! doesn't write (the author's account is held already, so it's another's);
//! one that comes after waits at the account until the delete commits, its
//! cascade then finding the rows gone. No edge is added: `FOR KEY SHARE`
//! meets only a purge. It drops the message's attachment rows too, which need
//! no account: no purge's cascade reaches them.
//!
//! A reaction inserts or deletes only its own actor's row on the message,
//! after the row lock; the insert's foreign-key `KEY SHARE` locks fall on the
//! message's row, which it holds, and the reactor's actor, whose account it
//! holds. So a purge of the reactor is waited out at the account, or waits
//! there for the reaction to commit, its cascade then taking the new row; a
//! purge of anyone else never touches the reactor's row, and one of the
//! author meets the reaction at the message's row, one waiting for the other
//! with nothing else between them, as for a moderator's delete. A reaction
//! and an edit or a delete of the message run one at a time from its row. No
//! edge is added.
//!
//! The list reads with no lock, under the same gate.
//!
//! A read set takes the write's first step alone, the reader's account and
//! the gate, then reads the counter with no lock and upserts the marker,
//! whose row only the reader's own sets lock: it adds no edge. A set racing a
//! space delete may land its marker beside the deleted space's messages,
//! where markers stay anyway. The unread list reads with no lock. Someone who
//! joins the cord, or comes to see the space, is read through it by
//! [`crate::cord_space_counter_queries`] §Reading through.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use std::collections::HashMap;

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_attachments::{CordAttachment, CordAttachmentDraft, query_cord_attachments_admit};
use crate::cord_authz::CordRole;
use crate::cord_chat_attachment_queries::{
    query_cord_chat_attachments_delete, query_cord_chat_attachments_fill,
    query_cord_chat_attachments_insert,
};
use crate::cord_hold_queries::{
    CordHoldAct, CordHoldContext, CordHoldDraft, CordHoldEdits, CordHoldError, CordHoldReplaces,
    CordHoldRow, CordHoldTaking, CordPostHeld, CordPostSent, query_cord_hold_by_nonce,
    query_cord_hold_edit_drop, query_cord_hold_edit_set, query_cord_hold_insert,
};
use crate::cord_member_queries::query_cord_may_moderate;
use crate::cord_mention_queries::query_cord_mention_resolve;
use crate::cord_reactions::CORD_REACTION_EMOJIS;
use crate::cord_read_marker_queries::query_cord_read_marker_advance;
use crate::cord_sets::CordPushAudience;
use crate::cord_space_counter_queries::{CordCountedKind, query_cord_space_counter_last_seq};
use crate::cord_space_gate::{
    CordSpaceGateError, query_cord_space_for_member, query_cord_spaces_for_member,
};
use crate::cord_space_queries::CordSpaceKind;
use crate::cord_space_write::{
    CordSpaceRoute, CordSpaceWriter, query_cord_space_next_seq, query_cord_space_write_author_lock,
    query_cord_space_write_gate, query_cord_space_write_lock_to_change,
    query_cord_space_write_route_to_change, query_cord_space_write_route_to_number,
};
use crate::cord_text::{CordTextBodyError, validate_cord_text_body};

/// The longest message body, in code points after trimming
/// (`crate::cord_text`). The TS twin is `CORD_CHAT_MESSAGE_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_CHAT_MESSAGE_MAX: usize = 4000;

/// How many messages `cord_chat_message_list` answers when the caller names
/// no `limit`. The TS twin is `CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT`.
pub const CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT: usize = 50;

/// The most messages one `cord_chat_message_list` answers. The TS twin is
/// `CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`.
pub const CORD_CHAT_MESSAGE_LIST_LIMIT_MAX: usize = 200;

/// The most unread messages `cord_chat_unread_list` counts in one space;
/// past it, a count reads as this many. The TS twin is
/// `CORD_CHAT_UNREAD_COUNT_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_UNREAD_COUNT_MAX: usize = 100;

/// `cord_chat_space`'s columns.
pub const CORD_CHAT_SPACE_COLUMNS: [&str; 2] = ["space_id", "last_seq"];

/// `cord_chat_message`'s columns, every read's projection
/// (`message_columns`), decoded by name ([`col!`]).
pub const CORD_CHAT_MESSAGE_COLUMNS: [&str; 13] = [
    "id",
    "space_id",
    "seq",
    "author_id",
    "body",
    "created_at",
    "edited_at",
    "deleted_at",
    "deleted_by",
    "nonce",
    "revision",
    "deleted_by_author",
    "reaction_revision",
];

/// `cord_chat_revision`'s columns: the bodies an edit replaced (module doc
/// §Edits and deletes). No verb reads them yet.
pub const CORD_CHAT_REVISION_COLUMNS: [&str; 4] = ["message_id", "revision", "body", "created_at"];

/// `cord_chat_mention`'s columns: who each message mentions (module doc
/// §Mentions).
pub const CORD_CHAT_MENTION_COLUMNS: [&str; 4] = ["message_id", "space_id", "seq", "actor_id"];

/// `cord_chat_reaction`'s columns: who reacted to each message, and with
/// what (module doc §Reactions).
pub const CORD_CHAT_REACTION_COLUMNS: [&str; 4] = ["message_id", "actor_id", "emoji", "created_at"];

/// A message, as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageRow {
    pub id: Uuid,
    pub space_id: Uuid,
    /// Its place in the space, from `1`.
    pub seq: i64,
    /// The actor who wrote it; `None` once that actor is purged.
    pub author_id: Option<Uuid>,
    /// Empty once the message is deleted.
    pub body: String,
    /// UTC ISO-8601, second precision, as are the other timestamps.
    pub created_at: String,
    pub edited_at: Option<String>,
    pub deleted_at: Option<String>,
    /// Who deleted it; `None` while it isn't deleted, or once that actor is
    /// purged. Never on the wire.
    pub deleted_by: Option<Uuid>,
    /// The author's client's key for it, unique per author and space (module
    /// doc); a message written before nonces existed has a random one.
    pub nonce: String,
    /// How many times it has changed: `0` as written, one more for each edit
    /// and for the delete.
    pub revision: i32,
    /// Once deleted, whether its author deleted it (`false`: an owner or
    /// steward did); `None` while it isn't deleted. Outlives a purge of
    /// either.
    pub deleted_by_author: Option<bool>,
    /// The actors it mentions, sorted, from `cord_chat_mention` (module doc
    /// §Mentions); empty once deleted. Not a column: `decode_message_row`
    /// leaves it empty, and each read that answers a message fills it.
    pub mentions: Vec<Uuid>,
    /// How many times its reactions have changed: `0` as written, one more
    /// for each reaction added or removed and for a delete that dropped any
    /// (module doc §Reactions). Apart from `revision`, which an edit bumps.
    pub reaction_revision: i32,
    /// Its reactions, from `cord_chat_reaction`: each palette emoji someone
    /// reacted with, in the palette's order; empty once deleted. Not a
    /// column, filled as `mentions` is.
    pub reactions: Vec<CordChatReaction>,
    /// The files it carries, by ordinal, from `cord_chat_attachment`
    /// ([`crate::cord_chat_attachment_queries`]); fixed when it's written,
    /// empty once deleted. Not a column, filled as `mentions` is.
    pub attachments: Vec<CordAttachment>,
}

/// One emoji's reactions to a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatReaction {
    /// One of [`CORD_REACTION_EMOJIS`].
    pub emoji: &'static str,
    /// Who reacted with it, at least one: in the order they reacted, then by
    /// id.
    pub actor_ids: Vec<Uuid>,
}

/// A message create's outcome: the message this create wrote, or found
/// already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageCreated {
    pub message: CordChatMessageRow,
    /// Who the new message's push may reach, read under the counter's lock;
    /// `None` for a repeat, which wrote nothing and pushes nothing.
    pub written: Option<CordPushAudience>,
}

/// Why a message body was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum CordChatBodyError {
    /// It's empty, or only white space and invisible characters, and the
    /// message carries no file.
    #[error("a message needs something to show")]
    Blank,
    /// It's over [`CORD_CHAT_MESSAGE_MAX`] code points once trimmed.
    #[error("a message must be at most {CORD_CHAT_MESSAGE_MAX} characters")]
    TooLong,
}

/// Validate and normalize a message body, for a message that carries files
/// (`attached`) or doesn't.
///
/// The rules every written text keeps ([`validate_cord_text_body`]), at most
/// [`CORD_CHAT_MESSAGE_MAX`] code points, a blank body allowed (as `''`) only
/// on a message that carries a file. The TS twin is `CordChatMessageBody` in
/// `cord_action_specs.ts`, which keeps a blank body as the empty string, as
/// `attached` does here, and the create input's check refuses one with no
/// file.
///
/// # Errors
///
/// [`CordChatBodyError`] naming the first rule the body breaks.
pub fn validate_cord_chat_message_body(
    body: &str,
    attached: bool,
) -> Result<String, CordChatBodyError> {
    validate_cord_text_body(body, CORD_CHAT_MESSAGE_MAX, attached).map_err(|e| match e {
        CordTextBodyError::Blank => CordChatBodyError::Blank,
        CordTextBodyError::TooLong => CordChatBodyError::TooLong,
    })
}

/// Why a chat read or write was refused.
#[derive(Debug, thiserror::Error)]
pub enum CordChatError {
    /// No active cord has that id, or the caller isn't in it.
    #[error("no such cord, or the caller isn't in it")]
    CordNotFound,
    /// No live chat space under the cord has that id.
    #[error("no such chat space in the cord")]
    SpaceNotFound,
    /// No message of the chat space has that id, or it's deleted and the
    /// verb would change its text.
    #[error("no such message in the chat space")]
    MessageNotFound,
    /// The caller may not change that message: it isn't theirs to edit, or
    /// its author's role is beyond theirs to delete.
    #[error("that message isn't the caller's to change")]
    MessageForbidden,
    /// An edit blanks the body of a message that carries no file.
    #[error("a message needs something to show")]
    BodyBlank,
    /// A create names a file its author doesn't hold, or one the store
    /// doesn't have ([`crate::cord_chat_attachment_queries`] §Possession).
    #[error("a file the message names isn't the author's")]
    AttachmentNotHeld,
    /// A create repeats the nonce of a hold refused or withdrawn (module doc
    /// §Approval).
    #[error("the message wasn't approved")]
    NotApproved,
    /// A hold refused: past the author's cap, or, approving one, it isn't
    /// there or changed.
    #[error(transparent)]
    Hold(#[from] CordHoldError),
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
    /// A fact-store query's failure.
    #[error(transparent)]
    Fact(#[from] fuz_fact::FactError),
}

impl From<CordSpaceGateError> for CordChatError {
    fn from(e: CordSpaceGateError) -> Self {
        match e {
            CordSpaceGateError::CordNotFound => Self::CordNotFound,
            CordSpaceGateError::SpaceNotFound => Self::SpaceNotFound,
            CordSpaceGateError::Db(e) => Self::Db(e),
        }
    }
}

impl From<fuz_db::tokio_postgres::Error> for CordChatError {
    fn from(e: fuz_db::tokio_postgres::Error) -> Self {
        Self::Db(CellError::Db(e))
    }
}

/// Which messages a list reads: those after `after_seq`, oldest first, when
/// it's given, else the newest first; either way only those before
/// `before_seq` when it's given, and at most `limit`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordChatMessagePage {
    pub before_seq: Option<i64>,
    pub after_seq: Option<i64>,
    /// At least 1 and at most [`CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`]; the
    /// caller bounds it.
    pub limit: usize,
}

/// A page of messages, in the page's order ([`CordChatMessagePage`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessages {
    pub messages: Vec<CordChatMessageRow>,
    /// Whether more messages lie past the last one, in the page's direction
    /// (and before `before_seq`, when given).
    pub has_more: bool,
}

/// The [`CORD_CHAT_MESSAGE_COLUMNS`] projection over the row aliased
/// `alias`.
fn message_columns(alias: &str) -> String {
    qualify_columns(
        &CORD_CHAT_MESSAGE_COLUMNS,
        alias,
        iso8601_timestamp_expr(
            &CORD_CHAT_MESSAGE_COLUMNS,
            &["created_at", "edited_at", "deleted_at"],
            alias,
        ),
    )
}

/// Decode a [`message_columns`] row.
fn decode_message_row(row: &Row) -> CordChatMessageRow {
    CordChatMessageRow {
        id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "id")),
        space_id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "space_id")),
        seq: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "seq")),
        author_id: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "author_id")),
        body: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "body")),
        created_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "created_at")),
        edited_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "edited_at")),
        deleted_at: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "deleted_at")),
        deleted_by: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "deleted_by")),
        nonce: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "nonce")),
        revision: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "revision")),
        deleted_by_author: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "deleted_by_author")),
        mentions: Vec::new(),
        reaction_revision: row.get(col!(CORD_CHAT_MESSAGE_COLUMNS, "reaction_revision")),
        reactions: Vec::new(),
        attachments: Vec::new(),
    }
}

/// Write `message`'s mention rows, one per actor of `mentions`, in place of
/// any it has.
async fn query_cord_chat_mention_write<C: GenericClient + ?Sized>(
    client: &C,
    message: &CordChatMessageRow,
    mentions: &[Uuid],
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_chat_mention WHERE message_id = $1",
            &[&message.id],
        )
        .await?;
    for actor_id in mentions {
        client
            .execute(
                "INSERT INTO cord_chat_mention (message_id, space_id, seq, actor_id)
                 VALUES ($1, $2, $3, $4)",
                &[&message.id, &message.space_id, &message.seq, actor_id],
            )
            .await?;
    }
    Ok(())
}

/// Fill each of `messages`' `mentions` from `cord_chat_mention`, in one
/// read.
async fn query_cord_chat_mentions_fill<C: GenericClient + ?Sized>(
    client: &C,
    messages: &mut [CordChatMessageRow],
) -> Result<(), CellError> {
    if messages.is_empty() {
        return Ok(());
    }
    let ids: Vec<Uuid> = messages.iter().map(|m| m.id).collect();
    let rows = client
        .query(
            "SELECT message_id, actor_id FROM cord_chat_mention
             WHERE message_id = ANY($1)
             ORDER BY message_id, actor_id",
            &[&ids],
        )
        .await?;
    for row in &rows {
        let message_id: Uuid = row.get(0);
        if let Some(message) = messages.iter_mut().find(|m| m.id == message_id) {
            message.mentions.push(row.get(1));
        }
    }
    for message in messages.iter_mut() {
        message.mentions.sort_unstable();
    }
    Ok(())
}

/// Fill each of `messages`' `reactions` from `cord_chat_reaction`, in one
/// read: per message, each palette emoji with a reactor, in the palette's
/// order, its actors in the order they reacted, then by id. A stored emoji
/// the palette no longer names is left out, and a deleted message has none,
/// whatever rows it still has (a delete by a binary rolled back past reactions
/// leaves them).
async fn query_cord_chat_reactions_fill<C: GenericClient + ?Sized>(
    client: &C,
    messages: &mut [CordChatMessageRow],
) -> Result<(), CellError> {
    let ids: Vec<Uuid> = messages
        .iter()
        .filter(|m| m.deleted_at.is_none())
        .map(|m| m.id)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT message_id, emoji, actor_id FROM cord_chat_reaction
             WHERE message_id = ANY($1)
             ORDER BY message_id, created_at, actor_id",
            &[&ids],
        )
        .await?;
    // one pass: each message's actors per palette index, in the rows' order
    let mut by_message: HashMap<Uuid, [Vec<Uuid>; CORD_REACTION_EMOJIS.len()]> = HashMap::new();
    for row in &rows {
        let emoji: &str = row.get(1);
        let Some(index) = CORD_REACTION_EMOJIS.iter().position(|e| *e == emoji) else {
            continue;
        };
        by_message.entry(row.get(0)).or_default()[index].push(row.get(2));
    }
    for message in messages.iter_mut() {
        let Some(actors) = by_message.remove(&message.id) else {
            continue;
        };
        message.reactions = CORD_REACTION_EMOJIS
            .iter()
            .zip(actors)
            .filter(|(_, actor_ids)| !actor_ids.is_empty())
            .map(|(emoji, actor_ids)| CordChatReaction { emoji, actor_ids })
            .collect();
    }
    Ok(())
}

/// Fill each of `messages`' `mentions`, `reactions`, and `attachments`, the
/// parts of a message that aren't its row's columns: what every read that
/// answers a message calls.
async fn query_cord_chat_message_parts_fill<C: GenericClient + ?Sized>(
    client: &C,
    messages: &mut [CordChatMessageRow],
) -> Result<(), CellError> {
    query_cord_chat_mentions_fill(client, messages).await?;
    query_cord_chat_reactions_fill(client, messages).await?;
    query_cord_chat_attachments_fill(client, messages).await
}

/// Keep of `mentions` only the actors `audience` reaches: the mentions were
/// resolved before the counter, and a change that committed since may have
/// closed the space to one of them.
fn retain_audience(mentions: &mut Vec<Uuid>, audience: &CordPushAudience) {
    mentions.retain(|id| audience.reaches(*id));
}

/// What a message create writes: its author and place, its text, its nonce,
/// and its files.
#[derive(Debug, Clone, Copy)]
pub struct CordChatMessageDraft<'a> {
    pub writer: CordSpaceWriter,
    /// Validated ([`validate_cord_chat_message_body`]).
    pub body: &'a str,
    /// Validated ([`crate::cord_nonce::is_cord_nonce`]).
    pub nonce: &'a str,
    /// The files it carries, in order, at most
    /// [`crate::cord_attachments::CORD_ATTACHMENT_MAX`]; the
    /// author must hold each.
    pub attachments: &'a [CordAttachmentDraft],
}

/// Write `draft`'s message to its chat space, or hold it where approval is
/// asked.
///
/// It answers the message, or the message its author already wrote there
/// under its nonce, writing nothing (module doc); or, held, the hold, or the
/// hold its nonce already has (module doc §Approval).
///
/// The locks are the module doc's (§Locks). A repeat is checked as a
/// create is, its files' possession included, then answers the first.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, [`CordChatError::NotApproved`] for
/// a nonce whose hold was refused or withdrawn, or a driver failure.
pub async fn query_cord_chat_message_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordChatMessageDraft<'_>,
) -> Result<CordPostSent<CordChatMessageCreated>, CordChatError> {
    create_message(client, draft, None).await
}

/// A create's one body: asking approval (`approving` of `None`), or writing
/// the hold `approving` names as its author ([`query_cord_chat_hold_write`]).
async fn create_message<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordChatMessageDraft<'_>,
    approving: Option<&CordHoldTaking>,
) -> Result<CordPostSent<CordChatMessageCreated>, CordChatError> {
    let CordChatMessageDraft {
        writer,
        body,
        nonce,
        attachments,
    } = *draft;
    let CordSpaceWriter {
        cord_id,
        space_id,
        actor_id: author_id,
        account_id: author_account_id,
    } = writer;
    let gated = query_cord_space_write_gate(client, &writer, CordCountedKind::Chat).await?;
    // the facts before anything else past the account: only the orphan sweep
    // locks one harder, and it skips a held one
    if !attachments.is_empty() {
        let hashes = attachments.iter().map(|a| a.hash.clone()).collect();
        if !query_cord_attachments_admit(client, author_id, hashes).await? {
            return Err(CordChatError::AttachmentNotHeld);
        }
    }
    let mut mentions =
        query_cord_mention_resolve(client, cord_id, space_id, author_account_id, body).await?;
    let route = query_cord_space_write_route_to_number(client, gated).await?;
    retain_audience(&mut mentions, route.audience());
    let numbering = if let Some(taking) = approving {
        route.approved(client, &writer, taking).await?
    } else {
        // under the counter's lock, a create with this nonce before this one
        // has committed, so its message, or its hold, is seen here
        let sql = format!(
            "SELECT {} FROM cord_chat_message m
             WHERE m.space_id = $1 AND m.author_id = $2 AND m.nonce = $3",
            message_columns("m"),
        );
        if let Some(row) = client
            .query_opt(&sql, &[&space_id, &author_id, &nonce])
            .await?
        {
            let mut message = [decode_message_row(&row)];
            query_cord_chat_message_parts_fill(client, &mut message).await?;
            let [message] = message;
            return Ok(CordPostSent::Written(CordChatMessageCreated {
                message,
                written: None,
            }));
        }
        if let Some(hold) = query_cord_hold_by_nonce(client, space_id, author_id, nonce).await? {
            if !hold.is_open() {
                return Err(CordChatError::NotApproved);
            }
            return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                hold,
                changed: false,
            })));
        }
        match route {
            CordSpaceRoute::Write(numbering) => numbering,
            CordSpaceRoute::Hold(holding) => {
                let hold = query_cord_hold_insert(
                    client,
                    holding.writer(),
                    &CordHoldDraft {
                        act: CordHoldAct::Create,
                        parent_id: None,
                        thread_id: None,
                        edits_id: None,
                        edits_revision: None,
                        title: None,
                        body,
                        nonce: Some(nonce),
                        attachments,
                    },
                )
                .await?;
                return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                    hold,
                    changed: true,
                })));
            }
        }
    };
    let seq = query_cord_space_next_seq(client, &numbering).await?;
    let sql = format!(
        "INSERT INTO cord_chat_message (space_id, seq, author_id, body, nonce)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING {}",
        message_columns("cord_chat_message"),
    );
    let row = client
        .query_one(&sql, &[&space_id, &seq, &author_id, &body, &nonce])
        .await?;
    let mut message = decode_message_row(&row);
    query_cord_chat_mention_write(client, &message, &mentions).await?;
    message.mentions = mentions;
    message.attachments =
        query_cord_chat_attachments_insert(client, message.id, attachments).await?;
    Ok(CordPostSent::Written(CordChatMessageCreated {
        message,
        written: Some(numbering.audience),
    }))
}

/// What approving a chat hold wrote: the message, and who its push may
/// reach.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatHoldWritten {
    pub message: CordChatMessageRow,
    /// Who the written message's push may reach; `None` for an edit that
    /// left the message as it was.
    pub audience: Option<CordPushAudience>,
}

/// Write the open chat hold `hold` as its author `writer` names: what
/// approving it does.
///
/// It goes through the ordinary create or edit, taking the hold `taking` names
/// as the last step before the write writes (module doc §Approval).
///
/// The author's account and gate are the write's, so an author who has left
/// the cord, or can no longer see its space, is refused as their own write
/// would be.
///
/// # Errors
///
/// The write's refusals as the author, [`CordChatError::Hold`] when the hold
/// is gone or changed, or a driver failure.
pub async fn query_cord_chat_hold_write<C: GenericClient + ?Sized>(
    client: &C,
    writer: &CordSpaceWriter,
    hold: &CordHoldRow,
    attachments: &[CordAttachmentDraft],
    taking: &CordHoldTaking,
) -> Result<CordChatHoldWritten, CordChatError> {
    match (hold.act, hold.edits_id, hold.nonce.as_deref()) {
        (CordHoldAct::Create, _, Some(nonce)) => {
            let sent = create_message(
                client,
                &CordChatMessageDraft {
                    writer: *writer,
                    body: &hold.body,
                    nonce,
                    attachments,
                },
                Some(taking),
            )
            .await?;
            let created = sent.written().ok_or(CordHoldError::NotFound)?;
            Ok(CordChatHoldWritten {
                message: created.message,
                audience: created.written,
            })
        }
        (CordHoldAct::Edit, Some(message_id), _) => {
            let changed = update_message(
                client,
                &CordChatMessageTarget {
                    writer: *writer,
                    message_id,
                },
                &hold.body,
                Some(taking),
            )
            .await?
            .written()
            .ok_or(CordHoldError::NotFound)?;
            Ok(CordChatHoldWritten {
                message: changed.message,
                audience: changed.written,
            })
        }
        _ => Err(CellError::Decode("a hold breaks its table's checks".to_owned()).into()),
    }
}

/// Who asks to change a message, the space and cord it's named under, and the
/// message.
#[derive(Debug, Clone, Copy)]
pub struct CordChatMessageTarget {
    pub writer: CordSpaceWriter,
    pub message_id: Uuid,
}

/// A reaction's outcome: the message as it now stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageChanged {
    pub message: CordChatMessageRow,
    /// Who the change's push may reach; `None` when this call changed nothing
    /// (a reaction already there or already gone), and pushes nothing.
    pub written: Option<CordPushAudience>,
}

/// A written edit's outcome: the message as it now stands, and the held edit
/// it dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageEdited {
    pub message: CordChatMessageRow,
    /// Who the change's push may reach; `None` when this call changed nothing
    /// (an edit to the body it has), and pushes nothing.
    pub written: Option<CordPushAudience>,
    /// The message's held edit, waiting or refused, which an edit written
    /// rather than held drops, so approving it later can't write over these
    /// words (module doc §Approval); read as withdrawn, for its push. Empty
    /// for an approval's write, which took its own.
    pub dropped_holds: Vec<CordHoldRow>,
}

/// A message delete's outcome: the tombstone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageDeleted {
    pub message: CordChatMessageRow,
    /// What this delete did; `None` for a message already deleted, which
    /// writes, pushes, and audits nothing.
    pub written: Option<CordChatMessageDeleteWritten>,
}

/// What a delete that took a message down did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageDeleteWritten {
    /// Whether the deleter wasn't its author, a moderated delete, which is
    /// audited.
    pub moderated: bool,
    /// Who the tombstone's push may reach.
    pub audience: CordPushAudience,
    /// The message's held edit, dropped with it, read as withdrawn, for its
    /// push.
    pub dropped_holds: Vec<CordHoldRow>,
}

/// What a change to a message locks besides its row: the parts of
/// `lock_cord_chat_message` that differ by verb.
#[derive(Debug, Clone, Copy)]
enum CordChatMessageChange<'a> {
    /// An edit to `body`: the accounts it mentions, resolved and answered,
    /// and approval asked.
    Edit { body: &'a str },
    /// A delete: the author's account, ahead of the counter, since a purge
    /// of it writes the message's row (module doc §Locks).
    Delete,
    /// A reaction added or removed: nothing more.
    React,
}

/// A message [`lock_cord_chat_message`] holds, and what it read on the way.
struct LockedChatMessage {
    message: CordChatMessageRow,
    /// The actor's role, as the gate read it.
    role: CordRole,
    /// An edit's mentions, resolved from its new body; empty otherwise.
    mentions: Vec<Uuid>,
    /// Who a push of the change may reach, read under the counter's lock,
    /// and, for an edit, whether it waits; a delete and a reaction never do.
    route: CordSpaceRoute<CordPushAudience>,
}

/// Lock and read the message `target` names, after the steps every write
/// takes first (module doc §Locks), with what `change` adds between the gate
/// and the counter (an edit's mentioned accounts, a delete's author's
/// account): the message's row, its mentions and reactions filled.
async fn lock_cord_chat_message<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
    change: CordChatMessageChange<'_>,
) -> Result<LockedChatMessage, CordChatError> {
    let CordChatMessageTarget { writer, message_id } = *target;
    let CordSpaceWriter {
        cord_id,
        space_id,
        account_id,
        ..
    } = writer;
    let gated = query_cord_space_write_gate(client, &writer, CordCountedKind::Chat).await?;
    let role = gated.role();
    let mut mentions = match change {
        CordChatMessageChange::Edit { body } => {
            query_cord_mention_resolve(client, cord_id, space_id, account_id, body).await?
        }
        CordChatMessageChange::Delete => {
            query_cord_space_write_author_lock(client, &gated, message_id).await?;
            Vec::new()
        }
        CordChatMessageChange::React => Vec::new(),
    };
    let route = match change {
        CordChatMessageChange::Edit { .. } => {
            query_cord_space_write_route_to_change(client, gated).await?
        }
        CordChatMessageChange::Delete | CordChatMessageChange::React => {
            CordSpaceRoute::Write(query_cord_space_write_lock_to_change(client, gated).await?)
        }
    };
    let audience = match &route {
        CordSpaceRoute::Write(audience) => audience,
        CordSpaceRoute::Hold(holding) => holding.audience(),
    };
    retain_audience(&mut mentions, audience);
    let sql = format!(
        "SELECT {} FROM cord_chat_message m
         WHERE m.id = $1 AND m.space_id = $2
         FOR NO KEY UPDATE",
        message_columns("m"),
    );
    let row = client
        .query_opt(&sql, &[&message_id, &space_id])
        .await?
        .ok_or(CordChatError::MessageNotFound)?;
    let mut message = [decode_message_row(&row)];
    query_cord_chat_message_parts_fill(client, &mut message).await?;
    let [message] = message;
    Ok(LockedChatMessage {
        message,
        role,
        mentions,
        route,
    })
}

impl LockedChatMessage {
    /// Who a push of a change that never waits may reach: a delete's or a
    /// reaction's, whose route is always `Write`.
    fn audience(self) -> (CordChatMessageRow, CordRole, CordPushAudience) {
        let audience = match self.route {
            CordSpaceRoute::Write(audience) => audience,
            // never reached: only an edit asks
            CordSpaceRoute::Hold(_) => CordPushAudience::Actors(Vec::new()),
        };
        (self.message, self.role, audience)
    }
}

/// Replace the body of the message `target` names with `body`, as its
/// author, or hold the new words where approval is asked.
///
/// Written, it answers the message (module doc §Edits and deletes); held, the
/// hold, the message standing as it is (module doc §Approval).
///
/// The prior body is kept as a revision, the message's `revision` bumped and
/// `edited_at` stamped, and its held edit dropped. A body the same as the
/// one it has, reaching the same mentions, writes nothing; held, the body
/// alone decides, so a held edit always changes the words. Either still
/// drops the held edit. `body` is validated as for a message with files
/// ([`validate_cord_chat_message_body`]): blank, it's `''`, which only a
/// message carrying a file may be left with. The files stay as written.
///
/// # Errors
///
/// [`CordChatError::MessageNotFound`] for a deleted message,
/// [`CordChatError::MessageForbidden`] for one the actor didn't write (a
/// purged author's included), [`CordChatError::BodyBlank`] for a blank body
/// on a message with no file, the gate's refusals, or a driver failure.
pub async fn query_cord_chat_message_update<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
    body: &str,
) -> Result<CordPostSent<CordChatMessageEdited>, CordChatError> {
    update_message(client, target, body, None).await
}

/// An edit's one body: asking approval (`approving` of `None`), or writing
/// the held edit `approving` names as its author.
async fn update_message<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
    body: &str,
    approving: Option<&CordHoldTaking>,
) -> Result<CordPostSent<CordChatMessageEdited>, CordChatError> {
    let LockedChatMessage {
        message,
        mentions,
        route,
        ..
    } = lock_cord_chat_message(client, target, CordChatMessageChange::Edit { body }).await?;
    // approving, the hold is taken under the message's row before the rules,
    // so one a delete dropped meanwhile reads as gone
    let route = match approving {
        Some(taking) => {
            CordSpaceRoute::Write(route.approved(client, &target.writer, taking).await?)
        }
        None => route,
    };
    if message.deleted_at.is_some() {
        return Err(CordChatError::MessageNotFound);
    }
    if message.author_id != Some(target.writer.actor_id) {
        return Err(CordChatError::MessageForbidden);
    }
    // a message's files are fixed, so what the row lock read stands
    if body.is_empty() && message.attachments.is_empty() {
        return Err(CordChatError::BodyBlank);
    }
    let unchanged = message.body == body && message.mentions == mentions;
    let audience = match route {
        CordSpaceRoute::Write(audience) => audience,
        CordSpaceRoute::Hold(holding) => {
            // the body alone decides, so a held edit's words always differ from
            // the message's, and approving one always writes
            if message.body == body {
                // back to what's written: nothing is left to approve, so an
                // edit of it waiting or refused is withdrawn
                let dropped_holds = query_cord_hold_edit_drop(client, message.id).await?;
                return Ok(CordPostSent::Written(CordChatMessageEdited {
                    message,
                    written: None,
                    dropped_holds,
                }));
            }
            let (hold, changed) = query_cord_hold_edit_set(
                client,
                holding.writer(),
                CordHoldEdits {
                    id: message.id,
                    revision: message.revision,
                    thread_id: None,
                },
                None,
                body,
            )
            .await?;
            return Ok(CordPostSent::Waiting(Box::new(CordPostHeld {
                hold,
                changed,
            })));
        }
    };
    // written, not held: a held edit of it can no longer be approved over
    // these words; an approval took its own already
    let dropped_holds = if approving.is_none() {
        query_cord_hold_edit_drop(client, message.id).await?
    } else {
        Vec::new()
    };
    if unchanged {
        return Ok(CordPostSent::Written(CordChatMessageEdited {
            message,
            written: None,
            dropped_holds,
        }));
    }
    // the rows it replaces, their accounts held first (module doc §Locks)
    query_cord_chat_mentioned_accounts_lock(client, message.id).await?;
    client
        .execute(
            "INSERT INTO cord_chat_revision (message_id, revision, body) VALUES ($1, $2, $3)",
            &[&message.id, &message.revision, &message.body],
        )
        .await?;
    let sql = format!(
        "UPDATE cord_chat_message
         SET body = $2, revision = revision + 1, edited_at = NOW()
         WHERE id = $1
         RETURNING {}",
        message_columns("cord_chat_message"),
    );
    let row = client.query_one(&sql, &[&message.id, &body]).await?;
    // an edit leaves the reactions as they are, and the message's row lock
    // holds them still (module doc §Reactions)
    let reactions = message.reactions;
    let attachments = message.attachments;
    let mut message = decode_message_row(&row);
    query_cord_chat_mention_write(client, &message, &mentions).await?;
    message.mentions = mentions;
    message.reactions = reactions;
    message.attachments = attachments;
    Ok(CordPostSent::Written(CordChatMessageEdited {
        message,
        written: Some(audience),
        dropped_holds,
    }))
}

/// Delete the message `target` names, and answer its tombstone (module doc
/// §Edits and deletes).
///
/// Its author may delete it; so may an owner or steward whose role may
/// remove its author's ([`CordRole::can_remove`]): the author's role in the
/// cord now, or, once they're no longer a live member, the role of their
/// newest cord grant, as a ban judges a former member; and any owner or
/// steward once its author is purged. The body is emptied, its revisions,
/// mentions, reactions, and files dropped, `revision` bumped (and
/// `reaction_revision` when it had reactions), and `deleted_at`,
/// `deleted_by`, and `deleted_by_author` stamped. The locks are the module
/// doc's (§Locks): the author's account before the counter, and the
/// mentioned and reacting actors' accounts under the message's row. A message
/// already deleted changes nothing, for anyone who may delete it; anyone else
/// is refused as for a live one.
///
/// # Errors
///
/// [`CordChatError::MessageForbidden`] when the actor may not delete it,
/// the gate's refusals, or a driver failure.
pub async fn query_cord_chat_message_delete<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
) -> Result<CordChatMessageDeleted, CordChatError> {
    let (message, role, audience) =
        lock_cord_chat_message(client, target, CordChatMessageChange::Delete)
            .await?
            .audience();
    let by_author = message.author_id == Some(target.writer.actor_id);
    if !by_author
        && !query_cord_may_moderate(client, target.writer.cord_id, message.author_id, role).await?
    {
        return Err(CordChatError::MessageForbidden);
    }
    if message.deleted_at.is_some() {
        return Ok(CordChatMessageDeleted {
            message,
            written: None,
        });
    }
    query_cord_chat_message_parts_lock(client, &message).await?;
    client
        .execute(
            "DELETE FROM cord_chat_revision WHERE message_id = $1",
            &[&message.id],
        )
        .await?;
    client
        .execute(
            "DELETE FROM cord_chat_mention WHERE message_id = $1",
            &[&message.id],
        )
        .await?;
    // a late reaction push can't bring back what the delete dropped
    let dropped_reactions = client
        .execute(
            "DELETE FROM cord_chat_reaction WHERE message_id = $1",
            &[&message.id],
        )
        .await?
        > 0;
    // the files go with the text; the attachment sweep erases their bytes
    query_cord_chat_attachments_delete(client, message.id).await?;
    // and an edit of it held goes with them (module doc §Approval)
    let dropped_holds = query_cord_hold_edit_drop(client, message.id).await?;
    let sql = format!(
        "UPDATE cord_chat_message
         SET body = '', revision = revision + 1, deleted_at = NOW(), deleted_by = $2,
             deleted_by_author = $3,
             reaction_revision = reaction_revision + CASE WHEN $4 THEN 1 ELSE 0 END
         WHERE id = $1
         RETURNING {}",
        message_columns("cord_chat_message"),
    );
    let row = client
        .query_one(
            &sql,
            &[
                &message.id,
                &target.writer.actor_id,
                &by_author,
                &dropped_reactions,
            ],
        )
        .await?;
    Ok(CordChatMessageDeleted {
        message: decode_message_row(&row),
        written: Some(CordChatMessageDeleteWritten {
            moderated: !by_author,
            audience,
            dropped_holds,
        }),
    })
}

/// Lock, `FOR KEY SHARE` in id order, the accounts of every actor the message
/// `message_id` mentions, whose row the caller holds: an edit's step before
/// it replaces those rows (module doc §Locks), so a purge of one of those
/// accounts is waited out, or waits, rather than meeting the edit midway
/// through the rows of an account with several actors.
async fn query_cord_chat_mentioned_accounts_lock<C: GenericClient + ?Sized>(
    client: &C,
    message_id: Uuid,
) -> Result<(), CellError> {
    let rows = client
        .query(
            "SELECT DISTINCT a.account_id FROM cord_chat_mention m
             JOIN actor a ON a.id = m.actor_id
             WHERE m.message_id = $1",
            &[&message_id],
        )
        .await?;
    let account_ids: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    if account_ids.is_empty() {
        return Ok(());
    }
    client
        .query(
            "SELECT id FROM account WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
            &[&account_ids],
        )
        .await?;
    Ok(())
}

/// Lock, `FOR KEY SHARE` in id order, the accounts of every actor with a
/// mention or reaction row on `message`, whose row the caller holds: a
/// delete's step before it drops those rows (module doc §Locks), so a purge
/// of one of those accounts is waited out, or waits, rather than meeting the
/// delete midway through the two tables, or through the rows one account's
/// several actors have in either.
async fn query_cord_chat_message_parts_lock<C: GenericClient + ?Sized>(
    client: &C,
    message: &CordChatMessageRow,
) -> Result<(), CellError> {
    // read from the rows, not the message as answered, which leaves out an
    // emoji the palette no longer names
    let rows = client
        .query(
            "SELECT actor_id FROM cord_chat_mention WHERE message_id = $1
             UNION SELECT actor_id FROM cord_chat_reaction WHERE message_id = $1",
            &[&message.id],
        )
        .await?;
    let actor_ids: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    if actor_ids.is_empty() {
        return Ok(());
    }
    let rows = client
        .query(
            "SELECT DISTINCT account_id FROM actor WHERE id = ANY($1)",
            &[&actor_ids],
        )
        .await?;
    let account_ids: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    client
        .query(
            "SELECT id FROM account WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
            &[&account_ids],
        )
        .await?;
    Ok(())
}

/// Add the actor's reaction `emoji` to the message `target` names (`add`),
/// or remove it, and answer the message as it now stands (module doc
/// §Reactions).
///
/// A change bumps the message's `reaction_revision`. Adding a reaction the
/// actor has, or removing one they don't, changes nothing.
///
/// # Errors
///
/// [`CordChatError::MessageNotFound`] for a deleted message, the gate's
/// refusals, or a driver failure.
pub async fn query_cord_chat_reaction_set<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
    emoji: &'static str,
    add: bool,
) -> Result<CordChatMessageChanged, CordChatError> {
    let (message, _, audience) =
        lock_cord_chat_message(client, target, CordChatMessageChange::React)
            .await?
            .audience();
    if message.deleted_at.is_some() {
        return Err(CordChatError::MessageNotFound);
    }
    let sql = if add {
        "INSERT INTO cord_chat_reaction (message_id, actor_id, emoji) VALUES ($1, $2, $3)
         ON CONFLICT (message_id, actor_id, emoji) DO NOTHING"
    } else {
        "DELETE FROM cord_chat_reaction WHERE message_id = $1 AND actor_id = $2 AND emoji = $3"
    };
    let changed = client
        .execute(sql, &[&message.id, &target.writer.actor_id, &emoji])
        .await?
        > 0;
    if !changed {
        return Ok(CordChatMessageChanged {
            message,
            written: None,
        });
    }
    let sql = format!(
        "UPDATE cord_chat_message SET reaction_revision = reaction_revision + 1
         WHERE id = $1
         RETURNING {}",
        message_columns("cord_chat_message"),
    );
    let row = client.query_one(&sql, &[&message.id]).await?;
    let mentions = message.mentions;
    let attachments = message.attachments;
    let mut message = [decode_message_row(&row)];
    query_cord_chat_reactions_fill(client, &mut message).await?;
    let [mut message] = message;
    message.mentions = mentions;
    message.attachments = attachments;
    Ok(CordChatMessageChanged {
        message,
        written: Some(audience),
    })
}

/// A page of the messages in the chat space `space_id` of the cord
/// `cord_id`, as the actor `actor_id` reads it: [`CordChatMessagePage`]
/// says which. Through the gate ([`query_cord_space_for_member`]); no
/// lock.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_message_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    page: CordChatMessagePage,
) -> Result<CordChatMessages, CordChatError> {
    query_cord_space_for_member(client, cord_id, space_id, actor_id, CordSpaceKind::Chat).await?;
    // one row past the limit tells whether there's more
    let limit = i64::try_from(page.limit.saturating_add(1)).unwrap_or(i64::MAX);
    let mut params: Vec<&(dyn fuz_db::tokio_postgres::types::ToSql + Sync)> =
        vec![&space_id, &limit];
    let mut bounds = Vec::new();
    if let Some(before_seq) = &page.before_seq {
        params.push(before_seq);
        bounds.push(format!(" AND m.seq < ${}", params.len()));
    }
    if let Some(after_seq) = &page.after_seq {
        params.push(after_seq);
        bounds.push(format!(" AND m.seq > ${}", params.len()));
    }
    let bounds = bounds.concat();
    let order = if page.after_seq.is_some() {
        "ASC"
    } else {
        "DESC"
    };
    let sql = format!(
        "SELECT {cols} FROM cord_chat_message m
         WHERE m.space_id = $1{bounds}
         ORDER BY m.seq {order}
         LIMIT $2",
        cols = message_columns("m"),
    );
    let rows = client.query(&sql, &params).await?;
    let has_more = rows.len() > page.limit;
    let mut messages: Vec<CordChatMessageRow> = rows
        .iter()
        .take(page.limit)
        .map(decode_message_row)
        .collect();
    query_cord_chat_message_parts_fill(client, &mut messages).await?;
    Ok(CordChatMessages { messages, has_more })
}

/// What a reader has read in one chat space, and what's left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordChatUnread {
    pub space_id: Uuid,
    /// The `seq` of the space's newest message, `0` before the first.
    pub last_seq: i64,
    /// The reader's marker, `0` when they have none.
    pub read_seq: i64,
    /// The messages past `read_seq` that another actor wrote and nobody
    /// deleted, at most [`CORD_CHAT_UNREAD_COUNT_MAX`].
    pub unread: i64,
    /// Those of them that mention the reader, at most
    /// [`CORD_CHAT_UNREAD_COUNT_MAX`] too; never more than `unread`.
    pub mentions: i64,
}

/// Move the read marker of `reader`'s actor in the chat space they name up to
/// `seq`, and answer the marker as stored.
///
/// `seq` is first bounded by the space's newest message, so a marker never
/// runs ahead of what's written; a marker already past it stays. The locks
/// are the module doc's (§Locks): the reader's account row, the gate, then
/// the marker's row.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_read_set<C: GenericClient + ?Sized>(
    client: &C,
    reader: &CordSpaceWriter,
    seq: i64,
) -> Result<i64, CordChatError> {
    let _gated = query_cord_space_write_gate(client, reader, CordCountedKind::Chat).await?;
    // a delete that committed since the gate's read took the counter away
    let last_seq =
        query_cord_space_counter_last_seq(client, CordCountedKind::Chat, reader.space_id)
            .await?
            .ok_or(CordChatError::SpaceNotFound)?;
    Ok(
        query_cord_read_marker_advance(client, reader.actor_id, reader.space_id, seq.min(last_seq))
            .await?,
    )
}

/// What the actor `actor_id` has left to read in each live chat space of
/// the cord `cord_id` they may see, in the spaces' order (oldest first).
///
/// Through the gate ([`query_cord_spaces_for_member`]); no lock. A
/// space deleted between the gate's read and the count's is left out.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
pub async fn query_cord_chat_unread_list<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Vec<CordChatUnread>, CordChatError> {
    let spaces =
        query_cord_spaces_for_member(client, cord_id, actor_id, CordSpaceKind::Chat).await?;
    if spaces.is_empty() {
        return Ok(Vec::new());
    }
    let space_ids: Vec<Uuid> = spaces.iter().map(|space| space.id).collect();
    let cap = i64::try_from(CORD_CHAT_UNREAD_COUNT_MAX).unwrap_or(i64::MAX);
    // each space's counts stop at the cap's worth of matching rows, in `seq`
    // order over an index. Unread, over the messages' unique one: the
    // reader's own and deleted messages past the marker are scanned past,
    // not counted.
    let rows = client
        .query(
            "SELECT s.space_id, s.last_seq, COALESCE(r.seq, 0) AS read_seq,
                COUNT(u.seq) AS unread
             FROM cord_chat_space s
             LEFT JOIN cord_read_marker r ON r.space_id = s.space_id AND r.actor_id = $2
             LEFT JOIN LATERAL (
                 SELECT m.seq FROM cord_chat_message m
                 WHERE m.space_id = s.space_id AND m.seq > COALESCE(r.seq, 0)
                   AND m.deleted_at IS NULL
                   AND m.author_id IS DISTINCT FROM $2
                 ORDER BY m.seq
                 LIMIT $3
             ) u ON true
             WHERE s.space_id = ANY($1)
             GROUP BY s.space_id, s.last_seq, r.seq",
            &[&space_ids, &actor_id, &cap],
        )
        .await?;
    // Mentions, over `(actor_id, space_id, seq)`: a mention row is never of
    // the reader's own message (no message mentions its author's account)
    // nor of a deleted one (a delete drops its rows), so every row past the
    // marker counts, and the mentions are a subset of the unread.
    let mention_rows = client
        .query(
            "SELECT s.space_id, COUNT(n.seq) AS mentions
             FROM cord_chat_space s
             LEFT JOIN cord_read_marker r ON r.space_id = s.space_id AND r.actor_id = $2
             LEFT JOIN LATERAL (
                 SELECT c.seq FROM cord_chat_mention c
                 WHERE c.actor_id = $2 AND c.space_id = s.space_id
                   AND c.seq > COALESCE(r.seq, 0)
                 ORDER BY c.seq
                 LIMIT $3
             ) n ON true
             WHERE s.space_id = ANY($1)
             GROUP BY s.space_id",
            &[&space_ids, &actor_id, &cap],
        )
        .await?;
    let mentions_of = |space_id: Uuid| -> i64 {
        mention_rows
            .iter()
            .find(|row| row.get::<_, Uuid>(0) == space_id)
            .map_or(0, |row| row.get(1))
    };
    let mut unread: Vec<CordChatUnread> = rows
        .iter()
        .map(|row| CordChatUnread {
            space_id: row.get(0),
            last_seq: row.get(1),
            read_seq: row.get(2),
            unread: row.get(3),
            // two statements, two snapshots: never more than the unread
            mentions: mentions_of(row.get(0)).min(row.get(3)),
        })
        .collect();
    unread.sort_by_key(|u| space_ids.iter().position(|id| *id == u.space_id));
    Ok(unread)
}

/// What each of `holds`, chat holds a reader may read, is about
/// ([`crate::cord_hold_queries`] §What a hold is about), in their order.
///
/// A held edit's message as it stands: its body, and how many files it
/// carries, which the edit keeps. One read for the whole batch, each message
/// checked against its hold's space; a new message is about nothing written,
/// and answers an empty context. A plain read.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_hold_contexts<C: GenericClient + ?Sized>(
    client: &C,
    holds: &[&CordHoldRow],
) -> Result<Vec<CordHoldContext>, CellError> {
    let message_ids: Vec<Uuid> = holds.iter().filter_map(|hold| hold.edits_id).collect();
    let rows = if message_ids.is_empty() {
        Vec::new()
    } else {
        client
            .query(
                "SELECT m.id, m.space_id, m.body,
                        (SELECT count(*) FROM cord_chat_attachment a WHERE a.message_id = m.id)
                 FROM cord_chat_message m
                 WHERE m.id = ANY($1) AND m.deleted_at IS NULL",
                &[&message_ids],
            )
            .await?
    };
    Ok(holds
        .iter()
        .map(|hold| {
            let mut context = CordHoldContext::new(hold.id);
            // a delete drops its held edit, so the message stands while one waits
            context.replaces = hold.edits_id.and_then(|message_id| {
                rows.iter()
                    .find(|row| {
                        row.get::<_, Uuid>(0) == message_id
                            && row.get::<_, Uuid>(1) == hold.space_id
                    })
                    .map(|row| CordHoldReplaces {
                        title: None,
                        body: row.get(2),
                        attachment_count: row.get(3),
                    })
            });
            context
        })
        .collect())
}
