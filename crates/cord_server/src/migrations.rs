//! Cord's own migration namespace (`cord`), the shape of a space kind's, and
//! the kinds' own namespaces (`cord_chat`, `cord_forum`).
//!
//! The `cord` namespace is chained after the spine's auth, cell, and fact
//! namespaces in [`crate::router::cord_base_migration_namespaces`]: the cord
//! tables reference `account`, `actor`, `invite`, and `cell`, and chat's
//! attachments `fact`. A space kind
//! with tables of its own brings a namespace of its own ([`CordKindSchema`]),
//! which runs only while the binary mounts the kind.
//!
//! Forward-only: append new entries and don't edit one that has shipped.
//! While no instance holds people's data, an entry may instead be rewritten in
//! place, and each database that ran it is wiped. So each namespace here is
//! declared [`MigrationNamespace::editable`]: a database that ran an earlier
//! text of an entry logs a warning at boot instead of refusing.
//!
//! Every statement is idempotent (`IF NOT EXISTS`, `IF EXISTS`, or an
//! `UPDATE` that a rerun finds done), so a partly migrated database
//! converges. `CORD_FORUM_CHANGE_SCHEMA` is the one exception, since it moves
//! a column away: the spine runs a chain's pending migrations in one
//! transaction, so it lands whole or not at all.
//!
//! ## Kind namespaces
//!
//! The base chain (auth, cell, facts, `cord`) always runs; a kind's namespace
//! runs after it, and only while the kind is mounted
//! ([`crate::cord_space_queries::CordKindMounts::schemas`]). So:
//!
//! - a kind's namespace may reference the base chain's tables, never another
//!   kind's, since either may run without the other;
//! - the `cord` chain never references a kind's tables;
//! - a kind's namespace creates only its own tables and never alters the
//!   base chain's, so the kind's expected-schema fragment is exactly its
//!   tables (`tests/schema_ready.rs` holds it); its foreign keys into the
//!   base chain's tables cascade or set null on delete, as `cord`'s do, so
//!   an unmounted kind's leftovers never block what the base code deletes;
//! - a table several kinds share (read state) goes in the base `cord`
//!   namespace, while one that references a kind's own tables (chat's
//!   reactions, on its messages) stays in the kind's;
//! - unmounting a kind leaves its tables and its `schema_version` rows in
//!   place (`/ready` ignores tables it doesn't expect), and mounting it again
//!   resumes its chain where it stopped.
//!
//! ## Rollback
//!
//! Every migration fences a rollback past it: a binary that declares fewer
//! of a namespace's migrations than the database has applied refuses to boot
//! (the spine's `binary-older-than-db`). These must never be forced past:
//!
//! - [`CORD_STEWARD_RENAME`] and `CORD_SPACE_MEMBER_SCHEMA`, each for the
//!   reason its doc gives;
//! - `CORD_HOLD_SCHEMA`, which holds posts back for approval: a binary from
//!   before it knows no approval, so it would publish every post at once,
//!   and leave what waits unread.
//!
//! `CORD_FORUM_CHANGE_SCHEMA` takes a column an older binary reads, so one
//! forced past it fails every read and write of a forum's threads, and harms
//! nothing. The spine checks only the namespaces a binary declares, so a
//! binary from before a kind existed boots over a database where the kind's
//! namespace ran, leaves its tables alone, and reads a space of the kind as
//! no space, which still counts toward the cord's cap.
//!
//! ## The restricting foreign key
//!
//! Two foreign keys neither cascade nor set null:
//! `cord_chat_attachment.hash` and `cord_hold_attachment.hash` reference the
//! spine's `fact(hash)` `ON DELETE RESTRICT` (`CORD_CHAT_ATTACHMENT_SCHEMA`,
//! `CORD_HOLD_SCHEMA`). The fact chain's orphan
//! sweep deletes `fact` rows nothing references, and it learns of a typed
//! reference only when its caller passes the column
//! (`fuz_fact::FactReferenceColumn`). A sweep that isn't told about these
//! columns, an unmounted chat's leftovers included, must fail loudly on the
//! constraint rather than delete a file a message still shows or a held post
//! still carries. Cord's own ([`crate::cord_chat_attachment_sweep`]) passes
//! the held files' always, as the base chain's, and chat's whenever its table
//! exists, mounted or not. The RESTRICT fires only for a sweep not told:
//! nothing else in cord deletes a `fact` row.

use fuz_db::{ColumnProjections, Migration, MigrationNamespace};

use crate::cord_ban_queries::CORD_BAN_COLUMNS;
use crate::cord_chat_attachment_queries::CORD_CHAT_ATTACHMENT_COLUMNS;
use crate::cord_chat_queries::{
    CORD_CHAT_MENTION_COLUMNS, CORD_CHAT_MESSAGE_COLUMNS, CORD_CHAT_REACTION_COLUMNS,
    CORD_CHAT_REVISION_COLUMNS, CORD_CHAT_SPACE_COLUMNS,
};
use crate::cord_forum_queries::{
    CORD_FORUM_MENTION_COLUMNS, CORD_FORUM_POST_COLUMNS, CORD_FORUM_REVISION_COLUMNS,
    CORD_FORUM_SPACE_COLUMNS, CORD_FORUM_THREAD_COLUMNS,
};
use crate::cord_forum_read_queries::{
    CORD_FORUM_POST_READ_COLUMNS, CORD_FORUM_THREAD_READ_COLUMNS,
};
use crate::cord_hold_queries::{CORD_HOLD_ATTACHMENT_COLUMNS, CORD_HOLD_COLUMNS};
use crate::cord_presence_queries::{CORD_PRESENCE_COLUMNS, CORD_PRESENCE_CORD_COLUMNS};
use crate::cord_read_marker_queries::CORD_READ_MARKER_COLUMNS;
use crate::cord_space_queries::CORD_SPACE_MEMBER_COLUMNS;
use crate::invite::queries::CORD_INVITE_COLUMNS;
use crate::invite::redemption_queries::CORD_INVITE_REDEMPTION_COLUMNS;

/// The namespace key in `schema_version`.
pub const CORD_MIGRATIONS_NAMESPACE: &str = "cord";

/// `cord_invite`: a cord's invite links, one row per link.
///
/// - `token_hash` is the blake3 hex digest of the link's token; the raw token
///   is shown once, at creation, and never stored.
/// - `role` is what the link confers. Only `cord_member` for now, held by a
///   CHECK, so a later link kind widens the constraint rather than adding a
///   column and backfilling it.
/// - `admits_newcomers` marks a link that may bring someone who has no
///   account yet onto the instance, through a redemption
///   ([`CORD_INVITE_REDEMPTION_SCHEMA`]). Only an instance admin sets it.
/// - `created_by` keeps the minter for the record, and goes null if their
///   actor is purged, as the spine's own `created_by` columns do; the link
///   belongs to the cord, not to its minter.
/// - `max_uses` is null for unlimited; the table refuses a `use_count` past
///   it, so an overshoot can't commit even if a caller forgot the row lock.
const CORD_INVITE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_invite (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cord_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'cord_member',
    admits_newcomers BOOLEAN NOT NULL DEFAULT false,
    created_by UUID REFERENCES actor(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ,
    max_uses INTEGER,
    use_count INTEGER NOT NULL DEFAULT 0,
    revoked_at TIMESTAMPTZ,
    CONSTRAINT cord_invite_token_hash_unique UNIQUE (token_hash),
    CONSTRAINT cord_invite_role_member CHECK (role = 'cord_member'),
    CONSTRAINT cord_invite_max_uses_positive CHECK (max_uses IS NULL OR max_uses > 0),
    CONSTRAINT cord_invite_use_count_bounded CHECK (
        use_count >= 0 AND (max_uses IS NULL OR use_count <= max_uses)
    )
);
CREATE INDEX IF NOT EXISTS cord_invite_cord_idx ON cord_invite (cord_id, created_at DESC);
";

/// `cord_invite_redemption`: a newcomer link redeemed for a username, one
/// row per redemption.
///
/// - `cord_invite_id` is the link; a redemption goes with its link.
/// - `signup_invite_id` is the spine's username invite the redemption
///   created, which the newcomer's signup claims. It goes null once that
///   invite is deleted unclaimed (by an instance admin, a release, the
///   reservation's hold running out, or a soft-delete or purge of the
///   minter voiding it):
///   the redemption stays as a record, and nobody can accept through it.
///   Only a hold running out refunds its use.
/// - `username` is the reserved username, lowercased as the spine stores it.
/// - `accepted_by` and `accepted_at` are filled together when the newcomer
///   accepts the link, and never change after. `accepted_by` is a record
///   with no foreign key: it keeps naming the actor once they're purged, as
///   the audit log does, so a purge never writes the row.
const CORD_INVITE_REDEMPTION_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_invite_redemption (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cord_invite_id UUID NOT NULL REFERENCES cord_invite(id) ON DELETE CASCADE,
    signup_invite_id UUID REFERENCES invite(id) ON DELETE SET NULL,
    username TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    accepted_by UUID,
    accepted_at TIMESTAMPTZ,
    CONSTRAINT cord_invite_redemption_signup_invite_unique UNIQUE (signup_invite_id),
    CONSTRAINT cord_invite_redemption_accepted_paired CHECK (
        (accepted_by IS NULL) = (accepted_at IS NULL)
    )
);
CREATE INDEX IF NOT EXISTS cord_invite_redemption_invite_idx
    ON cord_invite_redemption (cord_invite_id, created_at);
";

/// `cord_ban`: who may not join a cord, one row per banned account.
///
/// - Keyed by account, not actor: an account's other actors are the same
///   person. The row goes with the cord's cell and with a purged account.
/// - `actor_id` is the actor the ban named, for the record, with no foreign
///   key, as a redemption's `accepted_by` keeps naming a purged actor.
/// - `created_by` is the manager who banned, null once their actor is
///   purged.
/// - `banned_as` is that manager's cord role when they banned (`cord_owner`
///   or, since [`CORD_STEWARD_RENAME`], `cord_steward`); lifting the ban
///   takes at least that role, so a steward can't lift an owner's ban.
/// - `account_id` is indexed for the account-side reads (accept's check by
///   actor, a purge's cascade), and `created_by` for the cascade that nulls
///   it when the banning manager's actor is purged.
const CORD_BAN_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_ban (
    cord_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL,
    created_by UUID REFERENCES actor(id) ON DELETE SET NULL,
    banned_as TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (cord_id, account_id),
    CONSTRAINT cord_ban_banned_as_manager CHECK (banned_as IN ('cord_owner', 'cord_admin'))
);
CREATE INDEX IF NOT EXISTS cord_ban_account_idx ON cord_ban (account_id);
CREATE INDEX IF NOT EXISTS cord_ban_created_by_idx ON cord_ban (created_by);
";

/// The rename of the cord's second tier from `cord_admin` to `cord_steward`.
///
/// It keeps the word free for the instance's own `admin`. The stored role
/// strings move with it: the cord-scoped role grants, the role-shaped cell
/// grants stamped on cords and spaces, and the bans' `banned_as`, whose
/// CHECK is replaced to name the new value. Audit rows keep the old string
/// as history.
///
/// A one-way fence: a binary older than this migration can't read its rows
/// (it knows no `cord_steward` role), so a rollback past it isn't safe.
pub const CORD_STEWARD_RENAME: &str = r"
UPDATE role_grant SET role = 'cord_steward'
    WHERE role = 'cord_admin' AND scope_kind = 'cord';
UPDATE cell_grant SET role = 'cord_steward' WHERE role = 'cord_admin';
ALTER TABLE cord_ban DROP CONSTRAINT IF EXISTS cord_ban_banned_as_manager;
UPDATE cord_ban SET banned_as = 'cord_steward' WHERE banned_as = 'cord_admin';
ALTER TABLE cord_ban ADD CONSTRAINT cord_ban_banned_as_manager
    CHECK (banned_as IN ('cord_owner', 'cord_steward'));
";

/// `cord_read_marker`: how far each actor has read in each space, one row
/// per actor and space ([`crate::cord_read_marker_queries`]).
///
/// - `seq` is the place in the space the actor has read through: a chat
///   space's messages up to it count as read, and a forum space's posts,
///   beside what they've read past it ([`CORD_FORUM_READ_SCHEMA`]). It only
///   moves forward. No row reads as `0`, nothing read.
/// - In the base namespace, as a table the persisted kinds share: a kind's
///   namespace references none of another's tables (§Kind namespaces).
/// - The row goes with the actor (a purge) and with the space's cell; a
///   space delete, a soft delete, keeps it beside the space's messages, and
///   so does a member leaving or being removed, since every read of it is
///   gated on membership.
/// - `space_id` is indexed for the cascade that deletes a space's rows; the
///   primary key serves an actor's reads.
/// - Private to its actor: no verb shows another member's.
const CORD_READ_MARKER_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_read_marker (
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    PRIMARY KEY (actor_id, space_id),
    CONSTRAINT cord_read_marker_seq_nonnegative CHECK (seq >= 0)
);
CREATE INDEX IF NOT EXISTS cord_read_marker_space_idx ON cord_read_marker (space_id);
";

/// `cord_space_member`: who a restricted space is open to, beside the
/// cord's owners and stewards, one row per space and actor
/// ([`crate::cord_space_queries`] §Who sees a space).
///
/// - Keyed by actor, as grants, markers, and mentions are; the row goes with
///   the actor (a purge) and with the space's cell. Remove, leave, and ban
///   drop the actor's rows in their transaction; a space delete, a soft
///   delete, keeps them.
/// - No `added_by`: a purge of the manager who listed someone would write
///   the row, a new edge for the purge to meet. The audit events are the
///   record, as for the space itself.
/// - `actor_id` is indexed for the purge's cascade and the removals' drop;
///   the primary key serves a space's reads.
///
/// A one-way fence, as [`CORD_STEWARD_RENAME`] is: a binary older than this
/// migration would show a restricted space to everyone in its cord (it
/// reads no `restricted` flag), so a rollback past it isn't safe. The
/// runner refuses that rollback on its own: an older `cordd` meets a
/// database with more `cord` migrations than it declares and refuses to boot
/// (`binary-older-than-db`).
const CORD_SPACE_MEMBER_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_space_member (
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (space_id, actor_id)
);
CREATE INDEX IF NOT EXISTS cord_space_member_actor_idx ON cord_space_member (actor_id);
";

/// `cord_presence` and `cord_presence_cord`: whether an actor shows on the
/// online roster of the cords they're in ([`crate::cord_presence_queries`]).
///
/// - `cord_presence` holds an actor's global flag, `cord_presence_cord` its
///   override in one cord. No row is the default: hidden for the flag, and
///   "follow the flag" for an override, so nobody appears until they turn it
///   on.
/// - Keyed by actor, as markers and lists are; each row goes with the actor
///   (a purge) and an override with the cord's cell. Remove, leave, and ban
///   keep an override, read by nothing until its actor is a member again.
/// - Private to its actor and never audited; `updated_at` is when the value
///   last changed.
/// - `cord_id` is indexed for the cascade that deletes a cord's rows; the
///   primary keys serve an actor's reads.
///
/// A binary from before this migration has no roster, so one forced past it
/// shows no one.
const CORD_PRESENCE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_presence (
    actor_id UUID PRIMARY KEY REFERENCES actor(id) ON DELETE CASCADE,
    visible BOOLEAN NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS cord_presence_cord (
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    cord_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    visible BOOLEAN NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (actor_id, cord_id)
);
CREATE INDEX IF NOT EXISTS cord_presence_cord_cord_idx ON cord_presence_cord (cord_id);
";

/// `cord_hold` and `cord_hold_attachment`: what waits for approval, one row
/// per post or edit held, and the files a held post carries
/// ([`crate::cord_hold_queries`]).
///
/// - In the base namespace, kind-neutral, as `cord_read_marker` is: the
///   member, space, and purge paths drop holds without naming a kind, and a
///   kind's namespace references none of this (§Kind namespaces).
/// - `cord_id` and `space_id` are the space's cord and the space; the rows go
///   with either cell. A space delete, a soft delete, drops the space's
///   holds in its transaction, as leaving, removal, and a ban drop the
///   member's in that cord.
/// - `author_id` is who wrote it; the rows go with the actor (a purge).
/// - `act` is `create` (a new post) or `edit` (new words for the written
///   post `edits_id`, which names a row of the kind's own table with no
///   foreign key, since the base never references a kind's tables).
///   `edits_revision` is an edit's: the written post's `revision` as the
///   edit is held, or held again over a waiting or refused one, `NULL` for a
///   create. The post's revision moves only as it's edited or deleted, which
///   drops its held edit unless approving it, and an edit back to its own
///   words withdraws the held one rather than waiting, so approving a held
///   edit always writes, and a client tells its written copy by a higher
///   revision.
///   `parent_id` is the kind's: the post a reply answers, unchecked here.
///   `thread_id` is a forum's: the thread a held reply or edit is in (the
///   reply's parent's, the edited post's), set as it's held, `NULL` for a
///   held thread and in chat. Stored rather than joined as a hold is read,
///   since the hold reads are kind-neutral and a join would name the
///   forum's tables, which may not exist (§Kind namespaces); a post never
///   moves between threads, so it never goes stale, and it stays the
///   thread's once that thread has no post left. `title` is a forum opening
///   post's.
/// - `nonce` is a create's, the author's client's key, unique per author and
///   space as a written row's is; an edit has none. A closed create keeps
///   its nonce, so a stale retry answers "not approved" rather than holding
///   it again.
/// - `revision` counts every change to the hold, `0` as held: its author's
///   words, a refusal, sending it again, a withdrawal, the expiry
///   ([`crate::cord_hold_queries`] §The revision); a decision names the
///   revision it saw. At most one edit, waiting or refused, per written post.
/// - `closed_as` is `NULL` while the hold waits, else how it closed:
///   `refused` keeps its words and files, for its author to copy, change and
///   send again, or dismiss, and for its deciders to approve after all;
///   `withdrawn` (its author's, a dismissal included) and `expired` (a
///   refusal past `CORD_HOLD_REFUSED_KEEP_SECONDS`, erased by the attachment
///   sweep) erase them, only a create's row staying, for its nonce. An edit
///   that closes any way but refused is deleted.
/// - `cord_hold_attachment` is a held post's files, the shape of
///   `cord_chat_attachment`, each `hash` referencing `fact(hash)` `ON DELETE
///   RESTRICT` (§The restricting foreign key), so a held file keeps its bytes
///   while its hold keeps its words.
///
/// A one-way fence: a binary older than it publishes what it holds back, so
/// it may never be forced past (§Rollback).
const CORD_HOLD_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_hold (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    cord_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    author_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    act TEXT NOT NULL,
    parent_id UUID,
    thread_id UUID,
    edits_id UUID,
    edits_revision INTEGER,
    title TEXT,
    body TEXT NOT NULL,
    nonce TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    closed_as TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT cord_hold_act_known CHECK (act IN ('create', 'edit')),
    CONSTRAINT cord_hold_edits_on_edit CHECK ((act = 'edit') = (edits_id IS NOT NULL)),
    CONSTRAINT cord_hold_edits_revision_on_edit
        CHECK ((act = 'edit') = (edits_revision IS NOT NULL)),
    CONSTRAINT cord_hold_nonce_on_create CHECK ((act = 'create') = (nonce IS NOT NULL)),
    CONSTRAINT cord_hold_closed_known CHECK (
        closed_as IS NULL OR closed_as = 'refused'
        OR (closed_as IN ('withdrawn', 'expired') AND act = 'create')
    ),
    CONSTRAINT cord_hold_closed_body_empty
        CHECK (closed_as IS NULL OR closed_as = 'refused' OR body = ''),
    CONSTRAINT cord_hold_revision_nonnegative CHECK (revision >= 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS cord_hold_space_author_nonce_unique
    ON cord_hold (space_id, author_id, nonce);
CREATE UNIQUE INDEX IF NOT EXISTS cord_hold_edits_unique ON cord_hold (edits_id);
CREATE INDEX IF NOT EXISTS cord_hold_cord_idx ON cord_hold (cord_id, author_id);
CREATE INDEX IF NOT EXISTS cord_hold_author_idx ON cord_hold (author_id);
CREATE TABLE IF NOT EXISTS cord_hold_attachment (
    hold_id UUID NOT NULL REFERENCES cord_hold(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    hash TEXT NOT NULL REFERENCES fact(hash) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size BIGINT NOT NULL,
    PRIMARY KEY (hold_id, ordinal),
    CONSTRAINT cord_hold_attachment_ordinal_bounded CHECK (ordinal >= 0 AND ordinal < 10),
    CONSTRAINT cord_hold_attachment_size_nonnegative CHECK (size >= 0)
);
CREATE INDEX IF NOT EXISTS cord_hold_attachment_hash_idx ON cord_hold_attachment (hash);
";

const MIGRATIONS: &[Migration] = &[
    Migration {
        name: "cord_invite_schema",
        sql: CORD_INVITE_SCHEMA,
    },
    Migration {
        name: "cord_invite_redemption_schema",
        sql: CORD_INVITE_REDEMPTION_SCHEMA,
    },
    Migration {
        name: "cord_ban_schema",
        sql: CORD_BAN_SCHEMA,
    },
    Migration {
        name: "cord_steward_role_rename",
        sql: CORD_STEWARD_RENAME,
    },
    Migration {
        name: "cord_read_marker_schema",
        sql: CORD_READ_MARKER_SCHEMA,
    },
    Migration {
        name: "cord_space_member_schema",
        sql: CORD_SPACE_MEMBER_SCHEMA,
    },
    Migration {
        name: "cord_presence_schema",
        sql: CORD_PRESENCE_SCHEMA,
    },
    Migration {
        name: "cord_hold_schema",
        sql: CORD_HOLD_SCHEMA,
    },
];

/// Cord's migration namespace, run after `fuz_auth::AUTH_MIGRATIONS`,
/// `fuz_cell::CELL_MIGRATIONS`, and `fuz_fact::FACT_MIGRATIONS`.
pub const CORD_MIGRATIONS: MigrationNamespace =
    MigrationNamespace::new(CORD_MIGRATIONS_NAMESPACE, MIGRATIONS).editable();

/// A space kind's own tables, which migrate and which `/ready` expects only
/// while the kind is mounted.
///
/// Its migration namespace runs after the base chain, and its
/// expected-schema fragment is the columns the namespace adds to the base
/// chain's map (§Kind namespaces).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CordKindSchema {
    /// The kind's namespace, named for the kind (`cord_<kind>`).
    pub namespace: MigrationNamespace,
    /// The committed fragment beside the base fixture,
    /// `expected_schema.<namespace>.json`, embedded with `include_str!`.
    pub expected_schema_json: &'static str,
}

/// The `cord` chain's columns registry, composed with the spine's by the
/// column-projection guard (`tests/columns.rs`).
///
/// The invite links come before their redemptions: the test server's reset
/// truncates the tables in this order, the order the invite sweep's passes
/// read them in.
pub const CORD_COLUMN_PROJECTIONS: ColumnProjections = ColumnProjections {
    projections: &[
        ("cord_invite", &CORD_INVITE_COLUMNS),
        ("cord_invite_redemption", &CORD_INVITE_REDEMPTION_COLUMNS),
        ("cord_ban", &CORD_BAN_COLUMNS),
        ("cord_read_marker", &CORD_READ_MARKER_COLUMNS),
        ("cord_space_member", &CORD_SPACE_MEMBER_COLUMNS),
        ("cord_presence", &CORD_PRESENCE_COLUMNS),
        ("cord_presence_cord", &CORD_PRESENCE_CORD_COLUMNS),
        ("cord_hold", &CORD_HOLD_COLUMNS),
        ("cord_hold_attachment", &CORD_HOLD_ATTACHMENT_COLUMNS),
    ],
    exempt: &[],
};

// -- Chat ---------------------------------------------------------------------

/// The chat kind's namespace key in `schema_version`.
pub const CORD_CHAT_MIGRATIONS_NAMESPACE: &str = "cord_chat";

/// `cord_chat_space`: a chat space's message counter, one row per live chat
/// space, inserted with the space and deleted with it
/// ([`crate::cord_kinds::CordKinds`]'s create and delete hooks); the space's
/// messages outlive it.
///
/// - `space_id` is the space's cell; the row goes with it.
/// - `last_seq` is the `seq` of the space's newest message, `0` before the
///   first. A message create takes the next one with an `UPDATE … RETURNING`,
///   so the row's lock orders the space's messages: `seq` follows commit
///   order, strictly increasing with no gap a committed message leaves
///   (a create that rolls back gives its number back with its update).
const CORD_CHAT_SPACE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_chat_space (
    space_id UUID PRIMARY KEY REFERENCES cell(id) ON DELETE CASCADE,
    last_seq BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT cord_chat_space_last_seq_nonnegative CHECK (last_seq >= 0)
);
";

/// `cord_chat_message`: a chat space's messages, one row per message.
///
/// - `space_id` is the space's cell, and `seq` the message's place in it
///   ([`CORD_CHAT_SPACE_SCHEMA`]'s counter), unique per space; reads page by
///   it, never by `created_at`, which is the transaction's start and so can
///   sort a later-committing message earlier.
/// - `author_id` is the actor who wrote it, null once their actor is purged:
///   a purge keeps the message.
/// - `body` is the text as written, trimmed (`crate::cord_text`).
/// - `edited_at` is the latest edit's time; `deleted_at` and `deleted_by`
///   say when and by whom a message was deleted. A deleted message keeps its
///   row with its body emptied, and `deleted_by` goes null once that actor
///   is purged ([`CORD_CHAT_MESSAGE_REVISION`] adds the rest of the edit
///   and delete state).
/// - `author_id` and `deleted_by` are indexed for the purge's cascade that
///   nulls them.
const CORD_CHAT_MESSAGE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_chat_message (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    author_id UUID REFERENCES actor(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    edited_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    deleted_by UUID REFERENCES actor(id) ON DELETE SET NULL,
    CONSTRAINT cord_chat_message_space_seq_unique UNIQUE (space_id, seq),
    CONSTRAINT cord_chat_message_seq_positive CHECK (seq > 0),
    CONSTRAINT cord_chat_message_deleted_body_empty CHECK (deleted_at IS NULL OR body = '')
);
CREATE INDEX IF NOT EXISTS cord_chat_message_author_idx ON cord_chat_message (author_id);
CREATE INDEX IF NOT EXISTS cord_chat_message_deleted_by_idx ON cord_chat_message (deleted_by);
";

/// `cord_chat_message.nonce`: the author's client's key for each message,
/// unique per author and space, so a retried send finds its message rather
/// than writing another ([`crate::cord_chat_queries`]).
///
/// - Required: a message written before it gets a random one (a UUID's
///   text), so the wire always carries one; the default goes once the
///   backfill is done, so a create must name its own.
/// - The unique index is `(space_id, author_id, nonce)`: a purge nulls
///   `author_id`, and null authors never collide, while the live author's
///   repeats do. It also serves the create's lookup.
const CORD_CHAT_MESSAGE_NONCE: &str = r"
ALTER TABLE cord_chat_message
    ADD COLUMN IF NOT EXISTS nonce TEXT NOT NULL DEFAULT gen_random_uuid()::text;
ALTER TABLE cord_chat_message ALTER COLUMN nonce DROP DEFAULT;
CREATE UNIQUE INDEX IF NOT EXISTS cord_chat_message_space_author_nonce_unique
    ON cord_chat_message (space_id, author_id, nonce);
";

/// Editing and deleting messages: each message's `revision`, whether a
/// deleted one was taken down by its author, and `cord_chat_revision`, the
/// bodies an edit replaced ([`crate::cord_chat_queries`]).
///
/// - `cord_chat_message.revision` counts the message's changes, `0` as
///   written, bumped by every edit and by the delete, so a reader holding
///   two copies of a message keeps the higher.
/// - `cord_chat_message.deleted_by_author` is set with `deleted_at`, `true`
///   when the author deleted their own message and `false` when an owner or
///   steward did; it stays when a purge nulls `author_id` or `deleted_by`,
///   so a tombstone keeps saying which it was. A message deleted before it
///   (none, while no verb deleted) is backfilled from the two ids.
/// - `cord_chat_revision` keeps each body an edit replaced, as revision `N`
///   when the edit makes the message `N + 1`; `created_at` is the edit's
///   time, when that body stopped showing. A delete drops the message's
///   rows, so a deleted message's text is gone, and the rows go with the
///   message (its space's cell).
const CORD_CHAT_MESSAGE_REVISION: &str = r"
ALTER TABLE cord_chat_message ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cord_chat_message ADD COLUMN IF NOT EXISTS deleted_by_author BOOLEAN;
UPDATE cord_chat_message SET deleted_by_author = (deleted_by IS NOT DISTINCT FROM author_id)
    WHERE deleted_at IS NOT NULL AND deleted_by_author IS NULL;
ALTER TABLE cord_chat_message DROP CONSTRAINT IF EXISTS cord_chat_message_revision_nonnegative;
ALTER TABLE cord_chat_message ADD CONSTRAINT cord_chat_message_revision_nonnegative
    CHECK (revision >= 0);
ALTER TABLE cord_chat_message DROP CONSTRAINT IF EXISTS cord_chat_message_deleted_by_author_paired;
ALTER TABLE cord_chat_message ADD CONSTRAINT cord_chat_message_deleted_by_author_paired
    CHECK ((deleted_at IS NULL) = (deleted_by_author IS NULL));
CREATE TABLE IF NOT EXISTS cord_chat_revision (
    message_id UUID NOT NULL REFERENCES cord_chat_message(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (message_id, revision),
    CONSTRAINT cord_chat_revision_nonnegative CHECK (revision >= 0)
);
";

/// `cord_chat_mention`: who each message mentions, one row per message and
/// mentioned actor ([`crate::cord_chat_queries`] §Mentions).
///
/// - Written with the message from its body's `@username`s, resolved against
///   the cord's live members who see the space then, and rewritten by an edit;
///   a delete drops the message's rows.
/// - `space_id` and `seq` repeat the message's, so a reader's count of what
///   mentions them past their marker is a scan of the
///   `(actor_id, space_id, seq)` index alone.
/// - The rows go with the message, with the space's cell, and with the
///   mentioned actor (a purge).
const CORD_CHAT_MENTION_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_chat_mention (
    message_id UUID NOT NULL REFERENCES cord_chat_message(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, actor_id),
    CONSTRAINT cord_chat_mention_seq_positive CHECK (seq > 0)
);
CREATE INDEX IF NOT EXISTS cord_chat_mention_actor_space_seq_idx
    ON cord_chat_mention (actor_id, space_id, seq);
";

/// Reactions: `cord_chat_reaction`, who reacted to each message with which
/// emoji, and each message's `reaction_revision`
/// ([`crate::cord_chat_queries`] §Reactions).
///
/// - `cord_chat_message.reaction_revision` counts the changes to a message's
///   reactions, `0` as written, bumped by each reaction added or removed and
///   by a delete that drops any, so a reader holding two snapshots of a
///   message's reactions keeps the higher. Apart from `revision`: an edit
///   leaves the reactions alone.
/// - `cord_chat_reaction` is one row per message, actor, and emoji. `emoji`
///   is bounded but not held to the palette here: the verbs check it, and a
///   read answers only the palette's, so changing the palette needs no
///   migration. `created_at` orders a message's reactors.
/// - The rows go with the message (its space's cell) and with the actor (a
///   purge); a delete drops the message's. `actor_id` is indexed for the
///   purge's cascade; the primary key serves a message's reads.
const CORD_CHAT_REACTION_SCHEMA: &str = r"
ALTER TABLE cord_chat_message
    ADD COLUMN IF NOT EXISTS reaction_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cord_chat_message
    DROP CONSTRAINT IF EXISTS cord_chat_message_reaction_revision_nonnegative;
ALTER TABLE cord_chat_message ADD CONSTRAINT cord_chat_message_reaction_revision_nonnegative
    CHECK (reaction_revision >= 0);
CREATE TABLE IF NOT EXISTS cord_chat_reaction (
    message_id UUID NOT NULL REFERENCES cord_chat_message(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (message_id, actor_id, emoji),
    CONSTRAINT cord_chat_reaction_emoji_bounded CHECK (length(emoji) BETWEEN 1 AND 16)
);
CREATE INDEX IF NOT EXISTS cord_chat_reaction_actor_idx ON cord_chat_reaction (actor_id);
";

/// `cord_chat_attachment`: the files a chat message carries, one row per
/// message and file ([`crate::cord_chat_attachment_queries`]).
///
/// - `message_id` is the message; the rows go with it (its space's cell). A
///   delete drops the message's rows in its transaction, and an edit never
///   changes them: a message's files are fixed when it's written.
/// - `ordinal` is the file's place in the message, from `0`, below the
///   most files a message carries.
/// - `hash` is the file's bytes in the spine's fact store, the stored
///   `blake3:<hex>` form, referencing `fact(hash)` `ON DELETE RESTRICT`
///   (§Kind namespaces), and indexed for the fact side's checks.
/// - `name` and `content_type` are what the author's client declared, as
///   validated; the `fact` row's own type is whoever stored those bytes
///   first, so the message's row carries what it's served as.
/// - `size` is the stored bytes' length, read from the `fact` row as the
///   message is written, never the client's word.
///
/// A one-way fence, as every migration is (an older `cordd` meets a newer
/// `cord_chat` chain and refuses to boot); one forced past it would show a
/// message carrying only files as an empty one, and serve none of them.
const CORD_CHAT_ATTACHMENT_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_chat_attachment (
    message_id UUID NOT NULL REFERENCES cord_chat_message(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    hash TEXT NOT NULL REFERENCES fact(hash) ON DELETE RESTRICT,
    name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size BIGINT NOT NULL,
    PRIMARY KEY (message_id, ordinal),
    CONSTRAINT cord_chat_attachment_ordinal_bounded CHECK (ordinal >= 0 AND ordinal < 10),
    CONSTRAINT cord_chat_attachment_size_nonnegative CHECK (size >= 0)
);
CREATE INDEX IF NOT EXISTS cord_chat_attachment_hash_idx ON cord_chat_attachment (hash);
";

const CHAT_MIGRATIONS: &[Migration] = &[
    Migration {
        name: "cord_chat_space_schema",
        sql: CORD_CHAT_SPACE_SCHEMA,
    },
    Migration {
        name: "cord_chat_message_schema",
        sql: CORD_CHAT_MESSAGE_SCHEMA,
    },
    Migration {
        name: "cord_chat_message_nonce",
        sql: CORD_CHAT_MESSAGE_NONCE,
    },
    Migration {
        name: "cord_chat_message_revision",
        sql: CORD_CHAT_MESSAGE_REVISION,
    },
    Migration {
        name: "cord_chat_mention_schema",
        sql: CORD_CHAT_MENTION_SCHEMA,
    },
    Migration {
        name: "cord_chat_reaction_schema",
        sql: CORD_CHAT_REACTION_SCHEMA,
    },
    Migration {
        name: "cord_chat_attachment_schema",
        sql: CORD_CHAT_ATTACHMENT_SCHEMA,
    },
];

/// The chat kind's tables ([`crate::cord_chat_queries`]), which migrate and
/// which `/ready` expects only while chat is mounted.
pub const CORD_CHAT_SCHEMA: CordKindSchema = CordKindSchema {
    namespace: MigrationNamespace::new(CORD_CHAT_MIGRATIONS_NAMESPACE, CHAT_MIGRATIONS).editable(),
    expected_schema_json: include_str!("../expected_schema.cord_chat.json"),
};

/// The `cord_chat` namespace's columns registry, composed with the others by
/// the column-projection guard (`tests/columns.rs`).
pub const CORD_CHAT_COLUMN_PROJECTIONS: ColumnProjections = ColumnProjections {
    projections: &[
        ("cord_chat_space", &CORD_CHAT_SPACE_COLUMNS),
        ("cord_chat_message", &CORD_CHAT_MESSAGE_COLUMNS),
        ("cord_chat_revision", &CORD_CHAT_REVISION_COLUMNS),
        ("cord_chat_mention", &CORD_CHAT_MENTION_COLUMNS),
        ("cord_chat_reaction", &CORD_CHAT_REACTION_COLUMNS),
        ("cord_chat_attachment", &CORD_CHAT_ATTACHMENT_COLUMNS),
    ],
    exempt: &[],
};

// -- Forum --------------------------------------------------------------------

/// The forum kind's namespace key in `schema_version`.
pub const CORD_FORUM_MIGRATIONS_NAMESPACE: &str = "cord_forum";

/// `cord_forum_space`: a forum space's counter, one row per live forum
/// space, inserted with the space and deleted with it
/// ([`crate::cord_kinds::CordKinds`]'s create and delete hooks), the shape of
/// [`CORD_CHAT_SPACE_SCHEMA`]'s.
///
/// - `space_id` is the space's cell; the row goes with it.
/// - `last_seq` is the newest number the space has given out, `0` before the
///   first: it numbers the space's threads and posts
///   ([`CORD_FORUM_THREAD_SCHEMA`], [`CORD_FORUM_POST_SCHEMA`]), so the
///   row's lock orders them as chat's orders its messages.
///   `CORD_FORUM_CHANGE_SCHEMA` adds the number its changes take.
const CORD_FORUM_SPACE_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_forum_space (
    space_id UUID PRIMARY KEY REFERENCES cell(id) ON DELETE CASCADE,
    last_seq BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT cord_forum_space_last_seq_nonnegative CHECK (last_seq >= 0)
);
";

/// `cord_forum_thread`: a forum space's threads, one row per thread
/// ([`crate::cord_forum_queries`]).
///
/// - `space_id` is the space's cell; the row goes with it. Never the counter,
///   which a space delete drops while the threads stay.
/// - `seq` is the thread's number from the space's counter, the number its
///   opening post shares ([`CORD_FORUM_POST_SCHEMA`]); unique per space.
/// - No author: the opening post holds it, so a purge of the author nulls it
///   there and never writes a thread's row.
/// - `title` is as written, under the cord name rules. It's the opening
///   post's now (`CORD_FORUM_CHANGE_SCHEMA`).
/// - `activity_seq` and `activity_at` are the thread's newest post's number
///   and time, its own at first; `reply_count` counts the posts below its
///   opening one, deleted or not. A reply moves all three.
/// - `pinned` and `locked` are the cord's owners' and stewards' to set.
/// - `(space_id, id)` is unique so a post names its thread within its space.
/// - The activity order is one keyset, pins first:
///   `(space_id, pinned DESC, activity_seq DESC)`; the new order reads the
///   `(space_id, seq)` unique index backwards.
const CORD_FORUM_THREAD_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_forum_thread (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    title TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    activity_seq BIGINT NOT NULL,
    activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    reply_count INTEGER NOT NULL DEFAULT 0,
    pinned BOOLEAN NOT NULL DEFAULT false,
    locked BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT cord_forum_thread_space_seq_unique UNIQUE (space_id, seq),
    CONSTRAINT cord_forum_thread_space_id_unique UNIQUE (space_id, id),
    CONSTRAINT cord_forum_thread_seq_positive CHECK (seq > 0),
    CONSTRAINT cord_forum_thread_activity_from_seq CHECK (activity_seq >= seq),
    CONSTRAINT cord_forum_thread_reply_count_nonnegative CHECK (reply_count >= 0)
);
CREATE INDEX IF NOT EXISTS cord_forum_thread_activity_idx
    ON cord_forum_thread (space_id, pinned DESC, activity_seq DESC);
";

/// `cord_forum_post`: a forum space's posts, a thread's opening post and
/// every reply below it, one row per post ([`crate::cord_forum_queries`]).
///
/// - `space_id` is the space's cell; the row goes with it. `(space_id,
///   thread_id)` names the thread within the same space, and `(thread_id,
///   parent_id)` the post it replies to within the same thread, so no post
///   reaches into another space or thread; both cascade, so a thread's posts
///   and a post's replies go with it.
/// - `parent_id` is null on the opening post alone, one per thread (a
///   partial unique index); `depth` is its distance from the opening post,
///   `0` there and its parent's plus one below, so a reader indents without
///   walking the tree.
/// - `seq` is the post's number from the space's counter, unique per space;
///   an opening post shares its thread's. Reads page by it, a parent always
///   before its replies.
/// - `author_id` is the actor who wrote it, null once their actor is purged:
///   a purge keeps the post, and the tree under it.
/// - `nonce` is the author's client's key for it, unique per author and
///   space across threads and replies (`(space_id, author_id, nonce)`; null
///   authors never collide), so a retried send finds what it wrote.
/// - The edit and delete state is chat's (`edited_at`, `deleted_at`,
///   `deleted_by`, `revision`, `deleted_by_author`, with its CHECKs).
/// - `author_id` and `deleted_by` are indexed for the purge's cascade that
///   nulls them; `(thread_id, seq)` serves a thread's pages.
/// - The tables hold `depth` at `0` exactly when `parent_id` is null; the
///   rest of the tree's shape is the create's rules
///   ([`crate::cord_forum_queries`]), not the tables': a reply's depth is
///   its parent's plus one, no post is its own parent, an opening post's
///   `seq` is its thread's, and every thread has an opening post.
const CORD_FORUM_POST_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_forum_post (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    space_id UUID NOT NULL REFERENCES cell(id) ON DELETE CASCADE,
    thread_id UUID NOT NULL,
    parent_id UUID,
    depth INTEGER NOT NULL,
    seq BIGINT NOT NULL,
    author_id UUID REFERENCES actor(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    nonce TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    edited_at TIMESTAMPTZ,
    deleted_at TIMESTAMPTZ,
    deleted_by UUID REFERENCES actor(id) ON DELETE SET NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    deleted_by_author BOOLEAN,
    CONSTRAINT cord_forum_post_thread_fk FOREIGN KEY (space_id, thread_id)
        REFERENCES cord_forum_thread (space_id, id) ON DELETE CASCADE,
    CONSTRAINT cord_forum_post_thread_id_unique UNIQUE (thread_id, id),
    CONSTRAINT cord_forum_post_parent_fk FOREIGN KEY (thread_id, parent_id)
        REFERENCES cord_forum_post (thread_id, id) ON DELETE CASCADE,
    CONSTRAINT cord_forum_post_space_seq_unique UNIQUE (space_id, seq),
    CONSTRAINT cord_forum_post_seq_positive CHECK (seq > 0),
    CONSTRAINT cord_forum_post_depth_nonnegative CHECK (depth >= 0),
    CONSTRAINT cord_forum_post_depth_from_parent CHECK ((parent_id IS NULL) = (depth = 0)),
    CONSTRAINT cord_forum_post_revision_nonnegative CHECK (revision >= 0),
    CONSTRAINT cord_forum_post_deleted_body_empty CHECK (deleted_at IS NULL OR body = ''),
    CONSTRAINT cord_forum_post_deleted_by_author_paired
        CHECK ((deleted_at IS NULL) = (deleted_by_author IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS cord_forum_post_opening_unique
    ON cord_forum_post (thread_id) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cord_forum_post_space_author_nonce_unique
    ON cord_forum_post (space_id, author_id, nonce);
CREATE INDEX IF NOT EXISTS cord_forum_post_thread_seq_idx ON cord_forum_post (thread_id, seq);
CREATE INDEX IF NOT EXISTS cord_forum_post_author_idx ON cord_forum_post (author_id);
CREATE INDEX IF NOT EXISTS cord_forum_post_deleted_by_idx ON cord_forum_post (deleted_by);
";

/// What each actor has read of a forum past their place in its space
/// ([`crate::cord_forum_read_queries`]): `cord_forum_thread_read`, a marker
/// per actor and thread, and `cord_forum_post_read`, a row per post seen past
/// that marker.
///
/// - A marker's `seq` is the number in the space its actor has read the
///   thread through; it only moves forward, and no row reads as `0`. A thread
///   is a tree, seen out of `seq` order, so a post read past it has a row of
///   its own until the marker reaches it.
/// - A marker goes with its actor (a purge) and with its thread, whose key is
///   indexed for that cascade; a post's row goes with its marker, which its
///   key is a prefix for. Leaving a cord and a space's delete keep them, as
///   they keep `cord_read_marker`'s.
/// - A post's row names the post by its number, with no key to it: a post
///   goes only with its thread, whose cascade takes the marker and its rows.
/// - Private to their actor: no verb shows another member's.
/// - `cord_forum_thread_activity_seq_idx` reads a space's threads from the
///   most recently active down to a reader's place, whatever is pinned.
///
/// A binary from before it keeps no read state in a forum, so one forced past
/// it loses none, but someone who joins or comes to see a forum meanwhile
/// finds what was written before them unread.
const CORD_FORUM_READ_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_forum_thread_read (
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    thread_id UUID NOT NULL REFERENCES cord_forum_thread(id) ON DELETE CASCADE,
    seq BIGINT NOT NULL,
    PRIMARY KEY (actor_id, thread_id),
    CONSTRAINT cord_forum_thread_read_seq_nonnegative CHECK (seq >= 0)
);
CREATE INDEX IF NOT EXISTS cord_forum_thread_read_thread_idx ON cord_forum_thread_read (thread_id);
CREATE TABLE IF NOT EXISTS cord_forum_post_read (
    actor_id UUID NOT NULL,
    thread_id UUID NOT NULL,
    seq BIGINT NOT NULL,
    PRIMARY KEY (actor_id, thread_id, seq),
    CONSTRAINT cord_forum_post_read_thread_read_fk FOREIGN KEY (actor_id, thread_id)
        REFERENCES cord_forum_thread_read (actor_id, thread_id) ON DELETE CASCADE,
    CONSTRAINT cord_forum_post_read_seq_positive CHECK (seq > 0)
);
CREATE INDEX IF NOT EXISTS cord_forum_thread_activity_seq_idx
    ON cord_forum_thread (space_id, activity_seq DESC);
";

/// What changes in a forum, and in what order: editing, deleting, locking, and
/// pinning ([`crate::cord_forum_queries`]).
///
/// - `cord_forum_space.last_change` is the newest change number the space has
///   given out. Every write to the space takes the next one, a new post and a
///   change alike, so it's never below `last_seq`, which numbers posts alone.
/// - `changed_seq`, on a thread and on a post, is the number of the last write
///   that touched it. A post's write stamps its thread too, so a thread's is
///   never below any of its posts'. Each write stamps at most one of each, so
///   no two threads of a space share one, nor two posts, and reading past one
///   in its order skips nothing. What was there before starts at the number
///   it was last active at, its posts at their own.
/// - The indexes that read past one, `(space_id, changed_seq)` and
///   `(thread_id, changed_seq)`, aren't unique, though their values are: a
///   column of a unique index is part of a row's key to PostgreSQL, and so
///   each change would lock its row `FOR UPDATE` and meet every foreign key
///   that names it, a reply's to its parent and a read mark's to its thread.
/// - `cord_forum_post.title` is the thread's title, held by its opening post
///   alone, so it's edited, kept as a revision, and deleted with that post:
///   null exactly on a reply, and empty exactly once the post is deleted. It
///   moves from `cord_forum_thread.title`, which goes.
/// - `cord_forum_thread.live_count` is how many of the thread's posts aren't
///   deleted, its opening post among them; at `0` the thread is gone from the
///   lists and from every read of it.
/// - `cord_forum_revision` keeps what each edit replaced, as
///   `cord_chat_revision` does ([`CORD_CHAT_MESSAGE_REVISION`]), with the
///   title an opening post had, null on a reply's. A delete drops the post's
///   rows.
///
/// The two indexes on a thread's activity are made again around the column
/// that goes, since pglet rebuilds none a dropped column comes before.
const CORD_FORUM_CHANGE_SCHEMA: &str = r"
ALTER TABLE cord_forum_space ADD COLUMN last_change BIGINT NOT NULL DEFAULT 0;
UPDATE cord_forum_space SET last_change = last_seq WHERE last_change < last_seq;
ALTER TABLE cord_forum_space ADD CONSTRAINT cord_forum_space_last_change_from_last_seq
    CHECK (last_change >= last_seq);

ALTER TABLE cord_forum_post ADD COLUMN title TEXT;
UPDATE cord_forum_post p
    SET title = CASE WHEN p.deleted_at IS NULL THEN t.title ELSE '' END
    FROM cord_forum_thread t
    WHERE t.id = p.thread_id AND p.parent_id IS NULL;
ALTER TABLE cord_forum_post ADD CONSTRAINT cord_forum_post_title_on_opening
    CHECK ((title IS NULL) = (parent_id IS NOT NULL));
ALTER TABLE cord_forum_post ADD CONSTRAINT cord_forum_post_title_empty_once_deleted
    CHECK (title IS NULL OR (title = '') = (deleted_at IS NOT NULL));

ALTER TABLE cord_forum_post ADD COLUMN changed_seq BIGINT NOT NULL DEFAULT 0;
UPDATE cord_forum_post SET changed_seq = seq WHERE changed_seq = 0;
ALTER TABLE cord_forum_post ALTER COLUMN changed_seq DROP DEFAULT;
ALTER TABLE cord_forum_post ADD CONSTRAINT cord_forum_post_changed_from_seq
    CHECK (changed_seq >= seq);
CREATE INDEX cord_forum_post_thread_changed_idx
    ON cord_forum_post (thread_id, changed_seq);

DROP INDEX cord_forum_thread_activity_idx;
DROP INDEX cord_forum_thread_activity_seq_idx;
ALTER TABLE cord_forum_thread DROP COLUMN title;
CREATE INDEX cord_forum_thread_activity_idx
    ON cord_forum_thread (space_id, pinned DESC, activity_seq DESC);
CREATE INDEX cord_forum_thread_activity_seq_idx
    ON cord_forum_thread (space_id, activity_seq DESC);

ALTER TABLE cord_forum_thread ADD COLUMN changed_seq BIGINT NOT NULL DEFAULT 0;
UPDATE cord_forum_thread SET changed_seq = activity_seq WHERE changed_seq = 0;
ALTER TABLE cord_forum_thread ALTER COLUMN changed_seq DROP DEFAULT;
ALTER TABLE cord_forum_thread ADD CONSTRAINT cord_forum_thread_changed_from_activity
    CHECK (changed_seq >= activity_seq);
CREATE INDEX cord_forum_thread_space_changed_idx
    ON cord_forum_thread (space_id, changed_seq);

ALTER TABLE cord_forum_thread ADD COLUMN live_count INTEGER NOT NULL DEFAULT 1;
UPDATE cord_forum_thread t
    SET live_count = standing.live
    FROM (
        SELECT p.thread_id AS id, COUNT(CASE WHEN p.deleted_at IS NULL THEN 1 END) AS live
        FROM cord_forum_post p
        GROUP BY p.thread_id
    ) standing
    WHERE standing.id = t.id;
ALTER TABLE cord_forum_thread ADD CONSTRAINT cord_forum_thread_live_count_of_posts
    CHECK (live_count >= 0 AND live_count <= reply_count + 1);

CREATE TABLE cord_forum_revision (
    post_id UUID NOT NULL REFERENCES cord_forum_post(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    title TEXT,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (post_id, revision),
    CONSTRAINT cord_forum_revision_nonnegative CHECK (revision >= 0)
);
";

/// `cord_forum_mention`: who each post mentions, one row per post and
/// mentioned actor ([`crate::cord_forum_queries`] §Mentions), the shape of
/// [`CORD_CHAT_MENTION_SCHEMA`]'s.
///
/// - Written with the post from its body's `@username`s (never its title),
///   resolved against the cord's live members who see the space then, and
///   rewritten by an edit; a delete drops the post's rows. A post written
///   before it has none, and shows plain.
/// - No `space_id` or `seq`, unlike chat's: the forum's reads look a post's
///   rows up by the post, its own or one unread to a reader, by the primary
///   key, never as a count over a space. The rows go with the post (and so
///   with its thread and its space's cell) and with the mentioned actor (a
///   purge), whose key is indexed for that cascade.
///
/// A binary from before it writes and reads no mentions in a forum, so one
/// forced past it loses nothing stored, but what's written meanwhile mentions
/// no one, and the rows of a post it edits or deletes meanwhile stay as they
/// were: an edit's old mentions, or a deleted post's.
const CORD_FORUM_MENTION_SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS cord_forum_mention (
    post_id UUID NOT NULL REFERENCES cord_forum_post(id) ON DELETE CASCADE,
    actor_id UUID NOT NULL REFERENCES actor(id) ON DELETE CASCADE,
    PRIMARY KEY (post_id, actor_id)
);
CREATE INDEX IF NOT EXISTS cord_forum_mention_actor_idx ON cord_forum_mention (actor_id);
";

const FORUM_MIGRATIONS: &[Migration] = &[
    Migration {
        name: "cord_forum_space_schema",
        sql: CORD_FORUM_SPACE_SCHEMA,
    },
    Migration {
        name: "cord_forum_thread_schema",
        sql: CORD_FORUM_THREAD_SCHEMA,
    },
    Migration {
        name: "cord_forum_post_schema",
        sql: CORD_FORUM_POST_SCHEMA,
    },
    Migration {
        name: "cord_forum_read_schema",
        sql: CORD_FORUM_READ_SCHEMA,
    },
    Migration {
        name: "cord_forum_change_schema",
        sql: CORD_FORUM_CHANGE_SCHEMA,
    },
    Migration {
        name: "cord_forum_mention_schema",
        sql: CORD_FORUM_MENTION_SCHEMA,
    },
];

/// The forum kind's tables ([`crate::cord_forum_queries`],
/// [`crate::cord_forum_read_queries`]), which migrate and
/// which `/ready` expects only while the forum is mounted.
pub const CORD_FORUM_SCHEMA: CordKindSchema = CordKindSchema {
    namespace: MigrationNamespace::new(CORD_FORUM_MIGRATIONS_NAMESPACE, FORUM_MIGRATIONS)
        .editable(),
    expected_schema_json: include_str!("../expected_schema.cord_forum.json"),
};

/// The `cord_forum` namespace's columns registry, composed with the others
/// by the column-projection guard (`tests/columns.rs`).
pub const CORD_FORUM_COLUMN_PROJECTIONS: ColumnProjections = ColumnProjections {
    projections: &[
        ("cord_forum_space", &CORD_FORUM_SPACE_COLUMNS),
        ("cord_forum_thread", &CORD_FORUM_THREAD_COLUMNS),
        ("cord_forum_post", &CORD_FORUM_POST_COLUMNS),
        ("cord_forum_revision", &CORD_FORUM_REVISION_COLUMNS),
        ("cord_forum_thread_read", &CORD_FORUM_THREAD_READ_COLUMNS),
        ("cord_forum_post_read", &CORD_FORUM_POST_READ_COLUMNS),
        ("cord_forum_mention", &CORD_FORUM_MENTION_COLUMNS),
    ],
    exempt: &[],
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_namespaces_are_not_reserved() {
        fuz_db::assert_migration_namespaces(&[
            CORD_MIGRATIONS,
            CORD_CHAT_SCHEMA.namespace,
            CORD_FORUM_SCHEMA.namespace,
        ])
        .unwrap();
    }
}
