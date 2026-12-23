//! `cord_server`: the cord backend, an API-only server over the fuz Rust
//! spine (`fuz_db`, `fuz_auth`, `fuz_http`, `fuz_realtime`, `fuz_actions`,
//! `fuz_cell`). It serves no static files; the static frontend is served
//! separately.
//!
//! - `/health` — liveness; `/` — a plain-text pointer to it
//! - `/ready` — readiness, a schema-drift probe over `expected_schema.json`
//! - `/api/account/*` — the spine's account surface (status, login, logout,
//!   password, token-gated bootstrap, invite-gated signup)
//! - `/api/rpc` — JSON-RPC over the action registry: the account,
//!   instance-admin, role-grant offer, and cord actions; POST takes any of
//!   them, GET only
//!   side-effect-free reads. The registry also holds the protocol actions,
//!   which work only over `/api/ws`.
//! - `/api/ws` — the realtime WebSocket over the same registry, and the
//!   only transport for the room verbs a cord's lines run on and for the
//!   subscriptions to a cord's pushes
//! - `/api/admin/audit/stream` — the audit log as server-sent events, for
//!   instance admins over a cookie session
//! - `/api/attachments` — with chat, a chat message's files: the upload that
//!   stores one, over a cookie session, and the read that serves one back
//!   behind the chat gate, or, for a post waiting for approval, to its author
//!   and the cord's owners and stewards ([`cord_chat_attachment_routes`])
//!
//! [`app::CordApp`] holds the long-lived handles — the spine's
//! `fuz_actions::server::AppBackend`, the cord sets (every cord's presence
//! set, whatever the kinds), and the mounted space kinds' state (the
//! lines' room registry, and the cord sets chat and the forum publish to);
//! [`router`] carves narrow route states out of it; [`runtime::run_app`]
//! owns the process lifecycle, over the spine's server toolkit
//! (`fuz_actions::server`, whose boot refuses a database not at READ
//! COMMITTED, which the membership serialization relies on).
//!
//! Cords are cells: [`cord_queries`] reads and writes them over the spine's
//! `fuz_cell` tables, [`roles`] declares the cord-scoped membership roles,
//! [`cord_authz`] checks them with exact scope, and [`cord_actions`] exposes
//! the `cord_*` verbs. Membership changes live in [`cord_member_queries`]
//! and [`cord_member_actions`]; a cord's spaces, child cells of the cord's,
//! in [`cord_space_queries`] and [`cord_space_actions`]; invite links, in
//! [`invite`], over cord's own `cord_invite` and `cord_invite_redemption`
//! tables ([`migrations`]); bans, in [`cord_ban_queries`] over `cord_ban`,
//! with their verbs in [`cord_member_actions`]; the space kinds a binary
//! mounts, in [`cord_kinds`]; each cord's presence set, its subscriptions,
//! its online roster's holds, and the removals' eviction behind the spine's
//! publish fence, which keeps a removed member from hearing what's written
//! after, in [`cord_sets`], with whether a member
//! shows on that roster in [`cord_presence_queries`] and
//! [`cord_presence_actions`]; a cord's lines as the spine's rooms, in
//! [`cord_lines`]; the gate every read and write of a kind's space passes,
//! in [`cord_space_gate`], the steps every write to one takes, in
//! [`cord_space_write`], over the counters that number what's written, in
//! [`cord_space_counter_queries`], and what every kind shares of what a member
//! writes: mentions in [`cord_mention_queries`], the reaction palette in
//! [`cord_reactions`], the nonce rule in [`cord_nonce`], and the rules a
//! file follows in [`cord_attachments`]; its chat spaces' messages, in
//! [`cord_chat_queries`] and
//! [`cord_chat_actions`], over the `cord_chat` tables, with the rules for
//! text a member writes in [`cord_text`], and the files they carry in
//! [`cord_chat_attachment_queries`], over the spine's fact store
//! (`fuz_fact`), whose bytes [`cord_chat_attachment_sweep`] erases once no
//! message carries them; its forum spaces' threads and posts, in
//! [`cord_forum_queries`] and [`cord_forum_actions`], over the `cord_forum`
//! tables; each actor's place in a space, in
//! [`cord_read_marker_queries`]; and what they've read of a forum past it, in
//! [`cord_forum_read_queries`]. Whether a member's post waits for an owner's
//! or steward's approval, a cord's and a space's switches and the one policy
//! over them, is [`cord_approval`], their verbs [`cord_approval_actions`];
//! what waits, over the base `cord_hold` tables, [`cord_hold_queries`], and
//! its verbs [`cord_hold_actions`].
//!
//! ## Lock order
//!
//! Every transaction takes the locks it needs in this one order, whatever
//! module it's in, and skips the rest. A new lock states its place here; the
//! module named holds why it's there and what it closes out. All of it rests
//! on READ COMMITTED, so a read after a wait sees what the holder committed.
//!
//! 1. **The cord's scope lock**, shared, holding no row yet: role set,
//!    remove, leave, ban, lifting a ban, and an invite accept
//!    ([`cord_member_queries`]). A cord create takes it inside its grant,
//!    holding only the cord row it just inserted, which no one else can see.
//! 2. **The cord's row**, `FOR NO KEY UPDATE`: those, a space create, and a
//!    change to who sees a space ([`cord_space_queries`]). Each then reads
//!    the caller's role afresh. A cord rename takes it alone, as a flip of
//!    the cord's approval switch does ([`cord_approval`]).
//! 3. **The restricted spaces a role set may close or open**, their rows
//!    `FOR NO KEY UPDATE` in id order, then, for a demotion, their counters
//!    `FOR UPDATE` ([`cord_member_actions`]). They come before the member's
//!    account, where a visibility change takes accounts first; those two
//!    never meet, since both hold the cord's row. A write to the space does
//!    meet it, holding its writer's account and waiting at the counter: that
//!    closes no cycle only because a write locks accounts `FOR KEY SHARE`,
//!    which the revoke's mode doesn't conflict with, so a write never takes
//!    one any stronger.
//! 4. **Accounts** ([`cord_member_queries`], [`invite::queries`],
//!    [`cord_space_write`]). In id order where there are several:
//!    - the member's, `FOR NO KEY UPDATE`, through the spine's grant revoke
//!      (role set, remove, leave, ban), with their grants and offers after
//!      it; a ban takes the account `FOR KEY SHARE` before its first revoke
//!    - a link's minter's, `FOR SHARE` (redeem, a link's revoke, and the
//!      invite sweep, which skips a busy one), or `FOR KEY SHARE` (accept)
//!    - the members a visibility change names, `FOR KEY SHARE`
//!    - the writer's own, `FOR KEY SHARE`, the first lock of every write to a
//!      persisted space, of a read set, and of a presence set
//! 5. **Links**, in id order where there are several.
//! 6. **What a link leads to**: for a redeem, the minter's global `admin`
//!    grant, `FOR SHARE` (a newcomer link's mint takes it too, holding no
//!    link); then the link's redemptions and the spine invites those reserve
//!    ([`invite::redemption_queries`]).
//! 7. **The facts a write's files name**, `FOR KEY SHARE` in hash order
//!    ([`cord_attachments`]), then the accounts its body mentions (a chat
//!    message's create and edit, a forum's thread, reply, and edit), or a
//!    deleted message's or post's author's, `FOR KEY SHARE`
//!    ([`cord_mention_queries`], [`cord_space_write`]).
//! 8. **The space's row**, `FOR NO KEY UPDATE`: a visibility change, and a
//!    space's rename, delete, and approval flip, which take nothing before
//!    it.
//! 9. **The space's counter** ([`cord_space_counter_queries`]): `FOR NO KEY
//!    UPDATE` to take a number from it, as every write to a forum does, `FOR
//!    KEY SHARE` to change a chat message, `FOR UPDATE` to change who sees the
//!    space, and dropped by the space's delete.
//! 10. **The message's row**, `FOR NO KEY UPDATE` ([`cord_chat_queries`]). A
//!     forum's writes lock no post or thread row after the counter, which
//!     each holds alone (a hold's row is the one they take, below): they
//!     write the post's, then its thread's ([`cord_forum_queries`]), a
//!     reply's foreign key key-sharing its parent's (below). A create and an
//!     edit write a post's mention rows after its own row, and a delete drops
//!     them before it.
//!
//!     **A held post's row**, after the message's, and before a forum's post
//!     and thread rows ([`cord_hold_queries`]): a write that waits inserts it,
//!     or changes a held edit's, under the counter and any message's row, and
//!     writes no post; an approval takes it (deletes it) as the last step
//!     before its write writes; a chat delete, and a chat edit written rather
//!     than held, drop the message's held edit under the message's row, and a
//!     forum's delete and written edit drop the post's before they write the
//!     post. In a forum the counter, held `FOR NO KEY UPDATE` by every one of
//!     these, orders them first, so the post's row and the hold's never meet
//!     between two of them. A refusal and the author's own verbs lock it `FOR
//!     UPDATE` holding only their caller's account, and remove, leave, ban, an
//!     accept, and a space's delete drop the rows they reach after everything
//!     else they lock but the publish fence. The attachment sweep's expiry
//!     locks the refused rows it erases holding nothing else, skipping any
//!     locked, and commits before it reads a fact. Each closes no cycle, since
//!     none of these waits on a counter, a message's row, or a post's or
//!     thread's row while holding a hold's.
//! 11. **An actor's own rows**: its read markers, a space's before its threads'
//!     ([`cord_forum_read_queries`]), those in thread order, and each thread's
//!     before the rows of posts read past it; its places on spaces' lists; and
//!     its roster setting, whose `cord_presence` row a presence set takes `FOR
//!     UPDATE` and a hold's read `FOR KEY SHARE`, alone
//!     ([`cord_presence_queries`]).
//! 12. **The cord set's publish fence**, in memory, the last thing remove,
//!     leave, and ban take in their transaction ([`cord_sets`]).
//!
//! An account `FOR KEY SHARE` may also come late: a chat edit takes the
//! accounts of the actors its message's mention rows name, and a chat delete
//! those and the reacting actors', under the message's row
//! ([`cord_chat_queries`] §Locks); a forum's edit and delete take those its
//! post's mention rows name under the counter, before they take a change
//! number ([`cord_forum_queries`] §Locks); opening a chat or forum space takes
//! the members it lets in under the counter; and a foreign
//! key takes one wherever a row names an account or an actor. It closes no
//! cycle, since that mode meets only a purge's `FOR UPDATE`, a purge takes its
//! accounts before anything it writes, and it never writes a cord's row, a
//! space's, a counter, or a thread's. The messages and posts a purge writes are
//! its actors' own and ones they deleted: an edit or a delete took the author's
//! account first, and a chat delete stops before these locks at a message
//! already deleted, as a forum's writes do before writing a deleted post. The
//! mention rows a purge deletes are its actors': a write that inserts them
//! holds their accounts, and an edit or a delete that drops them locks those
//! accounts first, since one name mentions every live actor of its account who
//! sees the space, and the drop and a purge's cascade would take that account's
//! rows in orders of their own. A reply's foreign key to its parent waits out a
//! purge of the parent's author, or makes it wait, holding nothing a purge
//! takes. A lock of any stronger mode on an account keeps its place.
//!
//! **The approval switches** are read plainly under the counter, by every
//! write that may wait ([`cord_space_write`] §Approval), and a flip never
//! takes a counter: the cord's takes step 2, a space's step 8. So a write
//! holding the counter while a flip commits goes by the switches it read,
//! and a flip waits on no write. What a flip changes is only who waits from
//! then on; nothing it does waits on, or frees, a post already held.
//!
//! The attachment sweep stands apart: it waits on no writer of a fact
//! ([`cord_chat_attachment_sweep`]). What the spine's own writers take on an
//! account, and the order a purge works in, is `fuz_auth::account_queries`'
//! contract.

pub mod app;
pub mod cord_account_lock;
pub mod cord_actions;
pub mod cord_approval;
pub mod cord_approval_actions;
pub mod cord_attachments;
pub mod cord_authz;
pub mod cord_ban_queries;
pub mod cord_chat_actions;
pub mod cord_chat_attachment_queries;
pub mod cord_chat_attachment_routes;
pub mod cord_chat_attachment_sweep;
pub mod cord_chat_queries;
pub mod cord_forum_actions;
pub mod cord_forum_queries;
pub mod cord_forum_read_queries;
pub mod cord_hold_actions;
pub mod cord_hold_queries;
pub mod cord_kinds;
pub mod cord_lines;
pub mod cord_member_actions;
pub mod cord_member_queries;
pub mod cord_mention_queries;
pub mod cord_nonce;
pub mod cord_presence_actions;
pub mod cord_presence_queries;
pub mod cord_queries;
pub mod cord_reactions;
pub mod cord_read_marker_queries;
pub mod cord_sets;
pub mod cord_space_actions;
pub mod cord_space_counter_queries;
pub mod cord_space_gate;
pub mod cord_space_queries;
pub mod cord_space_write;
pub mod cord_text;
pub mod cord_text_word_chars;
pub mod invite;
pub mod migrations;
pub mod roles;
pub mod router;
pub mod runtime;
