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
//!   behind the chat gate ([`cord_chat_attachment_routes`])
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
//! tables; and each actor's place in a space, in
//! [`cord_read_marker_queries`].

pub mod app;
pub mod cord_actions;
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
