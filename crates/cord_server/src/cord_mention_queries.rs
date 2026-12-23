//! Who a body's `@username`s mention in a space, resolved as the body is
//! written.
//!
//! A body may name members by `@username` (`crate::cord_text` §Mentions
//! reads the names). The server resolves them against the cord's live
//! members then who may see the space (`query_cord_mention_resolve`): each name
//! reaches every live actor of its account in the cord who may see the space,
//! an unknown name, a former member's, a purged one's, or a soft-deleted
//! account's reaches no one, and nothing a body names refuses it. The author's
//! own account is never mentioned, none of its actors, since a name is the
//! person who wrote it. Past [`CORD_MENTION_MAX`] actors, in the body's order,
//! the later names reach no one. Where the resolved actors are stored is the
//! kind's (chat's `cord_chat_mention`, `crate::cord_chat_queries` §Mentions,
//! and the forum's `cord_forum_mention`, `crate::cord_forum_queries`
//! §Mentions).
//!
//! **Narrowed to the audience.** The resolution reads who may see the space
//! before the write's counter, and a change to who sees it that commits while
//! the write waits there is seen only once the write holds the counter
//! ([`crate::cord_space_write`] §The re-check). So the resolve answers a
//! [`CordMentionsResolved`], whose one way out,
//! [`CordMentionsResolved::within`], keeps only the actors the audience read
//! under the counter reaches: no kind stores a mention of someone the space
//! closed to meanwhile.
//!
//! **Locks.** The resolution reads, with no lock, the cord's named live members
//! who may see the space, then locks the accounts of the first
//! [`CORD_MENTION_MAX`] of them, and only those, `FOR KEY SHARE` in id order,
//! then reads those actors again under the locks, so one who left, lost the
//! space, or was purged meanwhile drops. No one outside the cord is locked. A
//! write calls it after its gate and any file check (`crate::cord_attachments`
//! §Locks), and before it locks its space's counter
//! ([`crate::cord_space_write`]).

use deadpool_postgres::GenericClient;
use fuz_cell::CellError;
use uuid::Uuid;

use crate::cord_account_lock::query_accounts_lock;
use crate::cord_member_queries::live_cord_grant_sql;
use crate::cord_sets::CordPushAudience;
use crate::cord_space_queries::cord_space_visible_sql;
use crate::cord_text::cord_text_mention_usernames;
use crate::roles::{CORD_ROLES, CORD_SCOPE_KIND};

/// The most actors one body mentions: past it, the names written later
/// in the body mention no one. The TS twin is `CORD_MENTION_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_MENTION_MAX: usize = 20;

/// Whom a body mentions, as resolved before the write's counter: the actors
/// are given up only narrowed to the audience read under it (module doc
/// §Narrowed to the audience).
#[derive(Debug, Default)]
#[must_use = "a write narrows its mentions to the audience it reads under the counter"]
pub struct CordMentionsResolved {
    /// Sorted.
    actors: Vec<Uuid>,
}

impl CordMentionsResolved {
    /// The mentioned actors `audience` reaches, sorted: what a write stores
    /// and answers. `audience` is the one read under the write's counter.
    #[must_use]
    pub fn within(self, audience: &CordPushAudience) -> Vec<Uuid> {
        let mut actors = self.actors;
        actors.retain(|id| audience.reaches(*id));
        actors
    }
}

/// Read whom `body` mentions in the space `space_id` of the cord
/// `cord_id` now, locking their accounts.
///
/// As written by an actor of the account `author_account_id` (module doc):
/// every live actor in the cord of each account named who may see the space,
/// but none of the author's own account, the first [`CORD_MENTION_MAX`] in
/// the body's order, answered sorted, to be narrowed to the audience the
/// write reads under its counter ([`CordMentionsResolved::within`]).
///
/// Three statements: the named live members who may see the space, read with no
/// lock; then the accounts of the first [`CORD_MENTION_MAX`] of them, and only
/// those, locked `FOR KEY SHARE` in id order; then those actors read again
/// under the locks, so one who left, lost the space, or was purged meanwhile
/// drops. No one outside the cord is locked.
///
/// # Errors
///
/// [`CellError::Db`] on a driver failure.
pub(crate) async fn query_cord_mention_resolve<C: GenericClient + ?Sized>(
    client: &C,
    cord_id: Uuid,
    space_id: Uuid,
    author_account_id: Uuid,
    body: &str,
) -> Result<CordMentionsResolved, CellError> {
    let mut usernames: Vec<String> = Vec::new();
    for username in cord_text_mention_usernames(body) {
        if !usernames.contains(&username) {
            usernames.push(username);
        }
    }
    if usernames.is_empty() {
        return Ok(CordMentionsResolved::default());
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
            if chosen.len() == CORD_MENTION_MAX {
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
        return Ok(CordMentionsResolved::default());
    }
    query_accounts_lock(client, &account_ids).await?;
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
    let mut actors: Vec<Uuid> = rows.iter().map(|row| row.get(0)).collect();
    actors.sort_unstable();
    Ok(CordMentionsResolved { actors })
}
