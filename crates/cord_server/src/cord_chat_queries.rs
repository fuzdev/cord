//! Queries for chat spaces and their messages, over the `cord_chat`
//! namespace's tables ([`crate::migrations::CORD_CHAT_SCHEMA`]).
//!
//! A chat space is a space ([`crate::cord_space_queries`]) of kind
//! [`CordSpaceKind::Chat`], with a counter row in `cord_chat_space` made in
//! the transaction that creates it ([`query_cord_chat_space_create`]) and
//! dropped in the one that deletes it ([`query_cord_chat_space_delete`]);
//! a deleted chat space keeps its messages but loses its counter. Its
//! messages are rows of `cord_chat_message`, each with its place in the
//! space, `seq`, taken from the counter: strictly increasing in commit
//! order, with no gap a committed message leaves, so a reader pages by it
//! and a reader catching up asks for what's after the last one it has.
//!
//! **Who sees a chat space.** Every read and write of a space's messages
//! and read markers goes through one of a gate pair over one membership
//! read, `query_cord_chat_member` (a live member of the cord,
//! `query_cord_member_role`, read afresh): [`query_cord_chat_space_for_member`]
//! for one named space, a live chat space of that cord, and
//! [`query_cord_chat_spaces_for_member`] for every live chat space of the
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
//! can tell its own message by it. A purge nulls the author, after which no
//! one can repeat their nonce; rows with a null author never collide.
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
//! as the message is written, against the cord's live members then: each
//! name reaches every live actor of its account in the cord, an unknown
//! name, a former member's, a purged one's, or a soft-deleted account's
//! reaches no one, and nothing a body names refuses the message. The
//! author's own account is never mentioned, none of its actors, since a
//! name is the person who wrote it. Past [`CORD_CHAT_MESSAGE_MENTION_MAX`]
//! actors, in the body's order, the later names reach no one. What's
//! resolved is stored as `cord_chat_mention` rows and answered with the
//! message as its `mentions` (sorted actor ids), so a later rule of who may
//! mention whom lands in one place. The body stays plain text. An edit
//! resolves its new body afresh against the members then, replacing the
//! rows; an edit whose body and resolved mentions both match the message's
//! changes nothing, while the same body reaching a different set (a member
//! who has joined, or one mentioned who has gone, since) is a change. A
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
//! [`CORD_CHAT_REACTION_EMOJIS`], and take their reaction back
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
//! **Locks.** A message create takes no cord lock and adds nothing to the
//! membership changes' order (`cord_member_queries`): it takes the author's
//! account row `FOR KEY SHARE`, then reads the gate, then locks the space's
//! counter row (`FOR NO KEY UPDATE`), which only a create, a change to who
//! sees the space (`FOR UPDATE`), and a space delete lock, then reads the
//! space's audience and re-checks the author against it, then looks for the
//! nonce, then bumps the counter and inserts. The gate read came before the
//! counter, so a change to who sees the space that committed while the
//! create waited there is seen only now: an author it closed the space to is
//! refused `SpaceNotFound`, as the gate would answer after it, and the
//! mentions are kept only within that audience. An edit, a delete, and a
//! reaction re-check their actor the same way once they hold the counter. The
//! counter's lock makes the nonce's lookup exact: two creates in one space
//! run one at a time from it, so a repeat sees the first's message once that
//! commits, and a repeat takes no number, leaving no gap. The account row
//! comes first because the spine's purge holds it `FOR UPDATE` before it
//! deletes the account's actors (the spine's contract in
//! `fuz_auth::account_queries`): a purge
//! that commits first is waited out, and the gate then finds no member,
//! while a create that holds the row first makes the purge wait until it
//! commits, after which the purge's cascade nulls the new message's
//! `author_id` like the rest. `FOR KEY SHARE` conflicts with nothing else
//! the spine takes on the row, so a create never waits on a login or a soft
//! delete. Two creates in one space run one at a time from the counter's
//! update to commit; creates in different spaces don't meet.
//!
//! A body that names anyone adds one step between the gate and the counter:
//! the cord's live members among the names (the author's own account left
//! out) are read with no lock; the accounts of the first
//! [`CORD_CHAT_MESSAGE_MENTION_MAX`] of them in the body's order, and no
//! others, are locked `FOR KEY SHARE` in account id order, in one
//! statement; then those actors are read again under the locks, so one who
//! left or was purged meanwhile drops. No account outside the cord is
//! locked, and at most the cap's worth are. So a purge of a mentioned member
//! is waited out, and the read then finds them gone and mentions no one, or
//! waits for the create to commit, after which its cascade takes the new
//! mention row. The step adds no edge: `FOR KEY SHARE`
//! conflicts only with a purge's `FOR UPDATE` and its delete (the spine's
//! revoke and last-admin guard take `FOR NO KEY UPDATE`, and a ban `FOR KEY
//! SHARE`, none of which conflict); the step comes before the counter, so a
//! create never waits on an account while holding the counter; and a purge
//! holding a mentioned account needs nothing a create holds by then (the
//! author's account and the other named ones, key share, which it doesn't
//! write): the counter not at all, and the new message's rows only once the
//! create commits. The mention rows' inserts take foreign-key `KEY SHARE`
//! locks on the mentioned actors, whose accounts are already held, on the
//! new message, and on the space's cell, which a space delete's `FOR NO KEY
//! UPDATE` doesn't conflict with.
//!
//! A space delete drops the counter row in its transaction, after locking
//! the space's cell (`FOR NO KEY UPDATE`, which the message insert's
//! foreign-key `KEY SHARE` on the cell doesn't conflict with, so a create
//! never waits on the delete holding anything it needs). A create that
//! reached the counter first makes the delete wait, and its message lands
//! before the delete; one that reaches it after the delete commits finds no
//! counter row and is [`CordChatError::SpaceNotFound`], even if its gate
//! read saw the space live. So no message commits into a space after its
//! delete.
//!
//! A membership change that commits before the gate's read is honored. One
//! that commits after it doesn't stop the message, which may still commit
//! after the change (a remove, ban, or role change takes no lock a create
//! holds): the two serialize as the message first, since neither reads what
//! the other writes.
//!
//! An edit, a delete, or a reaction takes the actor's account row `FOR KEY
//! SHARE` first, as a create does, then reads the gate (which answers the
//! actor's role, read afresh), then the space's counter `FOR KEY SHARE`, then
//! the message's row `FOR NO KEY UPDATE`, by its id and space, and applies the
//! rules to the locked row. The counter's key share doesn't conflict with a
//! create's `FOR NO KEY UPDATE`, so a change never waits on a create, but it
//! does conflict with a space delete's dropping the row: a change that holds it
//! makes the delete wait, and one that comes after finds no counter and is
//! [`CordChatError::SpaceNotFound`], so nothing changes in a space after its
//! delete. Two changes to one message run one at a time from its row, the
//! second reading what the first wrote. A purge's cascade nulls `author_id` and
//! `deleted_by` with an update of the row: the author's own edit or delete
//! holds the author's account first, so a purge is waited out (the gate then
//! finds no member) or waits for it; a moderator's delete locks the author's
//! account too, before the counter (below), so it either waits there until the
//! purge commits, then reads the author nulled (a purged author's message), or
//! holds the account first and makes the purge wait for it. The author's role,
//! which a moderated delete weighs (live, else their newest grant's), is a
//! plain read with no lock, as the actor's own is: the other managing writes
//! read roles afresh without the cord's lock too, and a role change that
//! commits after the read serializes as the delete first. No change adds an
//! edge to the membership changes' order.
//!
//! An edit locks the accounts its new body names right after the gate, as a
//! create does, before the counter and the message's row, then replaces the
//! message's mention rows. The edit may meet a purge of an actor the message
//! mentioned before: the purge's cascade deletes that actor's rows while the
//! edit deletes the message's, and whichever reaches a row second waits for
//! the first to commit. The edit waits on no account by then, and the purge
//! needs nothing else it holds (an edited message is its live author's, whose
//! account the edit holds and the purge of another account doesn't write), so
//! the wait never closes a cycle.
//!
//! A delete drops rows from two tables a purge's cascade deletes from too, a
//! message's mentions and its reactions (an actor may be both, and the author
//! may have reacted), so it never meets a purge there midway. After the gate
//! it reads the author's account with no lock and locks it `FOR KEY SHARE`,
//! before the counter: a purge of the author, which writes the message's row,
//! is waited out holding nothing it needs, or waits at the account. Then,
//! holding the message's row, it locks `FOR KEY SHARE`, in id order, the
//! accounts of every actor with a mention or reaction row on the message,
//! before it drops either. Under the row lock those rows only shrink (every
//! verb that writes them holds the row; a purge only deletes), so the set
//! read is the set dropped. A purge of one of those accounts that holds it
//! first is waited out while the delete holds the row, which that purge
//! doesn't write (the author's account is held already, so it's another's);
//! one that comes after waits at the account until the delete commits, its
//! cascade then finding the rows gone. No edge is added: `FOR KEY SHARE`
//! meets only a purge.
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
//! A read set takes the reader's account row `FOR KEY SHARE` first, as a
//! create does, then reads the gate, then reads the counter with no lock
//! and upserts the marker, whose row only the reader's own sets lock: it
//! adds no edge. A set racing a space delete may land its marker beside the
//! deleted space's messages, where markers stay anyway. The unread list
//! reads with no lock.
//!
//! A join ([`query_cord_chat_read_all`], from an invite accept, which holds
//! the cord's row lock and has just granted the joiner their role) reads
//! the cord's live chat spaces and their counters with no lock and upserts
//! the joiner's markers. Its inserts take foreign-key `KEY SHARE` locks on
//! the joiner's actor row, which the grant's insert already holds, and on
//! each space's cell, which a space delete's `FOR NO KEY UPDATE` doesn't
//! conflict with; the marker rows it may update are the joiner's own. So it
//! adds no edge: a space create waits on the cord's lock and starts the
//! joiner at `0`, a delete that commits first leaves its space out (a later
//! one finds the marker beside its messages, where markers stay), and
//! messages that commit after the insert's snapshot land past the marker,
//! unread, which is what they are to the joiner.
//!
//! Call the write functions inside a transaction; their locks are held until
//! it ends.

use std::collections::HashMap;

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use fuz_db::tokio_postgres::Row;
use fuz_db::{col, iso8601_timestamp_expr, qualify_columns};
use uuid::Uuid;

use crate::cord_authz::CordRole;
use crate::cord_chat_attachment_queries::{
    CordChatAttachment, CordChatAttachmentDraft, query_cord_chat_attachments_admit,
    query_cord_chat_attachments_delete, query_cord_chat_attachments_fill,
    query_cord_chat_attachments_insert,
};
use crate::cord_member_queries::{
    live_cord_grant_sql, query_cord_member_ever, query_cord_member_role,
};
use crate::cord_read_marker_queries::query_cord_read_marker_advance;
use crate::cord_space_queries::{
    CORD_SPACE_CELL_KIND, CordKindMounts, CordSpaceKind, CordSpaceRow, LIVE_SPACES_OF_CORD,
    cord_space_visible_sql, query_cord_space_audience, query_cord_space_get, query_cord_spaces,
};
use crate::cord_text::{
    cord_text_is_blank, cord_text_length, cord_text_mention_usernames, cord_text_trim,
};
use crate::roles::{CORD_ROLES, CORD_SCOPE_KIND};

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

/// The emoji a member may react to a message with.
///
/// In the order a message's reactions are answered. Each is compared as stored,
/// its variation selector included (the heart is U+2764 U+FE0F). The TS twin is
/// `CORD_CHAT_REACTION_EMOJIS` in `cord_action_specs.ts`, which its test
/// reads out of this list, so keep each entry a string of `\u{…}` escapes
/// in uppercase hex.
pub const CORD_CHAT_REACTION_EMOJIS: [&str; 7] = [
    "\u{1F44D}",        // thumbs up
    "\u{2764}\u{FE0F}", // red heart
    "\u{1F602}",        // tears of joy
    "\u{1F62E}",        // open mouth
    "\u{1F622}",        // crying
    "\u{1F389}",        // party popper
    "\u{1F440}",        // eyes
];

/// The palette's own copy of `emoji` ([`CORD_CHAT_REACTION_EMOJIS`]), or
/// `None` when it isn't one of them.
#[must_use]
pub fn cord_chat_reaction_emoji(emoji: &str) -> Option<&'static str> {
    CORD_CHAT_REACTION_EMOJIS
        .iter()
        .copied()
        .find(|palette| *palette == emoji)
}

/// The most actors one message mentions: past it, the names written later
/// in the body mention no one. The TS twin is
/// `CORD_CHAT_MESSAGE_MENTION_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_MESSAGE_MENTION_MAX: usize = 20;

/// The longest message nonce, in characters. The TS twin is
/// `CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX: usize = 64;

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
    pub attachments: Vec<CordChatAttachment>,
}

/// One emoji's reactions to a message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatReaction {
    /// One of [`CORD_CHAT_REACTION_EMOJIS`].
    pub emoji: &'static str,
    /// Who reacted with it, at least one: in the order they reacted, then by
    /// id.
    pub actor_ids: Vec<Uuid>,
}

/// A message create's outcome: the message, and whether this create wrote
/// it, or found it already written under its nonce.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageCreated {
    pub message: CordChatMessageRow,
    pub created: bool,
    /// Who the new message's push may reach, read under the counter's lock
    /// (`crate::cord_space_queries::query_cord_space_audience`): `None` for
    /// everyone in the cord, an open space's, else the restricted space's
    /// viewers. `None` too for a repeat, which pushes nothing.
    pub audience: Option<Vec<Uuid>>,
}

/// Whether `nonce` is a message nonce.
///
/// 1 to [`CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX`] ASCII letters, digits, `-`,
/// and `_`, as a UUID or a base64url token is. The TS twin is
/// `CordChatMessageNonce` in `cord_action_specs.ts`.
#[must_use]
pub fn is_cord_chat_message_nonce(nonce: &str) -> bool {
    (1..=CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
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
/// In this order: trimmed ([`cord_text_trim`]), then, when blank
/// ([`cord_text_is_blank`]), the empty string if `attached` and refused if
/// not, so a blank body is stored as `''`, never as the invisible characters
/// it held; then at most [`CORD_CHAT_MESSAGE_MAX`] code points. The TS twin
/// is `CordChatMessageBody` in `cord_action_specs.ts`, which keeps a blank
/// body as the empty string, as `attached` does here, and the create input's
/// check refuses one with no file.
///
/// U+0000, which a text column can't store, never gets here: the spine's
/// dispatcher refuses it anywhere in a request's params (`params_nul`).
///
/// # Errors
///
/// [`CordChatBodyError`] naming the first rule the body breaks.
pub fn validate_cord_chat_message_body(
    body: &str,
    attached: bool,
) -> Result<String, CordChatBodyError> {
    let body = cord_text_trim(body);
    if cord_text_is_blank(body) {
        return if attached {
            Ok(String::new())
        } else {
            Err(CordChatBodyError::Blank)
        };
    }
    if cord_text_length(body) > CORD_CHAT_MESSAGE_MAX {
        return Err(CordChatBodyError::TooLong);
    }
    Ok(body.to_owned())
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
    /// A driver or decode failure.
    #[error(transparent)]
    Db(#[from] CellError),
    /// A fact-store query's failure.
    #[error(transparent)]
    Fact(#[from] fuz_fact::FactError),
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

/// Read whom `body` mentions in the chat space `space_id` of the cord
/// `cord_id` now, as written by an actor of the account
/// `author_account_id`, locking their accounts (module doc §Mentions,
/// §Locks): every live actor in the cord of each account named who may see
/// the space, but none of the author's own account, the first
/// [`CORD_CHAT_MESSAGE_MENTION_MAX`] in the body's order, answered sorted.
///
/// Three statements: the cord's live members among the names, read with no
/// lock; then the accounts of the first [`CORD_CHAT_MESSAGE_MENTION_MAX`] of
/// them, and only those, locked `FOR KEY SHARE` in id order; then those
/// actors read again under the locks, so one who left or was purged
/// meanwhile drops. No one outside the cord is locked.
async fn query_cord_chat_mention_resolve<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    author_account_id: Uuid,
    body: &str,
) -> Result<Vec<Uuid>, CellError> {
    let mut usernames: Vec<String> = Vec::new();
    for username in cord_text_mention_usernames(body) {
        if !usernames.contains(&username) {
            usernames.push(username);
        }
    }
    if usernames.is_empty() {
        return Ok(Vec::new());
    }
    // only the space's viewers: a name reaches no one who can't read it
    let sql = live_cord_grant_sql(
        "ac.id, a.id, a.username",
        &format!(
            "rg.scope_id = $3 AND a.username = ANY($4) AND a.id <> $5
             AND EXISTS (SELECT 1 FROM cell ms WHERE ms.id = $6 AND {visible})
             ORDER BY ac.id",
            visible = cord_space_visible_sql("ms", "ac.id"),
        ),
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &usernames,
                &author_account_id,
                &space_id,
            ],
        )
        .await?;
    let members: Vec<(Uuid, Uuid, String)> = rows
        .iter()
        .map(|row| (row.get(0), row.get(1), row.get(2)))
        .collect();
    // the first actors in the body's order, and their accounts
    let mut chosen: Vec<Uuid> = Vec::new();
    let mut account_ids: Vec<Uuid> = Vec::new();
    'names: for username in &usernames {
        for (actor_id, account_id, _) in members.iter().filter(|(.., name)| name == username) {
            if chosen.len() == CORD_CHAT_MESSAGE_MENTION_MAX {
                break 'names;
            }
            if !chosen.contains(actor_id) {
                chosen.push(*actor_id);
            }
            if !account_ids.contains(account_id) {
                account_ids.push(*account_id);
            }
        }
    }
    if chosen.is_empty() {
        return Ok(Vec::new());
    }
    client
        .query(
            "SELECT id FROM account WHERE id = ANY($1) ORDER BY id FOR KEY SHARE",
            &[&account_ids],
        )
        .await?;
    // under the locks, a purge that committed while one waited is seen gone,
    // and so is a member who left, or lost the space, meanwhile
    let sql = live_cord_grant_sql(
        "DISTINCT ac.id",
        &format!(
            "rg.scope_id = $3 AND ac.id = ANY($4)
             AND EXISTS (SELECT 1 FROM cell ms WHERE ms.id = $5 AND {visible})",
            visible = cord_space_visible_sql("ms", "ac.id"),
        ),
    );
    let rows = client
        .query(
            &sql,
            &[
                &CORD_SCOPE_KIND,
                &CORD_ROLES.as_slice(),
                &cord_id,
                &chosen,
                &space_id,
            ],
        )
        .await?;
    let mut mentions: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    mentions.sort_unstable();
    Ok(mentions)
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
    let mut by_message: HashMap<Uuid, [Vec<Uuid>; CORD_CHAT_REACTION_EMOJIS.len()]> =
        HashMap::new();
    for row in &rows {
        let emoji: &str = row.get(1);
        let Some(index) = CORD_CHAT_REACTION_EMOJIS.iter().position(|e| *e == emoji) else {
            continue;
        };
        by_message.entry(row.get(0)).or_default()[index].push(row.get(2));
    }
    for message in messages.iter_mut() {
        let Some(actors) = by_message.remove(&message.id) else {
            continue;
        };
        message.reactions = CORD_CHAT_REACTION_EMOJIS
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

/// Make the counter row of the new chat space `space_id`, in the
/// transaction that creates the space.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_space_create<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "INSERT INTO cord_chat_space (space_id) VALUES ($1)",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Drop the counter row of the chat space `space_id`, in the transaction
/// that deletes the space.
///
/// A create waiting at the counter is ordered before the delete, and one
/// after it finds no counter (module doc §Locks). The messages stay.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_space_delete<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .execute(
            "DELETE FROM cord_chat_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Who a chat write's push may reach, read holding the space's counter
/// ([`query_cord_space_audience`]), refusing the writing actor `actor_id`
/// when the space is restricted and they aren't among its viewers.
///
/// The write's gate read came before the counter, so a change to who sees
/// the space (a list removal, restricting it, a demotion) that committed
/// while the write waited at the counter isn't in the gate's read; this is
/// where the write sees it, and the actor then reads the space as missing
/// (`SpaceNotFound`), as the gate would have answered after the change. An
/// open space has no audience to check.
async fn query_cord_chat_write_audience<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<Option<Vec<Uuid>>, CordChatError> {
    let audience = query_cord_space_audience(client, cord_id, space_id).await?;
    if audience
        .as_ref()
        .is_some_and(|viewers| !viewers.contains(&actor_id))
    {
        return Err(CordChatError::SpaceNotFound);
    }
    Ok(audience)
}

/// Keep of `mentions` only the actors in `audience`, when the space is
/// restricted: the mentions were resolved before the counter, and a change
/// that committed since may have closed the space to one of them.
fn retain_audience(mentions: &mut Vec<Uuid>, audience: Option<&[Uuid]>) {
    if let Some(viewers) = audience {
        mentions.retain(|id| viewers.contains(id));
    }
}

/// Lock the chat space `space_id`'s counter `FOR UPDATE`.
///
/// A change to who sees the space takes it, holding the space's row (module
/// doc §Locks), so every
/// chat write's push reads its audience wholly before the change or wholly
/// after it. A space with no counter (deleted) locks nothing.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_space_audience_lock<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
) -> Result<(), CellError> {
    client
        .query_opt(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR UPDATE",
            &[&space_id],
        )
        .await?;
    Ok(())
}

/// Require that the actor `actor_id` is a live member of the cord `cord_id`
/// now: the membership read both gates share (module doc).
///
/// Answers their role, as read.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
async fn query_cord_chat_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<CordRole, CordChatError> {
    query_cord_member_role(client, cord_id, actor_id)
        .await?
        .ok_or(CordChatError::CordNotFound)
}

/// The chat space `space_id` of the cord `cord_id`, when the actor
/// `actor_id` may see it now: the gate of every read and write that names a
/// space (module doc).
///
/// The actor's role is read afresh (`query_cord_chat_member`: a live
/// grant on a live actor of a live account), then the space: a live space of
/// the cord of kind [`CordSpaceKind::Chat`] that the actor may see
/// (`crate::cord_space_queries::cord_space_visible_sql`). A plain read with
/// no lock.
/// Answers the space and the actor's role as read, which moderation weighs.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord,
/// [`CordChatError::SpaceNotFound`] when it holds no such chat space, or a
/// driver failure.
pub async fn query_cord_chat_space_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
) -> Result<(CordSpaceRow, CordRole), CordChatError> {
    let role = query_cord_chat_member(client, cord_id, actor_id).await?;
    let space = query_cord_space_get(client, cord_id, space_id, actor_id, CordKindMounts::ALL)
        .await?
        .filter(|space| space.kind == CordSpaceKind::Chat)
        .ok_or(CordChatError::SpaceNotFound)?;
    Ok((space, role))
}

/// The live chat spaces of the cord `cord_id` the actor `actor_id` may see
/// now (`crate::cord_space_queries::cord_space_visible_sql`), oldest first.
///
/// The gate of every read across a cord's chat spaces, the sibling of
/// [`query_cord_chat_space_for_member`] (module doc). A plain read with no
/// lock.
///
/// # Errors
///
/// [`CordChatError::CordNotFound`] when the actor isn't in the cord, or a
/// driver failure.
pub async fn query_cord_chat_spaces_for_member<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<Vec<CordSpaceRow>, CordChatError> {
    query_cord_chat_member(client, cord_id, actor_id).await?;
    let mut spaces = query_cord_spaces(client, cord_id, actor_id, CordKindMounts::ALL).await?;
    spaces.retain(|space| space.kind == CordSpaceKind::Chat);
    Ok(spaces)
}

/// What a message create writes: its place, its author, its text, its
/// nonce, and its files.
#[derive(Debug, Clone, Copy)]
pub struct CordChatMessageDraft<'a> {
    pub cord_id: Uuid,
    pub space_id: Uuid,
    /// The writing actor.
    pub author_id: Uuid,
    /// The writing actor's account.
    pub author_account_id: Uuid,
    /// Validated ([`validate_cord_chat_message_body`]).
    pub body: &'a str,
    /// Validated ([`is_cord_chat_message_nonce`]).
    pub nonce: &'a str,
    /// The files it carries, in order, at most
    /// [`crate::cord_chat_attachment_queries::CORD_CHAT_ATTACHMENT_MAX`]; the
    /// author must hold each.
    pub attachments: &'a [CordChatAttachmentDraft],
}

/// Write `draft`'s message to its chat space, returning it, or answer the
/// message its author already wrote there under its nonce, writing nothing
/// (module doc).
///
/// The locks are the module doc's: the author's account row, then the
/// facts its files name, then the space's counter. A repeat is checked as a
/// create is, its files' possession included, then answers the first.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_message_create<C: GenericClient + ?Sized>(
    client: &C,
    draft: &CordChatMessageDraft<'_>,
) -> Result<CordChatMessageCreated, CordChatError> {
    let CordChatMessageDraft {
        cord_id,
        space_id,
        author_id,
        author_account_id,
        body,
        nonce,
        attachments,
    } = *draft;
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&author_account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    query_cord_chat_space_for_member(client, cord_id, space_id, author_id).await?;
    // the facts before anything else past the account: only the orphan sweep
    // locks one harder, and it skips a held one
    if !attachments.is_empty() {
        query_cord_chat_attachments_admit(client, author_id, attachments).await?;
    }
    let mut mentions =
        query_cord_chat_mention_resolve(client, cord_id, space_id, author_account_id, body).await?;
    // a live chat space has its counter; a delete that committed since the
    // gate's read took it away
    if client
        .query_opt(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR NO KEY UPDATE",
            &[&space_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::SpaceNotFound);
    }
    // under the counter's lock, a change to who sees the space has committed
    // before this read, or waits for this write to commit; one that
    // committed since the gate's read may have closed the space to the
    // author, who then reads it as missing, a repeat of a nonce included
    let audience = query_cord_chat_write_audience(client, cord_id, space_id, author_id).await?;
    retain_audience(&mut mentions, audience.as_deref());
    // under the counter's lock, a create with this nonce before this one has
    // committed, so its message is seen here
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
        return Ok(CordChatMessageCreated {
            message,
            created: false,
            audience: None,
        });
    }
    let counter = client
        .query_one(
            "UPDATE cord_chat_space SET last_seq = last_seq + 1
             WHERE space_id = $1
             RETURNING last_seq",
            &[&space_id],
        )
        .await?;
    let seq: i64 = counter.get(0);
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
    Ok(CordChatMessageCreated {
        message,
        created: true,
        audience,
    })
}

/// Who asks to change a message, and where: the actor and their account,
/// the message, and the space and cord it's named under.
#[derive(Debug, Clone, Copy)]
pub struct CordChatMessageTarget {
    pub cord_id: Uuid,
    pub space_id: Uuid,
    pub message_id: Uuid,
    /// The acting actor.
    pub actor_id: Uuid,
    /// The acting actor's account.
    pub account_id: Uuid,
}

/// A message edit's or delete's outcome: the message as it now stands, and
/// whether this call changed it (`false` for an edit to the body it already
/// has, or a delete of a message already deleted).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageChanged {
    pub message: CordChatMessageRow,
    pub changed: bool,
    /// Who the change's push may reach, as [`CordChatMessageCreated`]'s.
    pub audience: Option<Vec<Uuid>>,
}

/// A message delete's outcome: [`CordChatMessageChanged`], and whether the
/// deleter wasn't its author (a moderated delete, which is audited).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordChatMessageDeleted {
    pub deleted: CordChatMessageChanged,
    pub moderated: bool,
}

/// What a change to a message locks besides its row: the parts of
/// `lock_cord_chat_message` that differ by verb.
#[derive(Debug, Clone, Copy)]
enum CordChatMessageChange<'a> {
    /// An edit to `body`: the accounts it mentions, resolved and answered.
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
    /// Who a push of the change may reach, read under the counter's lock.
    audience: Option<Vec<Uuid>>,
}

/// Lock and read the message `target` names, after the locks every change
/// to a message takes first (module doc §Locks): the actor's account, the
/// gate, then what `change` adds (an edit's mentioned accounts, a delete's
/// author's account), the space's counter, then the message's row, its
/// mentions and reactions filled.
async fn lock_cord_chat_message<C: GenericClient + ?Sized>(
    client: &C,
    target: &CordChatMessageTarget,
    change: CordChatMessageChange<'_>,
) -> Result<LockedChatMessage, CordChatError> {
    let CordChatMessageTarget {
        cord_id,
        space_id,
        message_id,
        actor_id,
        account_id,
    } = *target;
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    let (_, role) = query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
    let mut mentions = match change {
        CordChatMessageChange::Edit { body } => {
            query_cord_chat_mention_resolve(client, cord_id, space_id, account_id, body).await?
        }
        CordChatMessageChange::Delete => {
            // read unlocked, then locked: a purge of the author that commits
            // meanwhile is waited out here, holding nothing it writes, and
            // nulls the author the row lock below then reads
            if let Some(author) = client
                .query_opt(
                    "SELECT a.account_id FROM cord_chat_message m
                     JOIN actor a ON a.id = m.author_id
                     WHERE m.id = $1 AND m.space_id = $2",
                    &[&message_id, &space_id],
                )
                .await?
            {
                let author_account_id: Uuid = author.get(0);
                client
                    .query_opt(
                        "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
                        &[&author_account_id],
                    )
                    .await?;
            }
            Vec::new()
        }
        CordChatMessageChange::React => Vec::new(),
    };
    // a space delete that committed since the gate's read took the counter
    // away; one that comes after waits on this lock
    if client
        .query_opt(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR KEY SHARE",
            &[&space_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::SpaceNotFound);
    }
    // under the counter's lock, as a create reads and checks it
    let audience = query_cord_chat_write_audience(client, cord_id, space_id, actor_id).await?;
    retain_audience(&mut mentions, audience.as_deref());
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
        audience,
    })
}

/// Replace the body of the message `target` names with `body`, as its
/// author, and answer it (module doc §Edits and deletes).
///
/// The prior body is kept as a revision, the message's `revision` bumped and
/// `edited_at` stamped. A body the same as the one it has changes nothing.
/// `body` is validated as for a message with files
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
) -> Result<CordChatMessageChanged, CordChatError> {
    let LockedChatMessage {
        message,
        mentions,
        audience,
        ..
    } = lock_cord_chat_message(client, target, CordChatMessageChange::Edit { body }).await?;
    if message.deleted_at.is_some() {
        return Err(CordChatError::MessageNotFound);
    }
    if message.author_id != Some(target.actor_id) {
        return Err(CordChatError::MessageForbidden);
    }
    // a message's files are fixed, so what the row lock read stands
    if body.is_empty() && message.attachments.is_empty() {
        return Err(CordChatError::BodyBlank);
    }
    if message.body == body && message.mentions == mentions {
        return Ok(CordChatMessageChanged {
            message,
            changed: false,
            audience,
        });
    }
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
    Ok(CordChatMessageChanged {
        message,
        changed: true,
        audience,
    })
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
    let LockedChatMessage {
        message,
        role,
        audience,
        ..
    } = lock_cord_chat_message(client, target, CordChatMessageChange::Delete).await?;
    let by_author = message.author_id == Some(target.actor_id);
    if !by_author && !query_cord_chat_may_moderate(client, target.cord_id, &message, role).await? {
        return Err(CordChatError::MessageForbidden);
    }
    if message.deleted_at.is_some() {
        return Ok(CordChatMessageDeleted {
            deleted: CordChatMessageChanged {
                message,
                changed: false,
                audience,
            },
            moderated: false,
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
                &target.actor_id,
                &by_author,
                &dropped_reactions,
            ],
        )
        .await?;
    Ok(CordChatMessageDeleted {
        deleted: CordChatMessageChanged {
            message: decode_message_row(&row),
            changed: true,
            audience,
        },
        moderated: !by_author,
    })
}

/// Lock, `FOR KEY SHARE` in id order, the accounts of every actor with a
/// mention or reaction row on `message`, whose row the caller holds: a
/// delete's step before it drops those rows (module doc §Locks), so a purge
/// of one of those accounts is waited out, or waits, rather than meeting the
/// delete midway through the two tables.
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
    let LockedChatMessage {
        message, audience, ..
    } = lock_cord_chat_message(client, target, CordChatMessageChange::React).await?;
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
        .execute(sql, &[&message.id, &target.actor_id, &emoji])
        .await?
        > 0;
    if !changed {
        return Ok(CordChatMessageChanged {
            message,
            changed: false,
            audience,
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
        changed: true,
        audience,
    })
}

/// Whether an actor holding `role` in the cord `cord_id` may delete
/// `message`, written by someone else: by remove's tiers against its
/// author's live role, else against the role of the author's newest cord
/// grant (a former member, or a soft-deleted actor or account, judged as a
/// ban judges them), and by any owner or steward once the author is purged.
/// Plain reads with no lock (module doc §Locks).
async fn query_cord_chat_may_moderate<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    message: &CordChatMessageRow,
    role: CordRole,
) -> Result<bool, CordChatError> {
    let Some(author_id) = message.author_id else {
        return Ok(role.can_manage());
    };
    let author_role = match query_cord_member_role(client, cord_id, author_id).await? {
        Some(live) => Some(live),
        None => query_cord_member_ever(client, cord_id, author_id)
            .await?
            .map(|(_, last)| last),
    };
    // an author who never held a role here can't have written in the cord;
    // read as purged if one ever turns up
    Ok(author_role.map_or_else(|| role.can_manage(), |author| role.can_remove(author)))
}

/// A page of the messages in the chat space `space_id` of the cord
/// `cord_id`, as the actor `actor_id` reads it: [`CordChatMessagePage`]
/// says which. Through the gate ([`query_cord_chat_space_for_member`]); no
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
    query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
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

/// Move the actor `actor_id`'s read marker in the chat space `space_id` of
/// the cord `cord_id` up to `seq`, and answer the marker as stored.
///
/// `seq` is first bounded by the space's newest message, so a marker never
/// runs ahead of what's written; a marker already past it stays. Through the
/// gate ([`query_cord_chat_space_for_member`]); the locks are the module
/// doc's: the reader's account row, then the marker's.
///
/// # Errors
///
/// [`CordChatError`] naming the refusal, or a driver failure.
pub async fn query_cord_chat_read_set<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    actor_id: Uuid,
    account_id: Uuid,
    seq: i64,
) -> Result<i64, CordChatError> {
    // a purge that holds the account is waited out, and its account is gone
    if client
        .query_opt(
            "SELECT 1 FROM account WHERE id = $1 FOR KEY SHARE",
            &[&account_id],
        )
        .await?
        .is_none()
    {
        return Err(CordChatError::CordNotFound);
    }
    query_cord_chat_space_for_member(client, cord_id, space_id, actor_id).await?;
    // a delete that committed since the gate's read took the counter away
    let Some(counter) = client
        .query_opt(
            "SELECT last_seq FROM cord_chat_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?
    else {
        return Err(CordChatError::SpaceNotFound);
    };
    let last_seq: i64 = counter.get(0);
    Ok(query_cord_read_marker_advance(client, actor_id, space_id, seq.min(last_seq)).await?)
}

/// Move the actor `actor_id`'s read marker in every live chat space of the
/// cord `cord_id` up to its newest message, in one statement.
///
/// The accept that brings them into the cord calls it once their grant lands
/// (`crate::cord_kinds::CordKinds::member_joined_rows`), so a newcomer
/// starts with nothing unread, and a former member coming back is moved
/// forward past what was written while they were away. A space with no
/// messages yet gets no row, which reads the same.
///
/// No gate: the caller has just made the actor a member, in its own
/// transaction. The locks are the module doc's (§Locks, a join).
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_read_all<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    actor_id: Uuid,
) -> Result<(), CellError> {
    let sql = format!(
        "INSERT INTO cord_read_marker (actor_id, space_id, seq)
         SELECT $3, s.space_id, s.last_seq
         FROM cord_chat_space s JOIN cell c ON c.id = s.space_id
         WHERE {LIVE_SPACES_OF_CORD} AND s.last_seq > 0
         ON CONFLICT (actor_id, space_id)
         DO UPDATE SET seq = GREATEST(cord_read_marker.seq, EXCLUDED.seq)"
    );
    client
        .execute(&sql, &[&cord_id, &CORD_SPACE_CELL_KIND, &actor_id])
        .await?;
    Ok(())
}

/// Move the read markers of `actor_ids` in the chat space `space_id` up to
/// its newest message.
///
/// Someone who comes to see the space (added to its list, the space opened,
/// or promoted from member past its list) starts with nothing unread in it,
/// as a joiner does ([`query_cord_chat_read_all`]).
///
/// No gate: the caller has just let the actors see the space, in its own
/// transaction, holding the cord's row and the space's row, and, for a
/// change to who sees the space, its audience (its counter), so the newest
/// message read is the newest there is. A promotion doesn't hold the
/// counter: a message committing meanwhile lands past the marker, unread,
/// which it is to them. A space with no messages yet gets no rows, which
/// reads the same.
///
/// A purge doesn't take the cord's lock, so one of the actors may be mid-purge
/// (its account held `FOR UPDATE`, its actor row deleted, uncommitted). So it
/// locks the actors' accounts `FOR KEY SHARE` in id order first (a lock the
/// caller may already hold, a stronger one included: a no-op then), waiting
/// out such a purge, then re-reads which actors still exist and upserts
/// their markers in one statement. The upsert key-shares those actors, whose
/// accounts it holds, and the space's cell, which the caller holds; the
/// marker rows it may update are theirs. `FOR KEY SHARE` meets only a
/// purge's `FOR UPDATE`, and a purge never waits on a cord's row, a space's,
/// or a counter, so waiting on it holding them closes no cycle.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub async fn query_cord_chat_read_through<C: GenericClient + ?Sized>(
    client: &C,
    space_id: Uuid,
    actor_ids: &[Uuid],
) -> Result<(), CellError> {
    if actor_ids.is_empty() {
        return Ok(());
    }
    let Some(counter) = client
        .query_opt(
            "SELECT last_seq FROM cord_chat_space WHERE space_id = $1",
            &[&space_id],
        )
        .await?
    else {
        return Ok(());
    };
    let last_seq: i64 = counter.get(0);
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
    client
        .execute(
            "INSERT INTO cord_read_marker (actor_id, space_id, seq)
             SELECT ac.id, $2, $3 FROM actor ac WHERE ac.id = ANY($1)
             ON CONFLICT (actor_id, space_id)
             DO UPDATE SET seq = GREATEST(cord_read_marker.seq, EXCLUDED.seq)",
            &[&actor_ids, &space_id, &last_seq],
        )
        .await?;
    Ok(())
}

/// What the actor `actor_id` has left to read in each live chat space of
/// the cord `cord_id` they may see, in the spaces' order (oldest first).
///
/// Through the gate ([`query_cord_chat_spaces_for_member`]); no lock. A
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
    let spaces = query_cord_chat_spaces_for_member(client, cord_id, actor_id).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Bodies and what [`validate_cord_chat_message_body`] makes of each, for
    /// a message with no file and for one carrying a file: the body it keeps,
    /// or `None` when it refuses. The TS twin's test reads this table out of
    /// this file and holds `CordChatMessageBody` (the second column) and the
    /// create input's check (the first) to it, so keep each entry one
    /// `(input, Some(kept) or None, Some(kept) or None)` of plain string
    /// literals.
    const BODY_CASES: &[(&str, Option<&str>, Option<&str>)] = &[
        ("hello", Some("hello"), Some("hello")),
        ("  hello there\n", Some("hello there"), Some("hello there")),
        (
            "\u{FEFF}line one\n\nline two\u{85}",
            Some("line one\n\nline two"),
            Some("line one\n\nline two"),
        ),
        ("\u{3000}\u{2028}hi\u{205F}\t", Some("hi"), Some("hi")),
        ("\u{200B}hi", Some("\u{200B}hi"), Some("\u{200B}hi")),
        ("hi\u{200B}", Some("hi\u{200B}"), Some("hi\u{200B}")),
        (
            "👩\u{200D}👩\u{200D}👧",
            Some("👩\u{200D}👩\u{200D}👧"),
            Some("👩\u{200D}👩\u{200D}👧"),
        ),
        ("\u{0600}", Some("\u{0600}"), Some("\u{0600}")),
        (
            "a \"quoted\" \\ word",
            Some("a \"quoted\" \\ word"),
            Some("a \"quoted\" \\ word"),
        ),
        ("", None, Some("")),
        ("   ", None, Some("")),
        ("\n\t\r", None, Some("")),
        ("\u{200B}\u{3000}\u{AD}", None, Some("")),
        ("\u{FE0F}\u{200D}", None, Some("")),
        ("\u{E0001}\u{2060}\u{180E}", None, Some("")),
        ("\u{FEFF}", None, Some("")),
        ("\u{85}\u{115F}", None, Some("")),
    ];

    #[test]
    fn every_body_case_holds() {
        for (body, kept, kept_attached) in BODY_CASES {
            assert_eq!(
                validate_cord_chat_message_body(body, false).ok().as_deref(),
                *kept,
                "{body:?}"
            );
            assert_eq!(
                validate_cord_chat_message_body(body, true).ok().as_deref(),
                *kept_attached,
                "{body:?} with a file"
            );
        }
    }

    #[test]
    fn a_blank_body_is_refused_as_blank_without_a_file() {
        for (body, ..) in BODY_CASES.iter().filter(|(_, kept, _)| kept.is_none()) {
            assert_eq!(
                validate_cord_chat_message_body(body, false),
                Err(CordChatBodyError::Blank),
                "{body:?}"
            );
        }
    }

    #[test]
    fn a_nonce_is_a_short_url_safe_token() {
        for nonce in [
            "a",
            "01234567-89ab-4cde-8f01-23456789abcd",
            "AZaz09-_",
            &"x".repeat(CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX),
        ] {
            assert!(is_cord_chat_message_nonce(nonce), "{nonce:?}");
        }
        for nonce in [
            "",
            " ",
            "a b",
            "a.b",
            "é",
            "a\u{0}",
            &"x".repeat(CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX + 1),
        ] {
            assert!(!is_cord_chat_message_nonce(nonce), "{nonce:?}");
        }
    }

    #[test]
    fn a_body_is_bounded_after_trimming() {
        let longest = "🌊".repeat(CORD_CHAT_MESSAGE_MAX);
        for attached in [false, true] {
            assert_eq!(
                validate_cord_chat_message_body(&format!(" {longest} "), attached).unwrap(),
                longest
            );
            assert_eq!(
                validate_cord_chat_message_body(&"x".repeat(CORD_CHAT_MESSAGE_MAX + 1), attached),
                Err(CordChatBodyError::TooLong)
            );
        }
    }
}
