//! Cord's own migration namespace (`cord`), chained after the spine's auth
//! and cell namespaces in [`crate::router::cord_migration_namespaces`]: the
//! cord tables reference `actor`, `invite`, and `cell`.
//!
//! Forward-only: append new entries and never edit one that has shipped.
//! Every statement is idempotent (`IF NOT EXISTS`, `IF EXISTS`, or an
//! `UPDATE` that a rerun finds done), so a partly migrated database
//! converges.

use fuz_db::{ColumnProjections, Migration, MigrationNamespace};

use crate::cord_ban_queries::CORD_BAN_COLUMNS;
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
];

/// Cord's migration namespace, run after `fuz_auth::AUTH_MIGRATIONS` and
/// `fuz_cell::CELL_MIGRATIONS`.
pub const CORD_MIGRATIONS: MigrationNamespace =
    MigrationNamespace::new(CORD_MIGRATIONS_NAMESPACE, MIGRATIONS);

/// The `cord` chain's columns registry, composed with the spine's by the
/// column-projection guard (`tests/columns.rs`).
pub const CORD_COLUMN_PROJECTIONS: ColumnProjections = ColumnProjections {
    projections: &[
        ("cord_invite", &CORD_INVITE_COLUMNS),
        ("cord_invite_redemption", &CORD_INVITE_REDEMPTION_COLUMNS),
        ("cord_ban", &CORD_BAN_COLUMNS),
    ],
    exempt: &[],
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_namespace_is_not_reserved() {
        fuz_db::assert_migration_namespaces(&[CORD_MIGRATIONS]).unwrap();
    }
}
