//! The space kinds a binary mounts, and their state.
//!
//! A binary names the kinds it mounts ([`CordKindMounts`], a required choice
//! on [`crate::runtime::RunAppOptions`]; `cordd` mounts them all), and
//! [`CordKinds`] holds each mounted kind's state on [`crate::app::CordApp`],
//! `None` for a kind left out, so an unmounted kind has no state and no
//! verbs. A frontend names its mounts in code too (the TS twin of
//! [`CordKindMounts`]), the same set as the server it talks to. A kind's own
//! verbs mount with it ([`CordKinds::action_specs`]):
//! lines bring the spine's room verbs, so a binary without lines mounts
//! none of them, chat its message verbs ([`crate::cord_chat_actions`]), and
//! the forum its thread, post, and read verbs ([`crate::cord_forum_actions`]).
//!
//! The core verbs know no kind. A space create tells
//! `CordKinds::create_space_rows` which space it made, and a space delete
//! tells `CordKinds::delete_space_rows` which space went, each in its
//! transaction, so the space's kind adds or drops its own rows (a chat
//! space's message counter, and a forum space's). An invite accept that
//! grants a role tells `CordKinds::member_joined_rows` whom it brought into
//! the cord, in its transaction, so each kind sets what it keeps of a member
//! (chat and the forum start them read through the newest number of every
//! space of theirs), and a change to who sees a space tells
//! `CordKinds::space_viewers_gained_rows` whom it let in (chat and the forum
//! start them read through that space's newest), after locking
//! the space's audience (a promotion, which only opens spaces, locks their
//! rows alone) (`CordKinds::lock_space_audience`: a chat or forum space's
//! counter); once it commits, `CordKinds::queue_space_viewers_lost` tells
//! the space's kind whom it closed the space to (a line evicts them).
//! Remove, leave, and
//! ban tell the cord sets whom they took out of a cord
//! (`crate::cord_sets::CordSets::queue_members_left`), which pass it on
//! to `CordKinds::queue_members_left_unfenced`, and a space delete
//! tells `CordKinds::queue_space_deleted` which space went; each dispatches,
//! once the change commits, to the mounted kinds it concerns. The cords'
//! presence sets are no kind's: they mount whatever the kinds
//! ([`crate::cord_sets`]), and chat publishes its messages to them, and the
//! forum its threads and posts.
//! The hold verbs reach the kind that holds a post through the hooks too:
//! to write one approved (`CordKinds::write_hold`), to check its author's
//! new words (`CordKinds::hold_draft_validate`,
//! `CordKinds::hold_edit_is_written`), and to read what one is about for a
//! decision (`CordKinds::hold_contexts`), each kind its own tables.
//! The space verbs read and write through the mounts, so a space
//! of an unmounted kind reads as no space ([`CordKindMounts`] holds the
//! rule).

use std::sync::Arc;

use deadpool_postgres::GenericClient;
use fuz_actions::room::{IceEnv, RoomSpecSetError};
use fuz_actions::{
    ActionContext, ActionHandler, ActionHandlerFuture, ActionSpec, PostCommitEffects,
    action_handler,
};
use fuz_cell::CellError;
use fuz_realtime::ConnectionRegistry;
use serde_json::Value;
use uuid::Uuid;

use crate::cord_chat_actions::{
    CordChat, cord_chat_hold_body_validate, cord_chat_hold_edit_is_written,
};
use crate::cord_chat_queries::query_cord_chat_hold_contexts;
use crate::cord_forum_actions::{
    CordForum, cord_forum_hold_draft_validate, cord_forum_hold_edit_is_written,
    cord_hold_title_refused,
};
use crate::cord_forum_queries::query_cord_forum_hold_contexts;
use crate::cord_hold_actions::{cord_hold_action_specs, hold_not_found};
use crate::cord_hold_queries::{CordHoldContext, CordHoldRow, CordHoldTaking};
use crate::cord_lines::{
    CordLines, queue_cord_line_access_ended, queue_cord_line_close, queue_cord_line_evictions,
};
use crate::cord_sets::CordSets;
use crate::cord_space_counter_queries::{
    CordCountedKind, query_cord_space_counter_audience_lock, query_cord_space_counter_create,
    query_cord_space_counter_delete, query_cord_space_read_all, query_cord_space_read_through,
};
use crate::cord_space_queries::{CordKindMounts, CordSpaceKind, CordSpaceRow};
use crate::cord_space_write::CordSpaceWriter;
use fuz_http::{JsonrpcError, internal_error_with_source};

/// Each mounted kind's state, held by [`crate::app::CordApp`]; a kind left
/// unmounted is `None`.
///
/// Every field is `Arc`-backed, so `Clone` is cheap.
#[derive(Clone, Debug)]
pub struct CordKinds {
    /// The lines' rooms ([`crate::cord_lines`]), when lines are mounted.
    pub line: Option<CordLines>,
    /// Chat ([`crate::cord_chat_actions`]), when chat is mounted.
    pub chat: Option<CordChat>,
    /// The forum ([`crate::cord_forum_actions`]), when the forum is mounted.
    pub forum: Option<CordForum>,
    /// The cord sets the hold verbs publish to ([`crate::cord_hold_actions`]).
    sets: CordSets,
}

impl CordKinds {
    /// The kinds in `mounts`, the lines' rooms over `connections`, the
    /// registry `/api/ws` serves, their joins answering `ice`'s servers, and
    /// chat and the forum publishing to `sets`, the cord sets over the same
    /// registry.
    #[must_use]
    pub fn new(
        mounts: CordKindMounts,
        connections: Arc<ConnectionRegistry>,
        ice: IceEnv,
        sets: &CordSets,
    ) -> Self {
        Self {
            line: mounts.line.then(|| CordLines::new(connections, ice)),
            chat: mounts.chat.then(|| CordChat::new(sets.clone())),
            forum: mounts.forum.then(|| CordForum::new(sets.clone())),
            sets: sets.clone(),
        }
    }

    /// Whether a space of `kind` holds posts for approval
    /// ([`crate::cord_approval`]) and is mounted: chat and the forum. A line
    /// never waits: its text is relayed, never stored. The hold verbs mount
    /// with a kind that holds, and read and decide only in its spaces.
    #[must_use]
    pub const fn holds(&self, kind: CordSpaceKind) -> bool {
        match kind {
            CordSpaceKind::Line => false,
            CordSpaceKind::Chat => self.chat.is_some(),
            CordSpaceKind::Forum => self.forum.is_some(),
        }
    }

    /// The mounted kinds that hold, by their `data` names
    /// ([`Self::holds`]).
    #[must_use]
    pub fn holding_kinds(&self) -> Vec<&'static str> {
        let mut kinds = Vec::new();
        if self.chat.is_some() {
            kinds.push("chat");
        }
        if self.forum.is_some() {
            kinds.push("forum");
        }
        kinds
    }

    /// In the approval's transaction, write the open `hold` of `space` as its
    /// author `writer` through the space's kind's ordinary write, taking the
    /// hold as the write's last step before it writes, and queue the kind's
    /// own push of what it wrote ([`crate::cord_hold_actions`]): chat writes
    /// or edits a message
    /// ([`crate::cord_chat_actions::CordChat::write_hold`]), and the forum
    /// starts a thread, replies, or edits a post
    /// ([`crate::cord_forum_actions::CordForum::write_hold`]).
    ///
    /// # Errors
    ///
    /// The kind's refusals as the wire words them.
    pub(crate) async fn write_hold<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        ctx: &ActionContext<'_>,
        space: &CordSpaceRow,
        writer: &CordSpaceWriter,
        hold: &CordHoldRow,
        taking: &CordHoldTaking,
    ) -> Result<(), JsonrpcError> {
        match space.kind {
            CordSpaceKind::Chat => match &self.chat {
                Some(chat) => chat.write_hold(client, ctx, writer, hold, taking).await,
                None => Err(hold_not_found()),
            },
            CordSpaceKind::Forum => match &self.forum {
                Some(forum) => forum.write_hold(client, ctx, writer, hold, taking).await,
                None => Err(hold_not_found()),
            },
            CordSpaceKind::Line => Err(hold_not_found()),
        }
    }

    /// Check an author's new draft for `hold`, waiting or refused, of
    /// `space`, by the space's kind's rules, with its own reasons: `body`,
    /// answered normalized, and, when `titled`, whether the hold carries a
    /// title at all (the title's own rules are the forum's, checked with the
    /// params): only a held thread and a held edit of a thread's opening post
    /// do, and a refusal is the forum's invalid title, in chat too.
    ///
    /// # Errors
    ///
    /// The kind's refusal of the draft.
    pub(crate) async fn hold_draft_validate<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
        hold: &CordHoldRow,
        titled: bool,
        body: &str,
    ) -> Result<String, JsonrpcError> {
        match (space.kind, &self.chat, &self.forum) {
            (CordSpaceKind::Chat, Some(_), _) => {
                if titled {
                    return Err(cord_hold_title_refused("a chat message has no title"));
                }
                cord_chat_hold_body_validate(client, hold, body).await
            }
            (CordSpaceKind::Forum, _, Some(_)) => {
                cord_forum_hold_draft_validate(client, hold, titled, body).await
            }
            _ => Err(hold_not_found()),
        }
    }

    /// Whether `hold`, a held edit of `space`, with `title` and `body` as its
    /// new words, is back to its post's own: the body the post's, and the
    /// title, when it names one, the post's too. Such an edit is withdrawn
    /// rather than held, since nothing is left to approve. A plain read; a
    /// held create, or a post gone, is never back.
    ///
    /// # Errors
    ///
    /// A driver failure, or `cord_hold_not_found` for a kind not mounted.
    pub(crate) async fn hold_edit_is_written<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
        hold: &CordHoldRow,
        title: Option<&str>,
        body: &str,
    ) -> Result<bool, JsonrpcError> {
        let Some(post_id) = hold.edits_id else {
            return Ok(false);
        };
        match (space.kind, &self.chat, &self.forum) {
            (CordSpaceKind::Chat, Some(_), _) => {
                cord_chat_hold_edit_is_written(client, post_id, body).await
            }
            (CordSpaceKind::Forum, _, Some(_)) => {
                cord_forum_hold_edit_is_written(client, hold.space_id, post_id, title, body).await
            }
            _ => Err(hold_not_found()),
        }
    }

    /// What each of `holds`, which a reader may read, is about, by its
    /// space's kind ([`crate::cord_hold_queries`] §What a hold is about):
    /// chat reads a held edit's message
    /// ([`query_cord_chat_hold_contexts`]), and the forum a held edit's post,
    /// a held reply's parent, and their thread's title
    /// ([`query_cord_forum_hold_contexts`]), each one read for all of its
    /// holds, never one a hold. `spaces` are the holds' spaces; a hold of none
    /// of them, or of a kind not mounted, is left out, as is one about
    /// nothing written (a new chat message, a held thread). In `holds`'
    /// order. A plain read.
    ///
    /// # Errors
    ///
    /// The spine's internal error, as `method`, on a driver failure.
    pub(crate) async fn hold_contexts<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        method: &str,
        spaces: &[CordSpaceRow],
        holds: &[CordHoldRow],
    ) -> Result<Vec<CordHoldContext>, JsonrpcError> {
        let of_kind = |kind: CordSpaceKind| -> Vec<&CordHoldRow> {
            holds
                .iter()
                .filter(|hold| {
                    spaces
                        .iter()
                        .any(|space| space.id == hold.space_id && space.kind == kind)
                })
                .collect()
        };
        let mut contexts = Vec::new();
        if self.chat.is_some() {
            let chat = of_kind(CordSpaceKind::Chat);
            if !chat.is_empty() {
                contexts.extend(
                    query_cord_chat_hold_contexts(client, &chat)
                        .await
                        .map_err(|e| internal_error_with_source(method, &e))?,
                );
            }
        }
        if self.forum.is_some() {
            let forum = of_kind(CordSpaceKind::Forum);
            if !forum.is_empty() {
                contexts.extend(
                    query_cord_forum_hold_contexts(client, &forum)
                        .await
                        .map_err(|e| internal_error_with_source(method, &e))?,
                );
            }
        }
        contexts.retain(|context| !context.is_empty());
        let order = |context: &CordHoldContext| {
            holds
                .iter()
                .position(|hold| hold.id == context.hold_id)
                .unwrap_or(usize::MAX)
        };
        contexts.sort_by_key(order);
        Ok(contexts)
    }

    /// The kinds mounted here.
    #[must_use]
    pub const fn mounts(&self) -> CordKindMounts {
        CordKindMounts {
            line: self.line.is_some(),
            chat: self.chat.is_some(),
            forum: self.forum.is_some(),
        }
    }

    /// The mounted kinds' own verbs: the room verbs, when lines are mounted,
    /// then the chat verbs, when chat is, then the forum's, when it is, then
    /// the hold verbs, when a kind that holds is ([`Self::holds`]).
    ///
    /// # Errors
    ///
    /// [`CordKindSpecsError`] when a kind's verbs don't build (a build
    /// defect).
    pub fn action_specs(&self) -> Result<Vec<ActionSpec>, CordKindSpecsError> {
        let mut specs = Vec::new();
        if let Some(lines) = &self.line {
            specs.extend(lines.action_specs()?);
        }
        if let Some(chat) = &self.chat {
            specs.extend(chat.action_specs());
        }
        if let Some(forum) = &self.forum {
            specs.extend(forum.action_specs());
        }
        if self.chat.is_some() || self.forum.is_some() {
            specs.extend(cord_hold_action_specs(self, &self.sets));
        }
        Ok(specs)
    }

    /// In the transaction that creates `space`, add the rows its kind keeps
    /// for it: a chat or forum space's counter
    /// ([`query_cord_space_counter_create`]). A line keeps none.
    ///
    /// # Errors
    ///
    /// [`CellError`] on a driver failure.
    pub(crate) async fn create_space_rows<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
    ) -> Result<(), CellError> {
        // create refuses an unmounted kind, so the space's kind is mounted here
        if let Some(counted) = CordCountedKind::of(space.kind) {
            query_cord_space_counter_create(client, counted, space.id).await?;
        }
        Ok(())
    }

    /// In the transaction that deletes `space`, drop the rows its kind keeps
    /// for it: a chat or forum space's counter
    /// ([`query_cord_space_counter_delete`]), so a write waiting there is
    /// ordered before the delete, and one after it finds no counter and no
    /// space ([`crate::cord_space_write`] §A space delete). What was written
    /// stays with the deleted cell. A line keeps no rows.
    ///
    /// # Errors
    ///
    /// [`CellError`] on a driver failure.
    pub(crate) async fn delete_space_rows<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
    ) -> Result<(), CellError> {
        // delete finds no space of an unmounted kind, so its kind is mounted here
        if let Some(counted) = CordCountedKind::of(space.kind) {
            query_cord_space_counter_delete(client, counted, space.id).await?;
        }
        Ok(())
    }

    /// In the transaction whose invite accept brings the actor `actor_id`
    /// into the cord `cord_id`, after their grant lands, set what the
    /// mounted kinds keep of a member: chat and the forum move their read
    /// marker in each live space of theirs up to its newest number, so they
    /// start with nothing unread ([`query_cord_space_read_all`]). Lines keep
    /// nothing.
    ///
    /// Accept is the one verb that brings in someone who held no role: a
    /// cord's create grants its owner on a cord with no spaces yet, and a
    /// role set changes a member's role.
    ///
    /// # Errors
    ///
    /// [`CellError`] on a driver failure.
    pub(crate) async fn member_joined_rows<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        cord_id: Uuid,
        actor_id: Uuid,
    ) -> Result<(), CellError> {
        if self.chat.is_some() {
            query_cord_space_read_all(client, CordCountedKind::Chat, cord_id, actor_id).await?;
        }
        if self.forum.is_some() {
            query_cord_space_read_all(client, CordCountedKind::Forum, cord_id, actor_id).await?;
        }
        Ok(())
    }

    /// In a transaction that changes who sees `space`, right after it locks
    /// the space's row, lock the space's audience: a chat or forum space's
    /// counter, `FOR UPDATE` ([`query_cord_space_counter_audience_lock`]),
    /// which every write's counter lock waits on and which waits on them
    /// ([`crate::cord_space_write`] §The re-check), so nothing written after a
    /// change reaches someone it closed the space to. A line holds no
    /// audience in the database: its seats and watches are evicted after commit
    /// ([`Self::queue_space_viewers_lost`]).
    ///
    /// # Errors
    ///
    /// [`CellError`] on a driver failure.
    pub(crate) async fn lock_space_audience<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
    ) -> Result<(), CellError> {
        if let Some(counted) = CordCountedKind::of(space.kind) {
            query_cord_space_counter_audience_lock(client, counted, space.id).await?;
        }
        Ok(())
    }

    /// In the transaction that lets `actor_ids` see `space` (added to its
    /// list, the space opened, or promoted from member past its list), set
    /// what the space's kind keeps of a viewer: a chat or forum space's read
    /// marker moves up to its newest number, so they start with nothing unread
    /// there ([`query_cord_space_read_through`]). A line keeps nothing.
    ///
    /// # Errors
    ///
    /// [`CellError`] on a driver failure.
    pub(crate) async fn space_viewers_gained_rows<C: GenericClient + ?Sized>(
        &self,
        client: &C,
        space: &CordSpaceRow,
        actor_ids: &[Uuid],
    ) -> Result<(), CellError> {
        // a space of an unmounted kind is no space to the verbs that change who
        // sees it, so the space's kind is mounted here
        if let Some(counted) = CordCountedKind::of(space.kind) {
            query_cord_space_read_through(client, counted, space.id, actor_ids).await?;
        }
        Ok(())
    }

    /// Once the request's transaction commits, or its commit step fails, tell
    /// the mounted kinds that `actor_ids` left the cord `cord_id`: the lines
    /// evict their seats, joins in flight, and watches under the cord. Chat
    /// and the forum hold nothing of a member beyond the database, whose reads
    /// check membership afresh, and the cord sets they publish to, which evict
    /// on their own. It takes no publish fence, so a removal never calls it
    /// directly: it calls `CordSets::queue_members_left`, the one caller,
    /// which fences the cord's set and then passes the members on here.
    pub(crate) fn queue_members_left_unfenced(
        &self,
        effects: &PostCommitEffects,
        cord_id: Uuid,
        actor_ids: &[Uuid],
    ) {
        // no `..`: a new kind's field doesn't compile until it says what it keeps of a member
        let Self {
            line,
            chat: _,
            forum: _,
            sets: _,
        } = self;
        if let Some(lines) = line {
            queue_cord_line_evictions(effects, &lines.registry, cord_id, actor_ids);
        }
    }

    /// Once the request's transaction commits, or its commit step fails, tell
    /// the space's kind that `actor_ids` can no longer see `space` while
    /// staying in its cord (taken off its list, the space restricted, or
    /// demoted while unlisted): a line evicts each one's seat, join in
    /// flight, and watch on it, ending them with `access_ended`
    /// ([`queue_cord_line_access_ended`]). A chat or forum space holds nothing
    /// of a viewer in memory: its pushes read their audience as they're
    /// written.
    pub(crate) fn queue_space_viewers_lost(
        &self,
        effects: &PostCommitEffects,
        space: &CordSpaceRow,
        actor_ids: &[Uuid],
    ) {
        match space.kind {
            CordSpaceKind::Line => {
                if let Some(lines) = &self.line {
                    queue_cord_line_access_ended(effects, &lines.registry, space.id, actor_ids);
                }
            }
            CordSpaceKind::Chat | CordSpaceKind::Forum => {}
        }
    }

    /// Once the request's transaction commits, or its commit step fails, tell
    /// the space's kind that `space` was deleted: a line closes its room. A
    /// chat or forum space has nothing in memory; its rows went in the
    /// delete's transaction ([`Self::delete_space_rows`]).
    pub(crate) fn queue_space_deleted(&self, effects: &PostCommitEffects, space: &CordSpaceRow) {
        match space.kind {
            CordSpaceKind::Line => {
                if let Some(lines) = &self.line {
                    queue_cord_line_close(effects, &lines.registry, space.id);
                }
            }
            CordSpaceKind::Chat | CordSpaceKind::Forum => {}
        }
    }
}

/// Why a mounted kind's verbs didn't build.
#[derive(Debug, thiserror::Error)]
pub enum CordKindSpecsError {
    /// The lines' room verbs: the spine refused their rate limit.
    #[error(transparent)]
    Line(#[from] RoomSpecSetError),
}

/// An action handler that takes the kinds beside its params and context,
/// for the core verbs that tell the kinds what they changed. Each call gets
/// its own clone, which is cheap ([`CordKinds`]).
pub(crate) fn cord_kinds_handler<F>(kinds: &CordKinds, handle: F) -> ActionHandler
where
    F: for<'a> Fn(Value, ActionContext<'a>, CordKinds) -> ActionHandlerFuture<'a>
        + Send
        + Sync
        + 'static,
{
    let kinds = kinds.clone();
    action_handler(move |params, ctx| handle(params, ctx, kinds.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(mounts: CordKindMounts) -> CordKinds {
        CordKinds::new(
            mounts,
            Arc::new(ConnectionRegistry::new()),
            IceEnv::default(),
            &CordSets::detached(),
        )
    }

    #[test]
    fn the_mounts_round_trip() {
        for line in [true, false] {
            for chat in [true, false] {
                for forum in [true, false] {
                    let mounts = CordKindMounts { line, chat, forum };
                    assert_eq!(kinds(mounts).mounts(), mounts);
                }
            }
        }
    }

    fn methods(mounts: CordKindMounts) -> Vec<&'static str> {
        kinds(mounts)
            .action_specs()
            .expect("the verbs build")
            .iter()
            .map(|spec| spec.method)
            .collect()
    }

    #[test]
    fn each_kind_mounts_its_own_verbs() {
        let all = methods(CordKindMounts::ALL);
        assert!(all.contains(&"room_join"));
        assert!(all.contains(&"cord_chat_message_create"));
        let lines = methods(CordKindMounts {
            line: true,
            chat: false,
            forum: false,
        });
        assert!(lines.iter().all(|method| method.starts_with("room_")));
        let chat = methods(CordKindMounts {
            line: false,
            chat: true,
            forum: false,
        });
        assert_eq!(
            chat,
            [
                "cord_chat_message_create",
                "cord_chat_message_list",
                "cord_chat_message_update",
                "cord_chat_message_delete",
                "cord_chat_reaction_add",
                "cord_chat_reaction_remove",
                "cord_chat_read_set",
                "cord_chat_unread_list",
                "cord_hold_list",
                "cord_hold_approve",
                "cord_hold_refuse",
                "cord_hold_withdraw",
                "cord_hold_update",
                "cord_hold_context_list",
            ]
        );
        assert_eq!(
            methods(CordKindMounts {
                line: false,
                chat: false,
                forum: true,
            }),
            [
                "cord_forum_thread_create",
                "cord_forum_thread_list",
                "cord_forum_post_create",
                "cord_forum_post_list",
                "cord_forum_post_update",
                "cord_forum_post_delete",
                "cord_forum_thread_update",
                "cord_forum_thread_change_list",
                "cord_forum_post_change_list",
                "cord_forum_read_set",
                "cord_forum_read_through",
                "cord_forum_thread_read_through",
                "cord_forum_unread_list",
                "cord_hold_list",
                "cord_hold_approve",
                "cord_hold_refuse",
                "cord_hold_withdraw",
                "cord_hold_update",
                "cord_hold_context_list",
            ]
        );
        assert!(
            methods(CordKindMounts {
                line: false,
                chat: false,
                forum: false,
            })
            .is_empty()
        );
    }
}
