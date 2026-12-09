# cord

> Cord is a self-hosted place for your people: a family, a friend group, a
> club, a team. Voice, video, and screenshare rooms, live chat, and forums,
> with your Bluesky and ActivityPub feeds and the RSS, Atom, and JSON Feed
> sources you follow, in one instance you run yourself.

**Status: early.** The design is settled and implementation is underway: a
SvelteKit static frontend over `cordd`, an API-only Rust server on the fuz
spine, with accounts, cords, their members, and invite links (including ones
that bring someone new onto the instance), and a cord's spaces (each a line or
a chat, by kind), which its owners and stewards add, rename, and delete, shown
in the rail and as tabs. Voice, camera, and screenshare on a line work:
members join a line from its page, talk, turn their cameras on (each a tile on
the line's page), and share a screen (on a stage above the tiles, with its
sound), browser to browser over WebRTC (a full mesh, over the STUN and TURN
servers the operator configures; with none, browsers connect only where they
reach each other directly, as on one network); the rail shows how many are on
each line of the cord you're on, and a call bar keeps the call as you move
around. Text on a line works too: whoever's on it can write to the others, and
react to what's said, relayed by the server without storing it, each person's
copy gone when they leave. Chat spaces work: a cord's members write to one and
read back through its messages, kept in order, earlier ones loading as they
scroll up, and new ones arriving as they're written: each tab hears every cord
in its rail, catching up on what it missed when it reconnects. Members edit
and delete their own messages, and owners and stewards remove others' by the
same tiers as removing a member; a deleted message keeps its place, saying
only whether its author took it down. An `@username` in a message mentions
that member: the name is marked in the log, a message mentioning you is marked
beside it, the rail counts what's unread with an `@` while some of it mentions
you, and typing an `@` offers the cord's members to pick from. Members react
to messages from a small fixed set of emoji, each reaction showing who it's
from. Don't describe planned features as working.

## Vocabulary and voice

- **Kinds**: a **cord** is the group ("join our cord"); it holds
  **spaces**, each with a kind and one or more views. A **line** is a live
  room (voice, video, screenshare, ephemeral text, no history; members join
  silent and each of mic, camera, and screen stays off until they turn it
  on). **chat** is persisted messages with unread markers. A **forum** holds
  threads with nested comments and reactions (a forum topic is a
  **thread**; sort order is a view choice). A **feed** is a source the
  cord pins (a Bluesky or ActivityPub feed, list, or account, or an RSS,
  Atom, or JSON Feed source), shown as a list of posts that each open
  into their thread, or as a timeline.
- **Who it's for**: your people, the ones you already know and chose,
  not strangers or an audience. The tagline is "plug unplug".
- **Views**: two switchable desktop layouts (sidebar plus main, column
  dashboard) and a phone single column, all over the same spaces.
- **Accounts**: the instance's own (operator-gated signup, cookie
  sessions); each cord is invite-gated, with three fixed roles (owner,
  steward, member); a space is visible to all members or a listed subset. A
  member may connect a Bluesky (or other atproto PDS) account or an
  ActivityPub account for personal feed columns and posting, linked to
  their account, never a way to log in. Members control their own presence
  visibility, and the instance is honest about what it can see.
- **Backend**: the API-only server, this frontend served by nginx,
  Postgres, and, for calls beyond one network, STUN and TURN servers
  (coturn) the operator runs (full mesh). The live room is built first;
  persisted spaces layer on it.
- **Self-hosting**: one instance hosts several cords; deployed by zap,
  with docker compose planned. Not federation, not a hosted service, not
  engagement-driven: never streaks, scores, or reputation, and no push
  notifications yet.

Voice for user-facing copy: describe Cord by what it is, never by contrast
with other products. Warm, low-key, unhurried. For coding conventions, see
Skill(fuz-stack).

## Layout

- `src/routes/` — SvelteKit routes (see Frontend)
- `src/lib/` — `cord_action_specs.ts` (the cord wire's TS twin),
  `cord_roles.ts` (the roles and member rules' twin), `cord_text.ts` (the
  rules for text a member writes, a line's and a chat message's, and
  their twin; `cord_text_word_chars.ts` holds the letters, marks, and
  digits its mentions read), `action_specs.ts` and the generated `action_*` and
  `frontend_action_types` modules; `ui/` holds `rpc.ts`,
  `cord_socket.svelte.ts` (the signed-in account's WebSocket),
  `cord_call_state.svelte.ts` (the call state: the line you're on and the
  lines watched), `cord_line_wire.ts` (what a call reads and writes on the
  wire: the slots, the member state, the text envelope, and a join's ICE
  servers, and the mesh over them), `cord_text_draft.svelte.ts` (a text
  form's draft, a line's, a chat space's, and a chat message's edit, and
  the shape their sends answer in), `cord_chat_state.svelte.ts` (an open
  chat space's messages, sending, editing and deleting, the pushed ones
  merged in, and what its reader has seen),
  `cord_subscriptions_state.svelte.ts` (the cords the tab hears live, the
  rail's, on the socket's current connection, and the routing of their
  pushes), `cord_chat_read_state.svelte.ts` (the reader's place in each
  chat space of the rail's cords, and what's left to read there),
  `cord_page_visibility.svelte.ts` (whether the page is visible),
  `cord_message_log.ts` (how a message log keeps the reader's place),
  `cord_reactions.ts` (the palette's names in words, a reaction's
  accessible name, and the stand-in words a log names an unknown
  author or reactor with, a chat message's and a line text's alike),
  `cord_mention_picker.ts` (the mention picker's rules: where an `@`
  being typed opens it, the members offered, and the text once one is
  picked), `keyboard.ts` (`is_key_composing`, the keys an input method
  holds), `cord_errors.ts` (refusal reasons to words, the socket's and the room
  verbs' included, a call's or a watch's end, and a line text's and a chat
  message's refusals),
  `route_params.ts`, `double_click.ts`, the `*_state.svelte.ts` classes,
  and the components (`CordNav`, the rail; `Tabs` and `Tab`, the route
  tabs, a cord's space tabs among them, which `CordSpaceTabStrip`
  renders; `CordNameForm`, for cord and space names; `CordMembers`,
  `CordFormerMembers`, `CordBans`, `CordInvites`, `CordInviteForm`,
  `CordNewcomerForm`; `CordLineSpace` and `CordChatSpace`, each kind's
  part of a space's page; `CordMessageLog` and `CordMessageForm`, the
  log and the form a line's text and a chat space share, and
  `CordMentionPicker`, the members a chat form offers for an `@`;
  `CordReactionChips` and `CordReactionPalette`, a message's reactions
  and the palette to add one, which a chat message and a line's text
  share;
  `CordCallControls`, the mic, camera, share, and leave buttons the call
  bar and the line's page share, `CordLineMember`, a row of the line's
  page, `CordLineTile`, a camera on it, `CordLineStage`, the peers'
  shared screens on it, and `CordLineText`, the call's text and its
  form, in the line's words; `MediaCheck` and its `Media*` parts, the
  a/v check, over fuz_ui's browser media: `LocalMedia` for the mic,
  camera, and screen, `MediaDevicesState`, and `create_audio_output` for
  the chosen output)
- `src/test/` — vitest tests; `cross_backend/` holds the end-to-end suites
- `crates/cord_server/` — the server library and `cordd`, plus the
  `/ready` fixtures (`expected_schema.json`, the base chain's column map,
  and an `expected_schema.<namespace>.json` fragment per space kind with
  tables of its own); `tests/` holds the database suites
- `crates/testing_cord_server/` — the test-only `testing_cordd`, whose
  `CORD_TESTING_KINDS` mounts fewer kinds
- `crates/xtask/` — `cargo xtask check-release`
- `.env.development.example` — the server's local env, copied to the
  gitignored `.env.development`
- `zap.ts`, the `package.json` zap scripts, `.env.production.example`,
  `DEPLOY.md` — the zap deploy (see Deploying)
- `src/routes/logos.ts` (`logo_cord`), `static/logo.svg`, `static/favicon.png`
  — the logo: two socket faces, a plug reaching toward each, and one looped
  cord, in teal; the three are one drawing, changed together
- `src/env.ts` (`PUBLIC_CORD_SITE`), `src/hooks.ts` (its `reroute`),
  `src/lib/cord_site.ts` — the static site (see The static site)

`cord_server`'s modules (each module doc holds the detail):

- `main.rs` (`cordd`, `cordd db-status`; the strict command line — anything
  else exits `2`), `runtime.rs` (`run_app`, `RunAppOptions` with the space
  kinds mounted, the env — the spine's `BaseServerEnv` with
  `CORD_TRUSTED_PROXIES` — and `extra_upkeep`: the invite sweep, run with the
  spine's auth cleanup beside the server and joined on shutdown; the auth
  cleanup closes the sockets and audit streams of each expired session it
  deletes), over the spine's server toolkit (`fuz_actions::server`: signals,
  the READ COMMITTED boot check before migrations, the shutdown close — a
  1001 to every live WebSocket and the end of every audit stream — and
  drain), `app.rs` (`CordApp`, the composition root over the spine's
  `AppBackend`)
- `router.rs` — the routes, the `fuz_http::compose_stack` groups (one
  `api` group and the fallback, both capped at 1 MiB and origin-checked, so
  every path refuses a foreign `Origin` and answers a declared over-cap body
  with `413` first), the spec (`cord_backend_spec`: the migration chain,
  the base one and each mounted kind's namespace, and what `/ready`
  expects, the base fixture merged with each mounted kind's fragment),
  action registry, and the `__Host-cord_session` cookie
- `roles.rs`, `cord_authz.rs` — the cord roles; the exact-scope predicates
  and member rules (pure)
- `cord_queries.rs`, `cord_actions.rs` — cords, and the helpers the other
  action modules share (audit, the fresh manager-role gate)
- `cord_member_queries.rs`, `cord_member_actions.rs` — membership, the
  live-grant SQL builders, the cord lock, and the ban verbs
- `cord_ban_queries.rs` — the `cord_ban` table
- `cord_space_queries.rs`, `cord_space_actions.rs` — a cord's spaces and
  their cap, and the kinds' mount set (`CordKindMounts`)
- `cord_chat_queries.rs`, `cord_chat_actions.rs` — chat spaces' messages,
  their reactions, and read state, the gate pair every chat read and write
  passes, and `CordChat`, the chat kind's state on `CordKinds`
- `cord_read_marker_queries.rs` — the `cord_read_marker` table, each
  actor's place in each space
- `cord_text.rs` — the rules for text a member writes (trim, length,
  blank, and the `@username` tokenizer), the TS `cord_text.ts`'s twin;
  `cord_text_word_chars.rs`, the Unicode letters, marks, and digits a
  username can't sit beside, the TS `cord_text_word_chars.ts`'s twin
- `cord_kinds.rs` — `CordKinds`, the mounted kinds' state on `CordApp`,
  their own verbs, and the hooks the member and space verbs call after
  commit
- `cord_rooms.rs` — `CordRooms` on `CordApp`, every cord's push room
  whatever the kinds: the registry, the subscription verbs, the publish,
  and the cord guard the removals hold through their eviction
- `cord_lines.rs` — the lines as the spine's rooms: `CordLines` (the room
  registry and limiter, on `CordKinds` when lines are mounted, and the ICE
  servers its joins answer), the room verbs with join and watch
  session-only, the authorizer, and the evictions
- `invite/` — `queries.rs` (links), `redemption_queries.rs` (newcomer
  redemptions), `sweep.rs` (the invite sweep), `actions.rs` (the verbs)
- `migrations.rs` — the `cord` namespace, the kinds' own (`cord_chat`), and
  their column projections

## Invariants

The load-bearing rules. Each module named holds the full reasoning.

- **Cords are cells.** A cord is a spine cell with `kind = "cord"`: a
  private root, its name in `data`, `created_by = NULL` so the spine's
  owner branch admits no one and role grants are the only authority (the
  creator is in the `cord_create` audit event). Three role-shaped
  `cell_grant` rows are stamped on it at creation, one per role, never one
  per member; they make the spine agree on **viewing** only.
  `can_edit_cell` treats a null-owner cell as admin-only, so cord cells
  change only through Cord's verbs, and nothing may rely on the spine's
  cell edit paths for them. The generic `fuz_cell_actions` verbs aren't
  mounted. (`cord_queries.rs`)
- **Membership** is spine role grants (`cord_owner`, `cord_steward`,
  `cord_member`) scoped to the cord (`scope_kind: "cord"`). `roles.rs`
  declares that scope kind, whose scopes are live cord cells
  (`CellScopeExists` over `CORD_CELL_KIND`), applies each role only at
  it, and registers them with no grant paths, so the spine's role UI,
  `role_grant_assign`, and offers refuse them; only Cord's verbs confer
  them, through `query_cord_role_grant_create`. One role per (actor, cord),
  kept by Cord (the spine's index is per actor, role, and scope): a role
  change revokes and grants within one transaction, and accept never adds a
  grant beside an existing role. (`cord_authz.rs`, `cord_member_queries.rs`)
- **Exact-scope authz for cord roles.** A scope-blind role check would let
  one cord's owner pass for every cord. Use the predicates in
  `cord_authz.rs`. An instance admin is `has_scoped_role(ROLE_ADMIN, None)`,
  a global grant, which the dispatcher's role gate also requires. Instance
  admins create cords and see the ops list but get no implicit access. Every
  verb that names a cord answers `cord_not_found` to anyone outside it, the
  same as a missing cord (the IDOR mask).
- **No scoped builtin roles.** `admin` and `keeper` are only granted
  globally; the spine refuses a scoped one on every grant path, ahead of
  the offer gate (the spine's `AdminOfferAuthorize`, which requires a
  global admin).
- **Spaces are cells too.** A space is a cell with `kind = "space"`, a
  private child of the cord's cell (`parent_id` and `root_id` the cord),
  `created_by = NULL`, its own kind and name in `data` (`kind` a closed
  set: `line` and `chat`). A space names no actor, as its cord doesn't:
  `updated_by` stays `NULL` through rename and delete, and the audit
  events are the record, so no purge reaches the row. The cord's three
  role-shaped grants are stamped on it, scoped to the cord; per-space
  visibility will narrow the member one. Owners and stewards create, rename,
  and delete; members list. A space is always named with its cord, and one
  that isn't a live space of that cord is `cord_space_not_found`, but only
  after the IDOR mask. Space names share the cord name rules and
  validator, with their own length. (`cord_space_queries.rs`)
- **Kinds mount at runtime.** A binary names the space kinds it mounts
  (`RunAppOptions.kinds`, a `CordKindMounts` with a field per kind;
  `cordd` mounts every kind, and `testing_cordd` every kind unless
  `CORD_TESTING_KINDS` names fewer), and `CordApp` holds each
  mounted kind's state in `CordKinds`, none for a kind left out. A kind's
  own verbs mount with it. The member, invite, and space verbs name no kind:
  they call `CordKinds`' hooks (in their transaction, a space created or
  deleted and a member joined by accept; after commit, members left a cord and
  a space deleted), which reach only the mounted kinds. On the wire an
  unmounted kind is a kind that doesn't exist: create refuses it as unknown,
  and a space of it is left out of the list and is `cord_space_not_found` to
  the verbs that name it, after the IDOR mask.
  Its rows stay, and still count toward `CORD_SPACE_COUNT_MAX`, so
  mounting it again never finds a cord over the cap. A frontend names its
  mounts in code too, the same set as its server's (`CordKindMounts` in
  `cord_action_specs.ts`, a flag per `CordSpaceKind`; cord's root layout
  names `CORD_KIND_MOUNTS_ALL`), and passes them to `create_cord_rpc`,
  which registers `to_cord_action_specs(mounts)`: every spec less each
  unmounted kind's own (`cord_kind_action_specs`: a line's room verbs and
  the room notifications only lines send, chat's verbs,
  `cord_chat_event`, and `cord_chat_reaction_event`; `room_watch_ended` stays,
  since a cord room's watch ends that way too), while the generated typed
  surface stays the full list. The handle carries them as `CordRpc.mounts`.
  `CordSpacesState` keeps only mounted kinds' spaces, so a space of
  another kind is no space to the rail, the tabs, and the space page (its
  not-found view), even from a server that mounts more; the overview
  offers the kinds both mounted and shown here (`cord_space_addable_kinds`,
  passed to the add form), and no form when there are none. Without lines
  the root layout makes no `CordCallState` (`cord_call_state_context` is
  unset) and passes no room handlers, so the rail has no call bar and watches
  nothing. (`cord_kinds.rs`, `cord_space_queries.rs`, `action_specs.ts`,
  `ui/rpc.ts`, `ui/cord_spaces_state.svelte.ts`)
- **Chat spaces.** A chat space is a space of kind `chat` with a counter
  row in `cord_chat_space`, made in the transaction that creates the space
  (`CordKinds::create_space_rows`, the in-transaction hook the space
  create calls); its messages are `cord_chat_message` rows, each with its
  place in the space, `seq`, taken from the counter with an `UPDATE …
  RETURNING`, so `seq` follows commit order, strictly increasing and with
  no gap a committed message leaves. Reads page by `seq`, never by
  `created_at` (a transaction's start, which can sort a later commit
  earlier). Every chat read and write goes through one of a gate pair over
  one membership read (a live member of the cord, read afresh):
  `query_cord_chat_space_for_member`, then a live chat space of that cord,
  for a verb naming a space, and `query_cord_chat_spaces_for_member`, the
  cord's live chat spaces, for one reading across them; per-space
  visibility will narrow the pair there and only there. Outside the cord
  is `cord_not_found` (the IDOR mask), and a missing, deleted, other cord's,
  or other kind's space is `cord_space_not_found` after it. A message's
  `author_id` is the actor who wrote it, nulled by a purge, which keeps the
  message. Its author edits it (`cord_chat_message_update`; nobody else,
  and a purged author's stays as written), the body it replaced kept in
  `cord_chat_revision`, which no verb reads yet. The author deletes it, and
  so does an owner or steward by `CordRole::can_remove`'s tiers against
  the author's role now, or, once the author is no longer a live member,
  their newest cord grant's role, as a ban judges a former member; any
  owner or steward deletes a purged author's (`cord_chat_message_delete`).
  Authorship is the actor's: a delete through another actor of the author's
  account is a moderated one. A delete empties the body (held by a CHECK),
  drops the message's revisions, and records `deleted_by_author`, the only
  word on the wire of who took it down; the row stays, a tombstone in its
  `seq`. Each edit and the delete bump the
  message's `revision`, so a reader keeps the higher of two copies whatever
  order they arrive in; an edit to the body it has, or a repeated delete by
  someone who may delete the message, writes, bumps, publishes, and audits
  nothing, and anyone else's delete of a tombstone is refused as for a live
  message. An edit of a deleted message is `cord_chat_message_not_found`,
  ahead of whose it is, as is a message the named space doesn't hold. Messages
  and edits aren't audited; a delete by someone other than the author is
  (`cord_chat_message_delete`, ids only, never the body). A body follows
  `cord_text`'s rules (trimmed, not blank, at most `CORD_CHAT_MESSAGE_MAX`
  code points), and the dispatcher refuses U+0000 anywhere in params
  first (`params_nul`). Each message carries its author's client's
  `nonce` (1 to `CORD_CHAT_MESSAGE_NONCE_LENGTH_MAX` ASCII letters, digits,
  `-`, and `_`; on the wire to everyone), unique per (space, author): a
  create repeating its author's nonce in a space answers the message it
  first wrote, whatever its body, writing nothing, taking no `seq`, and
  publishing nothing; the lookup runs under the counter's lock, so a
  concurrent repeat waits for the first to commit and finds it. A purge's
  null author never collides, and a repeat of a since-deleted message's
  nonce answers its tombstone. **Mentions**: a body's `@username`s
  (`cord_text`'s tokenizer, twinned, its `MENTION_CASES` replayed on both
  sides; a name glued to a Unicode letter, mark, or digit on either side,
  followed by an `@`, or after a `/` is none, so `@josé`, `café@ada.com`,
  `@ada@mastodon.social`, and a profile link mention no one) are resolved by
  the server as the message is written, against the cord's live members
  then: a name reaches every live actor of its account in the cord; an
  unknown, former, purged, or soft-deleted one reaches no one and never
  refuses the message; the author's own account is never mentioned (the
  person, not the actor); past `CORD_CHAT_MESSAGE_MENTION_MAX` actors in the
  body's order the rest reach no one. They're stored as `cord_chat_mention`
  rows (`seq` repeated, so a reader's count is an index scan) and answered
  as the message's `mentions` (sorted actor ids, output only); the body
  stays plain text. An edit resolves afresh and replaces the rows (the same
  body and mentions is no change; the same body reaching a different set,
  someone joined or gone since, is one), a delete drops them, and a purge of
  a mentioned actor takes theirs. A created, edited, or deleted message is
  published, once it commits, to its cord's push room as `cord_chat_event`
  (`{cord_id, space_id, message}`, the message as the list answers it),
  reaching every subscribed socket of the cord, its author's included
  (§Invariants, the cord rooms). The chat verbs and the event mount with the
  kind. A space delete drops a chat space's counter in its transaction
  (`CordKinds::delete_space_rows`), so a deleted chat space keeps its messages
  but loses its counter, and no message commits into it, or changes in it,
  after the delete. **Reactions**: any live member reacts to a live message
  with one of `CORD_CHAT_REACTION_EMOJIS`, a fixed palette twinned in
  `cord_chat_queries.rs` and `cord_action_specs.ts` (each emoji's exact
  string, the heart's variation selector included; anything else refused
  at params, reasonless, by both sides' picklist), and takes it back
  (`cord_chat_reaction_add`, `cord_chat_reaction_remove`): one
  `cord_chat_reaction` row per message, actor, and emoji, in chat's own
  namespace. Each change bumps the message's `reaction_revision`, apart
  from `revision` (an edit never touches it), so a reader keeps the higher
  of two snapshots; adding a reaction the actor has, or removing one they
  don't, writes, bumps, and publishes nothing and answers the set as it
  stands. A deleted message is `cord_chat_message_not_found` to both
  verbs. Every message answered or pushed carries `reactions` (each
  palette emoji with a reactor, in the palette's order, its `actor_ids`
  in the order they reacted, then id; `[]` on a tombstone) and
  `reaction_revision`. A delete drops the message's reactions in its
  transaction and bumps `reaction_revision` when it dropped any, so a late
  snapshot can't bring them back; a purge of a reactor cascades their rows
  without a bump (no message changes; a reader keeps the purged actor's
  chip until its next page or change of that message, which names them a
  deleted account); a removed or banned member's reactions stay, as their
  messages do. A change publishes, once it commits, `cord_chat_reaction_event`
  (`{cord_id, space_id, message_id, seq, reaction_revision, reactions}`,
  the message's whole set, so it's idempotent and order-free) through the
  cord's push room under the cord guard, as `cord_chat_event` is. Reactions
  aren't audited and never touch read state or counts. **Read state**: each
  actor's place in a chat space is a `cord_read_marker` row (the base `cord`
  namespace, a table the persisted kinds share), the `seq` read through,
  private to the actor (no read receipts). `cord_chat_read_set` only moves it
  forward, and never past the counter's `last_seq`, so a client can't mark
  unwritten messages read; `cord_chat_unread_list` answers each live chat
  space's `last_seq`, the marker (`0` with none), and the messages past it
  that another actor than the reader wrote and nobody deleted, counted up to
  `CORD_CHAT_UNREAD_COUNT_MAX`, and of those the ones mentioning the reader
  (`mentions`, under the same cap and clamped to `unread`, since it's read
  in a statement of its own; a mention an edit adds counts only past the
  marker). A joiner starts at the newest message: an
  invite accept that grants a role sets the joiner's marker in each live
  chat space to its `last_seq` in its transaction
  (`CordKinds::member_joined_rows`, the forward-only upsert, so a returning
  former member is moved forward), and a space created later starts them
  at `0`; messages committing while the accept runs may land past the
  marker, unread, which they are to the joiner. Accept is the only verb
  that makes someone a member who held no role (cord create grants its
  owner on a cord with no spaces; a role set changes a member's role). A
  space delete, leave, remove, and ban keep the markers, which only a live
  member of a live space reads; a purge takes them with the actor.
  Markers aren't audited. (`cord_chat_queries.rs`, `cord_chat_actions.rs`,
  `cord_read_marker_queries.rs`, `cord_text.rs`)
- **The cord rooms.** Every binary mounts `CordRooms` on `CordApp`, beside
  the kinds: one non-exclusive room registry, a room per cord, keyed by the
  cord's id in the wire's lowercase hyphenated form, each watch admitted
  under the cord as its scope (`cord_room_scope`, the lines' scope too, so a
  scope eviction reaches both). A socket enters a cord's room with
  `cord_subscribe` (`{cord_ids}`, at most `CORD_SUBSCRIBE_CORD_IDS_MAX`,
  deduplicated), which holds a watch per cord, so it hears what the server
  publishes there and no member sees it; a connection holds at most
  `CORD_SUBSCRIPTION_MAX` (a subscribe they can't all take answers the
  spine's `room_watch_limit` and admits none of its cords). It runs the
  spine's batch watch flow (`watch_rooms`): it reserves a watch per cord,
  reads which of them the caller is a live member of (a live grant on a live
  actor and account, of a live cord) in one query inside the reserve window
  (`CordRoomsAuthorize`), admits those all or none, and drops the rest,
  answering the cords subscribed; any other is simply absent (the IDOR
  mask). `cord_unsubscribe` ends this connection's watches. Remove, leave,
  and ban end the removed actors' watches of the cord, telling each
  `room_watch_ended`. **The cord guard** makes the audience exact: the
  registry orders a publish against an eviction call, not against commits,
  so each cord has an in-process read-write lock. A removal acquires the
  cord's for writing last in its transaction, after every database lock it
  takes (`CordRooms::queue_members_left`, the one hook the member verbs
  call, which also calls the kinds'), and moves it into its post-commit
  effect, which evicts and only then drops it. The effect is a revocation
  (the spine's `push_revocation`), so a failed commit step, which may have
  landed the removal, runs it too; a rollback drops the effect and the
  guard, evicting nothing. Evicting for a removal that didn't land ends the
  member's subscription as a removal would: the client drops the cord from
  the rail and doesn't resubscribe, and the cord comes back on reload or on
  the home page. That is rare and recoverable, where missing one that landed
  would leak the cord's messages. Every publish takes the cord's guard for
  reading around the registry's non-blocking publish alone, after its own
  commit. So a message that commits after a removal publishes after its
  eviction. The guard orders cord's own removal verbs only: an account
  soft-delete or purge (the spine's) closes the account's sockets after its
  commit, without it, so a message that commits between the two can still
  reach them; that is residual, as for the lines. The guard is one
  process's, as the rooms are. Per-space visibility will make a cord-wide
  publish too broad (a filtered publish or per-space rooms then).
  (`cord_rooms.rs`, `cord_member_actions.rs`, `cord_chat_actions.rs`)
- **Lines are rooms.** A binary that mounts lines mounts the spine's room
  verbs (`fuz_actions::room`, WebSocket-only) over one exclusive registry: a
  member sits on one line across the instance, the newest join winning, and
  a line seats at most `CORD_LINE_MEMBER_MAX`, the voice mesh's size. A
  line's room key is its space id in the wire's lowercase hyphenated form
  and no other, so a space is one room. A line's membership is checked at
  join and watch: the authorizer admits a live member (a live grant on a
  live actor and account) of a live cord into a live line of that cord,
  under the cord as the room scope, reading the database inside the
  registry's reserve window, never the request's grants; anything else is
  `room_not_found`, as a missing room is (the IDOR mask). It checks the
  cord's own liveness, which the space verbs don't. Join and watch take a
  cookie session only (§Verbs), the spine's `admit_credentials` gate. Seats
  and watches are evicted after commit, and after a failed commit step,
  which may have landed the change (the spine's `queue_room_evict`, a
  revocation), from each verb's `post_commit_effects` through the kinds'
  hooks: remove, leave, and ban (every actor of the account it takes out)
  evict the actor's seats, joins in flight, and watches under the cord's
  scope, and a space delete closes the space's room; a role change evicts no
  one. Evicting for a change that didn't land ends the member's call or
  watch as a removal would (the client doesn't rejoin, and says why); they
  join again by hand, and the authorizer reads afresh. That is rare and
  recoverable, where missing one that landed would leak the line. Rooms live
  in memory, so a restart empties every line. Every admitted join answers
  the ICE servers as its `extra` (`{ice_servers: [...]}`, the spine's
  `IceEnv::join_extra`, an empty list when none are configured), with a TURN
  credential minted for the seat (username `<expiry>:<member_id>`, so the
  relay's logs name no account); the client's mesh reads them on each seat
  (`parse_cord_ice_servers`), so a rejoin gets fresh credentials.
  (`cord_lines.rs`, `cord_space_queries.rs`, `ui/cord_call_state.svelte.ts`,
  `ui/cord_line_wire.ts`)
- **Serialization.** Every membership change (role set, remove, leave, ban,
  lifting a ban, accept) takes the cord's scope lock shared (the spine's
  `query_scope_lock_shared`, keyed by the cord id), holding no row, then
  locks the cord's cell row, then re-reads membership and applies the rules
  to that read, never the request's snapshot; this relies on READ COMMITTED,
  which `cordd` checks at boot, refusing to serve (exit `2`) when
  `default_transaction_isolation` is anything else. The other managing
  writes (rename, invite create and revoke) take no cord lock and read the
  caller's role afresh inside the transaction; minting a newcomer link also
  re-reads the caller's global `admin` grant, under a share lock. The scope
  lock comes first because a cord teardown (not yet built) would take it
  exclusive and revoke the cord's grants before touching its row; cord
  create needs none, granting on a row its own transaction inserted. Accept
  locks the cord, then the link's minter's account, then the link, then the
  redemption; redeem locks the minter's account, then the link, then,
  releasing reservations past their hold, their spine invites, and no cord.
  Revoke must not take the cord lock after the link's; it share-locks the
  minter's account before the link, as redeem does. The minter's account
  comes before the link because a purge holds it, then deletes the minter's
  unclaimed invites and nulls the link's `created_by`; the minter is found
  by an unlocked read of the link and re-checked under the lock. Accept
  takes it `FOR KEY SHARE`, the weakest lock that conflicts with the purge's
  `FOR UPDATE`, so a login, a revoke, or a member verb of another cord
  doesn't wait behind an accept, and after the cord (a purge holds every
  instance admin's account, so a member verb can wait on it holding the
  cord). Holding the cord while waiting on an account is safe because a
  purge never writes a cord's row: a cord cell names no actor (`created_by`
  and `updated_by` stay `NULL`; the audit events are the record of who
  created or renamed it). A newcomer's accept claims their signup invite
  before its grant names their actor, so a purge of the newcomer is waited
  out, not deadlocked, and the accept then fails; the redemption's
  `accepted_by` is a record with no foreign key, so a purge never writes it.
  Redeem takes the minter's account `FOR SHARE`, and a new reservation then
  share-locks the minter's global `admin` grant (account before grant, the
  last-admin guard's order). Remove, leave, and a demotion to member end the
  member's links after their grant revoke: the cord, then the member's
  account (the spine's revoke takes it `FOR NO KEY UPDATE`), then the links
  in id order, the order accept and redeem meet them in. A ban takes the
  target's account `FOR KEY SHARE` once it has resolved it, before any
  revoke, so a purge of the account is waited out rather than met
  mid-cascade, then revokes and ends links as remove does. Every sweep pass
  (end, expiry, hold) takes the minter's account `FOR SHARE` and then the
  link, both with `SKIP LOCKED`, so it skips a purge, a soft-delete, or a
  member verb holding that account, or a busy link, rather than waiting on
  or interleaving with it; a soft-delete or purge voids the minter's
  unclaimed spine invites, which a revoke or a pass releases. Space create
  takes the cord lock alone, then reads the role and counts live spaces
  against `CORD_SPACE_COUNT_MAX`, so the cap is exact; space rename and
  delete take no cord lock, read the role afresh, and lock only the space's
  row. A chat message create takes no cord lock and adds no edge: it takes
  the author's account `FOR KEY SHARE` first (so a purge of the author is
  waited out, or waits, and never meets the insert midway), then reads the
  gate, then locks the space's counter row (`FOR NO KEY UPDATE`, before
  its nonce's lookup and its bump), which only creates and a space
  delete lock (the delete after the space's row, which the insert's
  foreign-key key share doesn't wait on): a create at the counter first
  lands before the delete, and one after it finds no counter and is
  `cord_space_not_found`. A message edit or delete takes the caller's
  account `FOR KEY SHARE` first too, then reads the gate (which answers
  the caller's role, read afresh), then the counter `FOR KEY SHARE` (no
  conflict with a create's lock, but a space delete's drop of the row
  waits on it, and one that commits first leaves no counter:
  `cord_space_not_found`), then the message's row `FOR NO KEY UPDATE` by
  its id and space, and applies the rules to the locked row; a reaction
  takes the same locks, then inserts or deletes only its own actor's
  reaction row and bumps the message, so a purge of the reactor meets it at
  the account and one of the author at the message's row, and no edge is
  added. A delete drops rows from two tables a purge's cascade deletes from
  too (a message's mentions and reactions, and the author may have
  reacted), so it locks more accounts `FOR KEY SHARE` to never meet a
  purge there midway: the author's, read unlocked after the gate and locked
  before the counter, and, holding the message's row, every account with a
  mention or reaction row on the message, in id order, before dropping
  either (under the row lock those rows only shrink). A moderated
  delete reads the author's role (live, else their newest grant's) unlocked,
  as the other managing writes read roles without the cord lock; a role
  change committing after the read serializes as the delete first. A
  purge of the author meets an author's own change and a moderator's delete
  alike at the author's account (one waits the other out), the delete then
  reading the author nulled, a purged author's message, or making the purge
  wait for it. No edge is added. A body naming
  anyone adds a step after the gate, before the counter, on a create and an
  edit: the cord's live members among the names (the author's own account
  left out) read unlocked, the accounts of the first
  `CORD_CHAT_MESSAGE_MENTION_MAX` of them, and only those, locked `FOR KEY
  SHARE` in account-id order, then those actors read again under the
  locks, so one who left or was purged meanwhile drops; no one outside the
  cord is locked. A purge of a mentioned member is waited out (the mention
  then dropped) or waits for the write, its cascade then taking the new
  row. `FOR KEY SHARE` meets only a purge (a revoke and the last-admin
  guard take `FOR NO KEY UPDATE`, a ban `FOR KEY SHARE`), the step comes
  before the counter, and a purge holding a named account needs nothing the
  write holds by then; an edit or delete replacing a message's mention rows
  meets a purge's cascade only at those rows, neither waiting on anything
  else of the other. No edge is added. A membership change that commits after a
  create's gate read doesn't stop its message; the two serialize as the
  message first, and the cord guard then holds its publish until the
  change's eviction has run. The cord guard (§The cord rooms) comes after
  every lock a verb's own work takes: remove, leave, and ban acquire it
  last in their handler, and the only database work after it is the
  dispatcher's role reconfirm (`confirm_role_grants_active`, a share lock
  on the caller's own grants) and the commit. Neither waits on anyone
  waiting for the cord's guard: another removal of the cord queues behind
  the cord's row lock, which the holder keeps until it commits, before it
  ever reaches the guard, and a publish waits for the guard only in a
  post-commit effect, after its request has released its database client.
  A chat read set takes the reader's account `FOR KEY SHARE` first, as a
  create does, then reads the gate and the counter unlocked, then upserts
  the marker, whose row only its own actor's sets lock: no new edge. An
  accept that grants a role then sets the joiner's markers, still holding
  the cord's row lock (so a space create waits it out): it reads the
  counters unlocked and its inserts key-share the joiner's actor row (the
  grant's insert already holds that) and each space's cell (which a space
  delete's `FOR NO KEY UPDATE` doesn't conflict with), and the rows it may
  update are the joiner's own: no new edge.
  The read-only verbs trust the snapshot, except the message and unread
  lists, which read through the chat gates. What the account-row locks
  rest on (each spine writer's lock on the row, and a purge's order) is
  the spine's contract in `fuz_auth::account_queries`' module doc.
  (`cord_member_queries.rs`, `invite/queries.rs`, `cord_space_queries.rs`,
  `cord_chat_queries.rs`)
- **Live grants.** A member is a live grant on a live actor and account;
  soft-deleted ones keep their grants but aren't listed, targeted, or
  counted. `live_role_grant_sql` and `live_cord_grant_sql`, over the
  spine's `role_grant_live_sql`, are how cord reads them; every role read
  goes through them.
- **Bans** are keyed by account (an account's actors are one person) in
  `cord_ban`, naming the actor banned, who banned them, and their role
  then (`banned_as`). Owners and stewards ban a current or former member
  (anyone who has held a role on the cord, so leaving first doesn't dodge
  it; someone never seen is `cord_member_not_found`). Remove's tiers hold
  account-wide, against each live actor's role and each actor's newest
  cord grant, so a steward bans only accounts whose every actor is or last
  was a plain member. The ban removes the account's live actors, revokes
  every unrevoked cord grant of its actors (a soft-deleted actor's or
  account's included, so an undelete brings nobody back), and ends their
  links, all in one transaction; the last-owner rule counts live members
  only, and nobody bans themself. Accept refuses a banned account first,
  under the cord's lock, as `forbidden` with `cord_banned`, unmasked.
  Lifting a ban takes a role at least its `banned_as` (an owner lifts
  any, a steward only a steward's) and grants nothing; the person comes back
  only through a link. Owners and stewards see whom a ban can reach past
  the member list in `cord_former_member_list`: each live actor whose
  account held a cord role and holds none now, by their newest grant's
  role, minus the banned. (`cord_member_queries.rs`, `cord_ban_queries.rs`)
- **Tokens** are stored only as a blake3 digest, returned once at mint,
  never listed or audited. A real token's refusals name their reason; any
  other token gets `cord_invite_not_found`, unless it's out of
  `CordInviteToken`'s bounds, which the verbs refuse at params validation
  as the spec does. (`invite/actions.rs` holds what a token tells its
  holder.)
- **A link lives while its minter could mint it**: the minter still
  manages the cord (a live owner or steward grant on it), and for a
  newcomer link still holds a global `admin`
  (`query_cord_invite_minter_can_mint`). An ended link reads and refuses
  as `revoked`; no other status or reason marks it. Remove, leave, a ban,
  and a role set to plain member end the member's links on the cord in
  their own transaction, releasing reservations and auditing
  `cord_invite_revoke` with a `reason` (`minter_removed`, `minter_left`,
  `minter_banned`, `minter_demoted`); an owner stepping down to steward
  keeps theirs. What Cord doesn't write (an account delete or purge, a
  lost global `admin`) ends a link at use: accept and redeem refuse it as
  revoked, a newcomer's pending redemption and a waiting username included,
  and preview shows it revoked. The sweep's end pass then stamps it, with
  `reason: "minter_lost_authority"` and no actor, so the list owners and
  stewards see catches up on later passes. (`invite/queries.rs`,
  `cord_member_queries.rs`, `invite/sweep.rs`)
- **Newcomer links**: an instance admin who manages the cord mints one,
  bounded in uses and expiry. The newcomer redeems it signed out for a
  username (a spine username invite in the minter's name, spending a
  use), signs up through the stock invite-gated signup, then accepts
  signed in, spending nothing; accept stays open until
  `CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS` past expiry, while a revoke
  refuses at once. A reservation on an unexpired link is held for
  `CORD_INVITE_REDEMPTION_HOLD_SECONDS` (an hour) from its redemption:
  one still unclaimed then is released and its use refunded, by the
  sweep's hold pass or by the link's next redeem, which releases them all
  under its lock before it answers (both audited
  `cord_invite_redemption_expire`). Redeeming a waiting username within
  the hold doesn't extend it; past it, the redeem reserves it afresh, so a
  token holder can keep a name by redeeming it hourly (closing that needs
  a signup bound to a secret, out of scope). Revoke, the end of the link
  with its minter's authority, and the expiry pass release waiting
  reservations without a refund. Redeem answers whether a username is
  free, so beyond the spine's shared IP class it has its own per-IP budget
  (`CORD_INVITE_REDEEM_RATE_LIMIT`, declared on the router's limiters by
  `cord_action_rate_limits` and charged by the dispatcher with the class
  budget in one atomic check; none under `testing_cordd`).
  (`invite/redemption_queries.rs`, `invite/queries.rs`, `invite/sweep.rs`,
  `invite/actions.rs`)
- **Cord names** refuse, before trimming, the ranges in
  `CORD_NAME_FORBIDDEN_CHAR_RANGES` (control, format, and invisible
  characters, except the join characters and emoji variation selectors,
  with rules against padding joins), then trim and bound the length.
  Checking before trimming keeps the twins exact. The list is twinned in
  `cord_queries.rs` and `cord_action_specs.ts`, and a test derives it from
  the Unicode properties both ways.
- **Join links** are `/join#<token>`: the fragment never reaches a server,
  and the join page keeps the link in the tab's `sessionStorage`.
  (`ui/cord_join_state.svelte.ts`)
- **Frontend gates**: session views wait on `session_checked`; signed-in
  views gate on `signed_in`; gates in front of fuz_app's forms never wait on
  `verifying` (true mid-submit, so the form would unmount and lose input);
  admin UI gates on `auth_state.is_admin`, fuz_app's global-grant check.
  (`ui/cord_auth_state.svelte.ts`)
- **Signed-in requests go only over the socket**, never falling back to
  HTTP: a request waits for a down socket at most `CORD_SOCKET_WAIT_TIMEOUT`,
  nothing waiting is ever sent in the next session, and one on the wire at a
  drop fails as `connection_lost`, its outcome unknown. Signed out, requests
  go over HTTP. (`ui/cord_socket.svelte.ts` tells the socket's whole story;
  `ui/rpc.ts` the HTTP side)
- **The socket ends a session only on a 401.** A 4001 close or reconnects
  that keep failing only put the session in doubt; a definitive 401, or a
  live session naming another account, is the one answer that runs
  `check_session`, so a server restart or an outage signs no one out. A live
  session reopens a revoked socket on a fresh client.
  (`ui/cord_socket.svelte.ts`)
- **Twins and their pins**: `cord_action_specs.ts` twins the Rust specs,
  error reasons, and limits, and `src/test/cord_action_specs.test.ts` sweeps
  the Rust sources so the reasons, the numeric `CORD_*` limits, and the
  `cord_*` methods match exactly; `cord_roles.ts` twins the roles and member
  rules, and `src/test/cord_roles.test.ts` replays `cord_authz.rs`'s own test
  calls; `CordKindMounts` in `cord_action_specs.ts` twins the server's, and
  `cord_action_specs.test.ts` holds its flags to the Rust struct's fields
  and `CordSpaceKind`'s variants, `ALL` to `ALL`, and chat's specs to the
  verbs `cord_chat_actions.rs` builds and a line's to the spine's room
  verbs (the `cross_backend_rust_no_kinds` project holds both to what the
  server leaves out); `cord_text.ts` twins `cord_text.rs`, and
  `src/test/cord_text.test.ts` holds the two invisible-character lists and
  the two word-character lists identical and to their Unicode properties,
  and replays the server's mention cases (`MENTION_CASES`) against
  `cord_text_mentions`, while `cord_action_specs.test.ts` replays the server's
  message-body cases (`BODY_CASES`) against `CordChatMessageBody`;
  `CordChatMessageNonce` twins
  `is_cord_chat_message_nonce`, each side testing the same cases;
  `CORD_CHAT_REACTION_EMOJIS` twins the server's palette, which
  `cord_action_specs.test.ts` reads out of `cord_chat_queries.rs` and holds
  equal, in order;
  `action_specs.test.ts` pins the generated modules.

## Verbs

- `cord_actions.rs`: `cord_create`, `cord_list`, `cord_get`, `cord_update`,
  `cord_admin_list`
- `cord_member_actions.rs`: `cord_member_list`, `cord_member_role_set`,
  `cord_member_remove`, `cord_leave`, `cord_member_ban`, `cord_ban_list`,
  `cord_former_member_list`, `cord_ban_delete`
- `invite/actions.rs`: `cord_invite_create`, `cord_invite_list`,
  `cord_invite_revoke`, `cord_invite_preview`, `cord_invite_redeem`,
  `cord_invite_accept`
- `cord_space_actions.rs`: `cord_space_list`, `cord_space_create`,
  `cord_space_update`, `cord_space_delete`
- `cord_chat_actions.rs`, mounted with chat: `cord_chat_message_create`,
  `cord_chat_message_list` (newest first below `before_seq`, or oldest
  first after `after_seq`, both bounding a window; `has_more` says whether
  more lie past the page in its direction; `limit` up to
  `CORD_CHAT_MESSAGE_LIST_LIMIT_MAX`), `cord_chat_message_update`
  (`{cord_id, space_id, message_id, body}`) and `cord_chat_message_delete`
  (`{cord_id, space_id, message_id}`), each answering `{message}` (a
  delete, the tombstone), `cord_chat_reaction_add` and
  `cord_chat_reaction_remove` (`{cord_id, space_id, message_id, emoji}`,
  each answering `{message_id, seq, reaction_revision, reactions}`),
  `cord_chat_read_set` (`{cord_id,
  space_id, seq}`, answering the marker as stored, `read_seq`),
  `cord_chat_unread_list` (`{cord_id}`, answering `spaces`, each
  `{space_id, last_seq, read_seq, unread, mentions}`); every message
  answered or pushed carries `mentions`, the actors it mentions, and its
  `reactions` and `reaction_revision`
- the spine's room verbs, over `/api/ws` only (`cord_lines.rs`):
  `room_join`, `room_leave`, `room_send`, `room_state_set`, `room_watch`,
  `room_unwatch`
- `cord_rooms.rs`, over `/api/ws` only, mounted whatever the kinds:
  `cord_subscribe`, `cord_unsubscribe` (each `{cord_ids}`, answering the
  cords subscribed, or the subscriptions ended)

The server pushes, over `/api/ws`: `cord_chat_event` (with chat; a message
written, edited, or deleted) and `cord_chat_reaction_event` (with chat; a
message's reactions changed) to a cord's subscribers, `room_watch_ended` to
a subscription a removal ended (and to a line's watcher), and the room
notifications to a line's seats and watchers.

The verbs that confer or strip a role or mint a credential
(`cord_member_role_set`, `cord_member_remove`, `cord_invite_create`,
`cord_invite_accept`), the ban verbs (`cord_member_ban`, `cord_ban_list`,
`cord_ban_delete`), `cord_former_member_list`, `cord_chat_message_create`,
`cord_chat_message_update`, `cord_chat_reaction_add`, and
`cord_chat_reaction_remove` (each speaks in its author's or reactor's name to
everyone in the space), `cord_chat_message_delete` (a moderator's takes down
another member's words), `cord_subscribe` (it hears every message written in
the cord), and the room verbs that seat or watch (`room_join`, `room_watch`: a
seat hears a line live and a watch sees who is on it, and a token can open
`/api/ws`; `cord_lines.rs` sets the spine's `admit_credentials` gate on
them, and `cord_action_specs.ts` restates its twin) take a cookie session
only, so a leaked API token reaches none of them; a token gets the spine's
`credential_type_required`. The rest take any credential:
`cord_invite_revoke`, `cord_leave`, and `cord_chat_read_set` confer nothing
(the last touches only the caller's own marker), `cord_create` is gated on
the instance `admin` grant, as the spine's admin-gated `role_grant_assign`
is, and the other room verbs and `cord_unsubscribe` run only on a seat or
watch their own connection holds, which only join, watch, and subscribe
grant. `room_join`, `room_watch`, and `cord_subscribe` draw on the spine's
per-account budget (they read the database; a subscribe once, however many
cords it names), and join, send, and state set on the spine's per-connection
room limiter, at its default. `cord_chat_message_create`,
`cord_chat_message_update`, `cord_chat_message_delete`,
`cord_chat_reaction_add`, `cord_chat_reaction_remove`, and
`cord_chat_read_set` draw on the mutation budget, as the space writes do,
and `cord_chat_message_list` and `cord_chat_unread_list` on the per-account
one, since a client pages and repeats them as it scrolls.

## Recipes

**A cord verb**: the spec and handler in its Rust module, reached from
`cord_action_specs()`; the TS twin in `cord_action_specs.ts`, added to
`all_cord_domain_action_specs`; any new `ERROR_CORD_*` reason or `CORD_*`
limit as a `pub const` on both sides (the twin sweep fails otherwise); words
for new reasons in `ui/cord_errors.ts`; `gro gen`; then a cross test.

**A cord table**: append a `Migration` in `migrations.rs` (never edit one
that has shipped); give it a `*_COLUMNS` const and register it in
`CORD_COLUMN_PROJECTIONS` (the `columns.rs` guard); regenerate
`expected_schema.json` with `UPDATE_SCHEMA_READY=1`; add the table to the
`_testing_reset` truncate in `testing_cord_server`'s `main.rs`. A table
only a space kind uses goes in the kind's own namespace instead (below).

**A test seam**: a `RunAppOptions` field, which `cordd` passes as `None`
(or `false`), or a required choice like `invite_sweep`, the spine's
schedule shape, where `cordd` names its production value.

**A space kind**: a `CordSpaceKind` variant and a `CordKindMounts` field
(`ALL` mounts it, every binary that names its mounts says whether it
does, and `testing_cordd`'s `CORD_TESTING_KINDS` parse gains its arm); its
state as an `Option` on `CordKinds`, built in `CordKinds::new`; its verbs
in `CordKinds::action_specs`; and its arms in the hooks, for whatever it holds
of a member or a space (`create_space_rows` for the rows a new space of it
needs, in the create's transaction, and `member_joined_rows` for what it sets
for a member an accept brings in, in the accept's). The TS twin's
`CordSpaceKind` gains it too (its `CordKindMounts` follows, so
`CORD_KIND_MOUNTS_ALL` names it), its own specs go in
`cord_kind_action_specs`, and the add form offers it once a page can show
it (its words in `CORD_SPACE_KIND_DESCRIPTIONS`). Tables of its own go in
a namespace of its own (`cord_<kind>`), returned with its fragment as a
`CordKindSchema` from `CordKindMounts::schemas` while the kind is mounted, so
they migrate and `/ready` expects them only then (`migrations.rs` §Kind
namespaces holds the rules: it references only the base chain, creates only
its own tables and never alters the base chain's, and stays when unmounted; a
table several kinds share goes in `cord`); the fragment is
`expected_schema.<namespace>.json`, embedded with `include_str!` and
generated by `tests/schema_ready.rs` with `UPDATE_SCHEMA_READY=1` (a new
kind's fragment starts as a `{}` file, so its `include_str!` compiles). The
cord table steps above hold for its tables too; `columns.rs` runs over
every kind's namespace (`common::full_chain_db`).

**A pushed notification**: the `remote_notification` spec
(`initiator: 'backend'`) in `all_cord_action_specs`, so a push is parsed
rather than warned about as an unknown method; `gro gen`; then a `receive`
handler in the `FrontendActionHandlers` passed to `create_cord_rpc`.

## Frontend

A static SvelteKit build over `cordd`'s API, using `@fuzdev/fuz_app` for the
auth UI and the RPC client. The root `+layout.svelte` provides
`cord_rpc_context` (`ui/rpc.ts`: the throwing `api`, and the `socket`),
`cord_auth_state_context` (`CordAuthState`, also set on fuz_app's
`auth_state_context`), `cords_state_context` (the signed-in
account's `CordsState`, fetched when an account signs in and reset when it
signs out), and, reset with it, `cord_spaces_state_context` (the one
`CordSpacesState`) and `cord_space_tabs_context` (the one `CordSpaceTabs`),
which live at the root rather than in the cord layout because the rail
nests them, `cord_call_state_context` (the one `CordCallState`, in a
build that mounts lines), there so a call survives navigation,
`cord_page_visibility_context` (the page's visibility), and
`cord_chat_read_state_context` (the one `CordChatReadState`, in a build
that mounts chat), there because the rail shows its counts; and it
checks the session on mount. It names the build's space kinds
(`CORD_KIND_MOUNTS_ALL`) for `create_cord_rpc` and `CordSpacesState`
(§Invariants, kinds mount at runtime).

The call state (`ui/cord_call_state.svelte.ts`, whose module doc has the
detail) holds one fuz_app `RoomClient` over the socket (a fresh one per
account), one fuz_ui `RemoteAudio`, the mic, the camera, and the screen (each
a fuz_ui `LocalMedia`), and the call: the line you're on, its `RoomState`, and
its `RtcMesh`, made in the Join click, never in an effect. The root layout
passes `create_cord_room_handlers` to `create_cord_rpc`, so the room
notifications reach the current room client. Join unlocks the call's audio in
the click and seats you with the mic off; the mic reads starting from the
press until its first sound, the member state says it's on only then, and off
releases the device. The call's mesh carries `CORD_LINE_SLOTS` (mic, camera,
screen, screen audio, only ever appended, so an older tab still talks with a
newer one; an older tab still receives, and drops, the newer one's video). The
camera and the screen turn on only from the line's page, where you see
yourself as the camera starts (the call bar offers only to turn them off). The
member state says the camera is on while its track is live and not muted, and
it sends at a size that shrinks as the line fills (`cord_line_camera_size`,
applied to the live track). The screen asks for `CORD_LINE_SCREEN_OPTIONS` (a
low frame rate, a tab's sound where the browser offers it, never the system's,
never this tab), sends its video marked `detail` and its sound in
`screen_audio`, says `screen` in the member state while live, and ends cleanly
at the browser's own "stop sharing"; its button hides where the browser can't
share (most phones). Each camera and each screen counts toward
`CORD_LINE_VIDEO_MAX`, yours included, and neither turns on while that many
are on (`video_capped`), a client-side, advisory cap. The line's page shows a
tile for each camera on (`camera_tiles`): a member's whose state says so once
its track has arrived and the connection to them is up, and your own,
mirrored. Above them, while a peer shares, `CordLineStage` shows one screen
large (`stage_share`: the newest share as this tab saw them start, unless a
click on a thumbnail pinned another, until it ends; a click on the newest
follows new shares again) and the others small, with a volume for the shown
one's sound, which plays through `RemoteAudio` under `${member_id}/screen`
(`to_cord_screen_audio_id`) while their state says they share; your own screen
is a note, not a mirror. When a call ends, the mic's, camera's, and screen's
errors go with it. A seat lost to a dropped connection rejoins, naming the
seat it held; one moved to a newer join (another tab or device), evicted (out
of the cord), or closed (the line deleted) ends the call, and `ended` says
why, in the rail and on the line's page, naming the line a move went to when
the tab knows it. Its `phase` says where the call stands (the seat, then the
mic), and `camera_live` and `screen_live` whether the camera and the screen
are on, which the rail and the line's page each put in their own words.
Watches are counted, so the rail and a line's page share one, and a released
watch lingers before it goes, so moving between pages doesn't re-watch the
lines in view. While a call is wanted, the call state reopens a socket closed
as superseded on its own.

Text on a line rides the room's `room_send` to everyone seated (`to: null`),
beside the mesh's signals, and so do reactions to it: a text is
`{"line_text":1,"key":"…","text":"…"}` (`encode_cord_line_text`,
`decode_cord_line_text` in `ui/cord_line_wire.ts`), its `key` a random id its
sender picks (`crypto.randomUUID()`, `CordChatMessageNonce`'s rules), a
reaction is `{"line_reaction":1,"key":"…","from":"…","emoji":"👍","on":true}`
(`encode_cord_line_reaction`, `decode_cord_line_reaction`: the text by its key
and its sender's actor, an emoji of chat's palette, on or off), a signal
carries the `rtc` key, and each reader drops the others' payloads (an older
tab, which reads only `line_text` and `text`, drops a reaction). A text with
no key, or one it can't read, still shows and takes no reactions. The server
passes them along without storing them, bounding only a payload's bytes, and
never echoes one to its sender; watchers get none. Each client bounds it at
`CORD_LINE_TEXT_MAX` code points after trimming and treats one of only white
space and invisible characters as empty, refusing either to send and dropping
either it receives. The call state keeps the call's `texts` (the last
`CORD_LINE_TEXT_KEPT`): `send_text` answers at once whether it took a text
(refusing a blank one, one over the cap, or one while not seated), which shows
as pending and settles as sent, failed, or unknown (the connection dropped on
its way) with words; a received one keeps its sender's actor as the room's
members said on arrival, named at display time from the member list. A rejoin
keeps them, marking the gap; the call's end clears them. `unread` counts what
arrived while no view held `view_texts`, as the line's page does while it
shows the call; the call bar shows it. Reactions are on/off deltas, each
reactor changing only their own: one applies to a held text whose key and
sender's actor it names (yours, by the seat's actor), its reactor the room
message's sender as the room's members said on arrival, never a field of the
payload; one for a text not held (past `CORD_LINE_TEXT_KEPT`, or said before
this tab joined), off the palette, or from a sender the room didn't know is
dropped, and a text arriving with a key its sender already used on a held text
takes none, so a reaction can't split views. A text's `reactions` take the
shape a chat message's do (the palette's order, reactors in the order they
reacted), a reactor who leaves keeps theirs, a rejoin keeps them with the
texts, and the call's end clears them; they never count toward `unread`.
`react` takes one only on a text that reached the line, with a key and a known
sender, while seated (`can_react`), and is optimistic: it shows at once, and
one that's refused or lost with the connection is taken back, once nothing
else of yours for that text and emoji is on its way, to what the line last
heard from you, with words under the text (`reaction_error`; a lost one's say
the others may still see it), gone once its reactions next change.
`CordLineText` renders the log, a `CordMessageLog` (`role="log"`, pinned to
the bottom while you're there, plain text with the name and the text each in a
bidi isolate, each message's height capped, no links), and the form, a
`CordMessageForm` (Enter sends, Shift+Enter a new line; the draft,
`CordTextDraft`, clears once taken and comes back on a failure while the field
is empty; a counter only near the cap), below the stage and tiles and above
who's on the line, only while you're on the call. A text that reached the line
offers `react` among its controls, as a chat message does, named for its
sender ("react to bea's message") and described by its body
(`aria-describedby`), so the live log doesn't read the body twice, with chat's
palette and chips (`CordReactionChips`, `CordReactionPalette`), the same
words, ring, frame, focus rules, and live-region exclusion; its chips are
`aria-disabled` only while it can't take a reaction (the seat lost meanwhile).
"You" and pressed are the actor seated on the call, the one `react` sends as
(the cord's while the seat is lost). A text that leaves the log closes its
palette, focus in it moving to the log. Whether the react control is read
aloud as a text joins the live log, your own's appearing as its send settles,
is part of the owed screen-reader check, as chat's controls are.

A chat space's page (`CordChatSpace`, keyed by the space) builds its own
`CordChatState` (`ui/cord_chat_state.svelte.ts`, whose module doc has the
detail), which loads the newest page of messages as it opens and the page
before the earliest as the top of the log comes into view (fuz_ui's
`intersect`, rooted on the log; an "earlier messages" button there is the
keyboard path and the retry), the log keeping its distance from the bottom
so the reader's place holds. Messages are ordered by `seq` always, never by
time, one entry per `seq` however often a page, a send, or a push brings it.
`send` answers as `send_text` does (a `CordTextSent`: blank and over
`CORD_CHAT_MESSAGE_MAX` refused with words, `cord_text.ts`'s rules), shows a
taken one as pending after the loaded messages, and settles it as sent,
joining the messages by the `seq` the server gave it under the key it was
first shown with, or as failed or unknown with words
(`to_cord_chat_send_failure`). Sends go one at a time, each once the last is
answered, so a burst is numbered in the order written; one that fails for
the connection fails those queued behind it at once, unsent; a queued one
fails unsent once it has waited `CORD_CHAT_SEND_DEADLINE` from when it was
written, and one on the wire holds the queue at most
`CORD_CHAT_SEND_STALL_MARGIN` past its own, so the socket's give-up at the
same moment fails the queue first, in its words. Each carries a fresh
nonce (`crypto.randomUUID()`), kept on the pending entry: a message the
signed-in actor wrote that arrives, pushed or paged, with a pending send's
nonce is that send, settled as sent under its first key, so the author's
tab, which hears its own push before the answer, shows it once, and a
catch-up resolves an unknown one. Only the signed-in actor's: every reader
sees the nonces, so another member's message repeating one is theirs.
"try again" in the log resends a failed or unknown one under the same nonce,
which the server answers with the message it already wrote, if it did.

Messages arrive live. The root layout holds one `CordSubscriptionsState`
(`ui/cord_subscriptions_state.svelte.ts`, whose module doc has the detail),
which follows the socket's connection as the call state's room client does
and subscribes every cord in the rail (`CordsState`'s) on each new
connection in one `cord_subscribe`, then the difference as the rail changes,
one request at a time; a cord the answer leaves out isn't marked subscribed
and stays in the rail for its page to drop, and a `room_watch_ended` for a
cord ends its subscription and drops it from the rail, as leaving does. Its
`receive` handlers (`cord_chat_event`, `cord_chat_reaction_event`,
`room_watch_ended`) are merged with the room client's
(`merge_frontend_action_handlers` in `ui/rpc.ts`) whatever kinds the build
mounts; a reaction event goes only to its space's listeners
(`listen_chat_reactions`), never to the read state, and a chat space's page
hands it to `CordChatState.receive_reactions` (below). A chat
space's page listens there for its space's pushes and hands the state its
cord's subscription token (`subscribed_since`): once the cord is subscribed on
the current connection and the newest page has loaded, the state reads every
message after the last it holds without a break, page by page (a newest page
read after the subscription already covers it), trying a failed read again on
a backoff while the page is open; closing the page stops it, with its timers
and queued sends. Pushes race by a commit's few
milliseconds, so a gap past that edge is held back for
`CORD_CHAT_GAP_GRACE`, then read to fill it; only a gap left after that
shows in the log, which says some messages haven't loaded yet, and a hold
hides only gaps newer than the log showed, so a marker showing stays. The log
is the same `CordMessageLog` with `live_from`: the messages written before the
space opened sit in a list marked `aria-live="off"` inside the log, which
ARIA's nearest-ancestor rule takes out of the live region, so opening the space
or loading earlier pages isn't meant to read anything aloud, only messages sent
since (not yet checked with a screen reader); it's `aria-busy` while an
earlier page loads. Each message names its author from the cord's member
list, which opening the space refreshes (your own as "you", a
purged author's as a deleted account, someone no longer in the cord's as a
former member), with a relative time (fuz_app's `format_relative_time`, in
a `<time>` titled with the full time).

Messages change after they're written. An edit or a delete is pushed as the
message again, the same `seq` and a higher `revision`, and the state keeps the
copy with the higher revision (or an equal one, a purge's null author, though a
null author held stays), so a late page or an out-of-order push never brings
back text an edit or a delete took away; a push for a message older than the
earliest loaded, while earlier ones are still to load, is dropped, since the
page that loads it brings its current copy. A push that comes while a page that
could decide that is on its way (the newest page before it has loaded, or an
earlier page for a push below the earliest held) waits for the page, then goes
through the same rule, at most `CORD_CHAT_HELD_PUSHES_MAX` of them. An edited
message shows a quiet "edited" after its time, in a `<time>` titled with the
edit's; a deleted one keeps its place, its author's name, and its time, its body
replaced by quiet words ("deleted", or "removed by an owner or steward" when
`deleted_by_author` is false). Your own messages, once sent, offer `edit` and
`delete`; an owner's or steward's view offers `remove` on someone else's where
the tiers allow (`cord_role_can_delete_message` in `cord_roles.ts`, against the
author's role in the member list; a former member's role isn't known to the
client, so it's offered to every owner and steward and the server judges). The
controls sit on the message's first line, shown while it's hovered or holds
focus (always where nothing hovers) and always in the tab order, each named for
its message ("edit your message from …", "remove bea's message from …"). A
delete confirms through fuz_app's `ConfirmButton` ("yes, delete it", "yes,
remove it") and merges the tombstone it's answered with (focus left in the
message, or fallen to the page as the confirm closed, moves to the log as
its controls go), a refusal in words
under the message (`CORD_CHAT_REMOVE_REQUEST_ERROR_REASONS` for an owner's or
steward's), gone once the message changes. Controls for others' messages wait
for the member list, which names the authors' roles. Whether the controls inside
the log's live list are read aloud with each new message is part of the owed
screen-reader check (one "message options" button per message is the fallback if
they are). An edit is inline and not optimistic: the body swaps for a
`CordMessageForm` over a `CordTextDraft` that keeps its text (`keep`),
prefilled; Enter saves, Shift+Enter a new line, Escape or cancel closes it, and
focus goes back to the message's `edit` button. The text follows the send's
rules, an unchanged one just closes the form, and the form stays open until the
server answers, then the message takes the returned row and the form closes, or
the form keeps the text with words (`to_cord_chat_edit_failure`). One message is
open for editing at a time (`CordChatState.editing`); one deleted meanwhile
closes it. Each runs on a keyed slot by the message's id (`message_update`,
`message_delete`). The page's note says an edit keeps the earlier wording on the
instance, for its operator, and a delete takes the text away. A line's text has
none of this.

Members react to messages. A message's reactions change apart from its body,
under their own `reaction_revision`, and the state keeps them per `seq` apart
from the body's `revision`: of every copy (a page, a `cord_chat_event`, a
`cord_chat_reaction_event` through `receive_reactions`, a reaction verb's
answer) the higher `reaction_revision` wins, an equal one keeping those held,
so a late edit's push never brings back a reaction since taken back. A deleted
message holds none, whatever a copy says, and a reaction push for one held
deleted is dropped. A reaction push goes through the same holds as a message
push (waiting for a page on its way, dropped below the loaded window while
earlier ones are still to load), and one for a message not yet held is kept
until it arrives (a push can still be on its way, carrying the reactions as
written), at most `CORD_CHAT_HELD_PUSHES_MAX`. A purged reactor's chip stays
until the message's reactions next change or the space is reloaded, a
residual: the purge takes their reactions without bumping `reaction_revision`,
and an equal revision keeps the copy held. Every sent message that stands
offers `react` among its controls, named for its message ("react to bea's
message from …"), which opens the palette under the message, in the log's
flow, so the log's scroll box never clips it: one message's at a time, framed
as a surface of its own, each emoji a button named in words
(`CORD_REACTION_NAMES` in `ui/cord_reactions.ts`), pressed where
you've reacted with it, the first taking focus; a pick adds or takes back
yours, and it or Escape closes the palette, focus back on the control. Opening
an edit closes it, as does the message's delete, focus inside it then moving
to the log. A message's reactions show under its body as a group of chips
("reactions"), an emoji and a count each: a toggle that adds or takes back
your own, pressed while you have it (fuz_css's pressed fill plus a ring inside
its edge, a shape as well as a colour, which moves nothing), named and titled
for who reacted ("thumbs up from ada and you", `to_cord_reaction_label`),
each named as the log names an author, so a reactor no longer in the member
list reads as a former member, and repeats of one such stand-in collapse into
a count ("ada and 2 former members"), by its kind (`CordActorName`'s
`placeholder`, the words in `CORD_NAME_PLACEHOLDERS`, which the log's author
names use too), never by the words, so a member whose name reads like a
stand-in, or two who share a name, stay apart. `CordChatState.react` runs on a
keyed slot per message and emoji (`reaction`, `to_cord_chat_reaction_key`),
not optimistic: the chip is `aria-disabled` while its request is on the wire,
then the reactions take the answer by the merge rule; a refusal shows in words
under the message as a refused delete's does, gone once the reactions change.
The chips and the palette (`CordReactionChips`, `CordReactionPalette`, which a
line's text shares) render through the log's `reactions` snippet, out of
its live region (`aria-live="off"`), so a reaction doesn't read the message
aloud again; whether the controls themselves are read with a new message is
the owed screen-reader check's, a line text's `react` control included. A
tombstone shows no reactions and offers none; a message not yet sent takes
none. Reactions are never unread.

A message's mentions are the server's (`mentions`): the log marks an
`@username` in its body (`to_cord_message_log_segments` in
`ui/cord_message_log.ts`, over `cord_text_mentions`) only when one of those
actors is a member in the list with that username, so a stranger's, a former
member's, or a purged account's name stays plain. A mention is set in bold on a
faint ground, in its own bidi isolate; a message mentioning you has a rule down
its left side (a shape, not a colour) and "mentions you" for a screen reader,
part of the owed screen-reader check. With `dir="auto"`, a body that
starts with a mention takes its direction from the text after it (the
name's own isolate doesn't count), to look at with the owed bidi check.

Chat's two forms, the send and an edit, help write a mention: `CordChatSpace`
passes `CordMessageForm` its `mention_candidates`, which a line's text doesn't.
Where the caret ends a run of username characters after an `@` a mention can
start at (`cord_text_mention_can_start`, the server's rule, so `ada@x` and a
profile link open nothing; a bare `@` opens it too), the form offers the
cord's members once the member list has loaded: one per username, never
yourself, matching the typed prefix of a username or of any word of a
display name, ignoring case, username matches first, at most
`CORD_MENTION_CANDIDATE_MAX` (`ui/cord_mention_picker.ts`). With nothing to
offer the list stays closed, so Enter sends. Up and Down choose (wrapping),
Enter or Tab picks, writing `@username ` over the `@` and its whole run,
Escape closes the list only, for that `@` until the caret leaves it (a second
Escape closes an edit), and a modified key passes through; no key acts while
an input method holds it (`is_key_composing`, which the form's own Enter and
Escape heed too). The pick goes in by `setRangeText` and a bubbling `input`, so
the draft and its refusal follow as for typing, and the browser's undo doesn't
take it back. The field keeps the focus: it carries `aria-autocomplete="list"`
and, while the list shows, `aria-controls` and `aria-activedescendant` (not
`role="combobox"`, which a textarea can't take); a press on an option doesn't
take focus, hovering makes it active, a click picks it. `CordMentionPicker` is
the listbox, a manual popover in the top layer placed above the field (below it
when there's no room above and more below) from the field's box, re-measured
every frame while it's open, so it follows the field however it moves, hanging
from the part of the field in view (inside the window and any box that clips
it) and hidden while none is, and a log's scroll box can't clip an edit's list;
while it's hidden the form takes no keys for it and the field names no option;
the active option is outlined, beyond its shade; it sits under
`aria-live="off"`, and a visually hidden status says how many there are. The
list is anchored to the field, not the caret.

Each reader's place is kept. The root layout holds one `CordChatReadState`
(`ui/cord_chat_read_state.svelte.ts`, whose module doc has the detail) in a
build that mounts chat: per chat space of the rail's cords, the newest
`seq`, the reader's marker, and the count unread, loaded with
`cord_chat_unread_list` each time a cord's subscription is answered (so a
reconnect catches up) and again for every cord when the page comes back into
view (`CordPageVisibility`, over `visibilitychange`), since another tab may
have read and no push says so. `CordSubscriptionsState` hands it every
`cord_chat_event` before routing it (`on_chat_event`), so a message the
last load didn't cover counts one more when someone else wrote it, each
`seq` once whatever order pushes arrive in, up to
`CORD_CHAT_UNREAD_COUNT_MAX`; pushes heard during a load are applied again
over its answer, and a push for a space it doesn't hold loads its cord
again. Of those, one whose `mentions` hold the reader's actor counts a mention
too. An edit or a delete is the same `seq` again, so it counts nothing new; a
delete of a message counted unread (someone else's, past the marker) loads its
cord's counts again, and so does an edit of one that may change a mention (the
space counts one, or the edit names the reader). The marker as the space opened
is kept while it stays open (`opened_read_seq`), and the log shows a "new
messages" divider above the first
message past it someone else wrote, among those already written when the space
opened and nobody deleted: it doesn't move as you read, isn't shown when nothing
was unread, and sits in the history list, out of the live region. With
something unread, the space opens at the divider: when the newest page doesn't
reach the marker, it first reads back to it in one page of at most
`CORD_CHAT_MESSAGE_LIST_LIMIT_MAX` (the message read just before the first
unread included), and a marker further back opens at the earliest message
loaded, the divider at its top, earlier ones loading as you ask for them.
Opened at the divider, the log loads no earlier page on its own until you
scroll it, so the divider stays in view; the "earlier messages" button loads
one any time. With nothing unread it opens at the bottom
(`CordChatState.opened_at`), as it does, with no divider, when the marker isn't
known `CORD_CHAT_OPEN_READ_WAIT` after the newest page loads. Arrivals while
you're scrolled up keep your place. A message counts as read once it has
been in view on a visible page: a chat space's page watches a sentinel below
the log's messages (fuz_ui's `intersect`, against the viewport, so a log
scrolled or pushed off the screen sees nothing) and the page's visibility, and
while both hold, its `CordChatState` asks to mark the space read through the
newest message held without a break, never past a gap, on every merge and
change. So reaching the bottom marks everything above it, and opening at the
divider marks nothing until you read down. The read state sends
`cord_chat_read_set` only past the marker it holds, one at a time per space,
the furthest asked winning; an answer at the newest clears the count, one short
of it loads the cord's counts again unless a mark already asked reaches the
newest, and a failure is logged at debug and asked again on the space's next
merge or change.

Signed in, every request goes over the account's WebSocket on `/api/ws`;
signed out (an invite link's preview and redemption), over HTTP on
`/api/rpc`. The root layout drives the `CordSocket` from the same account
id as its reset effect and calls its `recheck_session_if_in_doubt`; how the
socket opens, waits, fails, re-checks the session, and reopens, and what
the rail shows meanwhile (reconnecting, or paused when superseded, with a
button to reconnect), is `ui/cord_socket.svelte.ts`'s module doc, and
the HTTP side and pushed notifications are `ui/rpc.ts`'s.

Every page sits in fuz_ui's `AppShell`, with `CordNav` as its left rail:
home, your cords (each selected on its page and any page under it, the one
you're on with its spaces nested under it once they've loaded, the others
collapsed), then account, admin for instance admins, a/v check, about, and
log out; signed out, log in, sign up, a/v check, about, and the claim link
while the instance has no accounts. Until the first session check settles,
and while a login's account loads, the rail shows only the links both shapes
share. Its log out goes through `auth_state.logout` and then home. A click
on a nested space opens it, and a double click keeps its tab (below). The
rail and the home page read the one `CordsState`, loaded on sign-in and
refetched each time the home page mounts after that. A cord created, left,
or joined here shows in the rail at once; a cord's layout puts its own view
of the cord (its name, renamed there, and the viewer's role, from the member
list once loaded) into the rail's entry, and drops the entry when the server
doesn't find the cord for you. Other changes (another tab's, or another
member's) show when you come home, sign in, or reload, and a cord already in
the rail also catches up when you open it. A refresh keeps the loaded list
up; a failed load keeps its error through a retry, so the rail's retry,
shown while there's no list, stays mounted until the retry settles. Pages
keep their in-text links (log in, claim it) but no link lists of their own.
`/admin` nests its own section list in a `ColumnLayout` beside the rail.
The cord you're on nests its lines with how many are on each, from a watch
the rail holds while the line shows; a line deleted meanwhile ends its
watch, and the spaces load again. Its chat spaces show how many messages are
left to read in each, a plain count (the cap less one with a `+` past it,
since the server counts no further), named in the row's accessible name; a
cord whose spaces aren't nested shows a small dot while any of its chat
spaces has something unread, named "unread" too, and the cord you're on
shows none while its spaces are nested. While something unread mentions you,
a space's count reads `@3` (named "…, 3 unread, 1 mentioning you") and a
collapsed cord's dot becomes an `@` (named "…, unread, mentioning you"), bold,
no colour and no second badge. While you're on a line, the call bar
sits under the home link: the line and its cord, where the call stands, and
its controls, with a plain count of the messages that came while the line's
page wasn't open, linked to the line; a call the server ended says why there
until dismissed.

The state classes hold fuz_app `AsyncSlot`s (`KeyedAsyncSlot` for per-row
writes) over the `api`, each keeping its failure as fuz_app's `RequestError`
(the slots' default). A component words one where it renders, through
`use_format_cord_error` in `ui/cord_errors.ts` over fuz_app's
`format_request_error` and the texts in `fuz_app_texts_context`: a reason code
cord knows reads in cord's words (`CORD_REQUEST_ERROR_REASONS`; a revoke's own
in `CORD_INVITE_REVOKE_REQUEST_ERROR_REASONS`), any other failure as fuz_app's
words for its category. Never render a slot's `error` bare. The socket's
reasons and words live there too; a line text's and a chat message's sends
settle in their state classes, so their words are set there, over fuz_app's
English texts. Per-cord states drop responses for a cord they've moved off,
and their `fetch` is safe to call from an `$effect`; so is a `reset`, which
reads nothing trackably (fuz_app's slots included), so the root
layout's reset effect doesn't rerun on every write. `CordSpacesState`
(`ui/cord_spaces_state.svelte.ts`) answers by cord (`loaded_spaces`,
`get_space`), so a list left from another cord answers for none; a delete of a
space the server no longer has counts as done.

A cord's pages share a layout that owns one `CordPageState`
(`ui/cord_page_state.svelte.ts`: the cord, its members, and the viewer's
role, from the member list once loaded, else from the cord), provided
through `cord_page_state_context`. Its cord, role, and member-list views
answer only for the cord the route names, so a navigation to another cord
drops the last one's in the same update. The layout holds the session
gates, the not-found view, and the loading and error states, each titling
the page, and mounts a tab page only once the route's cord has loaded,
with the viewer's role in it; no tab page mounts, or fetches, against a
cord the route has left. The members page refreshes the list when it
opens, so a role changed elsewhere catches up there. The invites page
builds its own `CordInvitesState`. The invites and settings tabs show only
to owners and stewards, and their pages guard themselves too, fetching
nothing for anyone else.

The layout also loads the cord's spaces with the cord, and its
`CordSpaceTabStrip` renders the space tabs and keys `CordSpaceTabs`
(`ui/cord_space_tabs.svelte.ts`) to the viewer's account and the route's
cord. The space tabs work as an editor's file tabs, with its words: one
`preview` tab, which opening another space replaces, and `permanent` tabs
that stay until closed; the `selected` tab, the one showing, is the route's.
The strip is the management tabs (overview, members, then invites and
settings for owners and stewards), the permanent tabs in the order kept,
then the preview tab (italic); it never wraps, scrolling sideways with the
selected tab scrolled into view, and an edge fades while tabs are hidden
past it. Opening a space by URL (a link, a reload, a single click in the
rail or the overview) puts it in the preview tab unless it's permanent; a
double click on the preview tab, or on a space in the rail, keeps it, and
the space page's "keep as a permanent tab" button is the keyboard path.
Closing the selected tab goes to its neighbour (the next, else the
previous), else the overview, and focus lands on the selected tab. Permanent
tabs are remembered in `localStorage` per account and cord (every read and
write guarded; a blocked store keeps them for the page's life), and tabs of
spaces the cord no longer has drop whenever its list loads or changes. The
overview refreshes the space list when it opens.

The typed surface is generated: `action_specs.ts` lists every spec the
server mounts with every kind (the protocol actions and the room verbs
work only over `/api/ws`) and the notifications it pushes, and
`to_cord_action_specs` narrows it to a build's kinds for the client, and
`action_collections.gen.ts` / `action_metatypes.gen.ts` /
`frontend_action_types.gen.ts` generate the typed modules, the last the
`FrontendActionHandlers` map. A new spec group goes in `action_specs.ts` and
as a source row in `action_collections.gen.ts`, then `gro gen`.

Routes, prerendered anonymous and filled in client-side:

- `/` — the intro; signed in, your cords, and a create form for instance
  admins
- `/about` — about the project, with the fuz ecosystem links
- `/av` — the a/v check, for anyone: camera, mic level and spectrum, screen
  share, output and test tone, a recording, a WebRTC call to itself with its
  stats, and what the browser offers; all local, no server
- `/c/[cord_id]` — a cord's pages, as tabs: the overview (your role, and
  the cord's spaces; for owners and stewards, the add-a-space form, its
  kind chosen, open while the cord has none and behind a button after),
  `members` (the members, and leaving; for owners and stewards, banning, the
  former members, banned from there, and the bans list), for owners and
  stewards `invites` (invite links) and `settings` (rename), and the space
  tabs, each `/c/[cord_id]/s/[space_id]` (a line's page: who's on it, from a
  watch, before you join; join (disabled while the line is full), and once on
  it, the call's status, the mic, the camera, sharing your screen, leave,
  the stage while someone else shares, a tile for each camera on, the
  call's text, and who's speaking; renaming and deleting it for owners and
  stewards; a chat space's page: its messages, earlier ones as you scroll
  up, and the form to write one, with renaming and deleting it for owners
  and stewards; an id the loaded list lacks shows the not-found view);
  the one section not prerendered, so the web server must fall back to the
  build's `spa.html` for all of it
- `/join` — where an invite link lands (`/join#<token>`)
- `/login`, `/signup` — fuz_app's forms; signup is invite-gated by default
- `/account` — your account and sessions
- `/admin` — the gate (health probe, bootstrap, login), then invites,
  accounts, sessions, the audit log (live from `/api/admin/audit/stream`),
  and `/admin/cords`, the ops list

Library code imports relatively; routes and tests use the `#lib/*` subpath
import.

## Commands

```bash
gro check     # typecheck, test, gen --check, format check
gro typecheck # typecheck only (faster iteration)
gro test      # vitest, the unit project
gro gen       # regenerate the action_* modules
gro build     # the static frontend
```

For Rust, use cargo directly:

```bash
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo xtask check-release
```

`git add` and `git commit` are pre-approved here, at sensible stopping
points and following the ecosystem's commit conventions.

## Server runtime

`cordd` serves no static files: nginx serves the frontend in production,
and Vite in dev (pinned to port 5161, `strictPort`, the one origin the
dev env allows) proxies `/api` and `/health` to `cordd` on port 4061. Without
`DATABASE_URL` it runs boot-only (`/health` and `/`, through the same
stack). `FUZ_ALLOWED_ORIGINS` is required always, boot-only included, and
validated entry by entry (`fuz_http::AllowedOrigins::parse` — a blank value
or any malformed entry refuses the boot, naming each; a wildcard entry boots
only with `FUZ_ALLOW_ORIGIN_WILDCARDS=true`, boot-only included); with a
database, `SECRET_FUZ_COOKIE_KEYS` is required too, migrations run before
serving, and `cordd` refuses to serve unless Postgres's
`default_transaction_isolation` is `read committed`. The ICE
vars (`FUZ_ICE_URLS`, `SECRET_FUZ_TURN_SECRET`, `FUZ_TURN_TTL_SECONDS`)
are optional, read by the spine's `IceEnv` in the same env read
(`runtime::read_env`), boot-only included, so a malformed one refuses the
boot (exit `2`) even where no line is mounted; unset lists no servers. The
README's table lists every variable; spine-wide names stay unprefixed and
cord-only ones take `CORD_`. `CORD_TRUSTED_PROXIES` names the reverse proxy
whose `X-Forwarded-For` is believed, and is always required (unset refuses
the boot); `127.0.0.1,::1` is a local nginx, and `,` trusts
none. A proxy it doesn't name makes every caller share the proxy's IP, so one
client exhausts the per-IP budgets, invite redemption's included, for
everyone. Exit codes: `0` success, `2` the caller must fix something, `1`
everything else; `check-release` keeps fuz_audit's `0` clean, `65` a policy
violation, and `69`/`70` a tooling failure. Logs go to stdout in color
unless `NO_COLOR` is set; production sets `NO_COLOR=1` so journald gets
plain text.

The spine crates are path deps into a sibling checkout of the fuz Rust
workspace (paths in the root `Cargo.toml`); they aren't published, so cargo
resolves only with that checkout and a `pglet/` checkout beside it
(`fuz_testing` path-depends on pglet's server crate, and cargo loads it for
any build). GitHub CI's `rust` job checks out fuz and pglet at `main`
beside this repo and runs fmt, clippy, `cargo test` on pglet, the docs,
and `cargo xtask check-release`, then the PostgreSQL leg on a Postgres
service, beside the frontend check; a nightly workflow runs the
cross-backend suites on pglet and on PostgreSQL. `default-members` is
`cord_server` alone, so a bare `cargo build` never builds `testing_cordd`.
Crates opt into the workspace lints (`[lints] workspace = true`):
`unsafe_code` forbidden, clippy all/pedantic/nursery/cargo, and
`unwrap_used`/`expect_used`/`panic` at warn, allowed in tests by
`clippy.toml`. The clippy gate denies warnings, so `rust-toolchain.toml` pins
the toolchain.

## Deploying

`zap.ts` is the whole instance on one dedicated Debian 13 host (the nginx
recipe's rate-limit zone name is fixed, so two zap sites can't share one);
`DEPLOY.md` is the operator runbook. The domain, host, logins, certbot
email, and cookie keys are `zap.env('NAME')` references resolved from the
operator's gitignored `.env.production` (`.env.production.example`), so no
instance value lives in code. zap evaluates the config with a pinned `gro
eval`, which resolves the recipes through `node_modules`: the
`@fuzdev/zap` dev dependency installs from npm at an exact version, upgraded
deliberately since its recipes render what lands on servers. `gro check`
typechecks `zap.ts`; check eval and schema offline with
`zap config validate --env-file <file> zap.ts` (no host). The `zap` binary and
`gro` are built from source (see https://zap.fuz.dev/docs/install); keep the
binary on the same 0.x minor as the package.

What's cord-specific, beyond the stock fuz_app recipes:

- **The unit** runs the bare `cordd` (no subcommand) as the `cord` user,
  loopback port 4061, with its env from `shared/.env.production`; its one
  writable path is `~/.cord`, where `cordd` deletes the bootstrap token
  once claimed.
- **The env file** is `fuz_app_env_base` plus hand-written
  `FUZ_ALLOWED_ORIGINS`, `CORD_TRUSTED_PROXIES=127.0.0.1` (zap's
  trusted-proxies recipe only writes `FUZ_<infix>_TRUSTED_PROXIES`),
  `NO_COLOR=1`, and `FUZ_ICE_URLS=stun:<domain>:3478`.
- **coturn**, hand-written (zap has no recipe): cord's own
  `/etc/turnserver.cord.conf` (`stun-only` on 3478/udp over every IPv4
  and IPv6 address; no TCP, TLS, DTLS, or CLI; root's, 644, holding no
  secret) and a unit drop-in, `coturn.service.d/cord.conf`, pointing the
  package's unit at it, both written before the package so its postinst
  never starts the stock config (an anonymous TURN relay), which stays
  untouched; the unit enabled and restarted when either changes (Debian
  13's native unit ignores `/etc/default/coturn`); and 3478/udp through
  `debian_web_firewall`'s `allow_extra`. It relays nothing, so no TURN
  secret; what a relay instance needs (the shared secret, TLS on 5349, a
  relay port range zap's firewall rule can't express yet, `denied-peer-ip`)
  is `DEPLOY.md`'s.
- **nginx** falls back with `$uri $uri.html $uri/index.html /spa.html`:
  prerendered pages are `<route>.html`, `admin/` has no `index.html` (a
  `$uri/` entry would 403 on `/admin/`), and `spa.html` serves
  `/c/<cord_id>` and its tabs, and the SPA's 404. `/api/admin/audit/stream`
  rides the `/api` block too: the spine answers it with
  `X-Accel-Buffering: no`, and its keep-alive comment keeps an
  idle stream inside the block's 60s read timeout. `/api/ws` rides the
  `/api` block, whose upgrade headers carry it; the client's heartbeat,
  sent once either direction has been idle for `DEFAULT_HEARTBEAT_INTERVAL`
  (checked every half interval), keeps a frame each way inside its 60s read
  and send timeouts, and inside `cordd`'s own receive timeout
  (`cord_socket.svelte.test.ts` pins both). The `/api` rate limit counts the
  upgrade, not the requests sent over the socket after it.
- **The deploy** builds locally (`cargo xtask check-release`, the release
  `cordd`, `gro build`, then the binary into `dist_artifacts/`, after
  `gro build` since it deletes `dist_*`) and gates on `/ready`. A rollback
  doesn't undo migrations, so they stay additive, except
  `cord_steward_role_rename`, which fences rollbacks.

## The static site

cord.fuz.dev is this same frontend built with `PUBLIC_CORD_SITE=true`
(`npm run build:site`) and deployed to GitHub Pages's `deploy` branch with
`npm run deploy:site` (`gro deploy`). It has no server and never points at
one. `src/env.ts` declares the flag, a static public var that refuses
anything but `true`, `false`, or empty, and `vite.config.ts` reads it the
way SvelteKit does. With it on:

- only `CORD_SITE_PATHS` (`cord_site.ts`: the intro, about, and the a/v
  check) prerender, and an unseen site route still fails the build;
- the `reroute` hook sends every other path to a route-less one, so an
  instance's pages are a 404 on the server and in the client alike;
- the adapter writes `404.html` (Pages' fallback) in place of `spa.html`,
  plus `CNAME` and `.nojekyll`, which only this build ships;
- the root layout never checks a session, so the rail keeps the links both
  shapes share and nothing requests `/api`; the home page names the repo
  instead of the session.

The instance build is unchanged when the flag is unset. A new site page goes
in `CORD_SITE_PATHS` and needs a link the crawler can follow.

## testing_cordd

The same `run_app` with the test-only pieces: `fuz_testing`'s fast hasher,
disabled rate limiters (the room limiter aside), a daemon token under
`CORD_DAEMON_TOKEN_DIR` (required), `_testing_reset` (a fresh keeper, then a
truncate of cord's tables, the mounted kinds' (chat's), and the cell tables,
and every line's seats and watches and every cord room's subscriptions
dropped unannounced),
`_testing_drain_effects` (a real barrier, since every spine audit emitter
tracks its in-flight writes), `_testing_db_invariants` (the auth schema's
invariants, which the cross-process setup checks after each test),
`_testing_shorten_credential_expiry` (an account's credentials expiring
seconds from now, for the spine's credential-deadline suite),
`_testing_credential_read` and `_testing_origin_check` (the credential and
origin readers the spine's conformance suites drive),
`_testing_flood_notifications` (the outbound-overflow burst), and cord's
`_testing_cord_invite_expire`. Its two action seams are `RunAppOptions`
fields `cordd` passes as `None`, both typed by the spine:
`extra_action_specs_factory` (given the app and the spine's runtime) mounts
the `_testing_*` actions after cord's own, and `final_action_specs_factory`
(given the assembled spec list) mounts `_testing_action_manifest` last, so
the manifest reports every method mounted above it. Its `invite_sweep` is
`Off`, so no sweep pass writes beside the suites (the database suites drive
the passes directly). It mounts every space kind unless `CORD_TESTING_KINDS`
names the ones to mount (comma-separated kind names, or `none`; a blank
value, an unknown name, or a repeat refuses to start, exit `2`), read before
`db-status` so the report follows it; the `_testing_reset` truncate takes the
mounted kinds' tables only. `cordd` reads no such variable. It binds
`127.0.0.1:4161`. **Every cord table goes in the `_testing_reset` truncate**,
or rows outlive a test. Never ship it: it is the only runtime
dependent of `fuz_testing`, and `cargo xtask check-release` fails if `cordd`
reaches `fuz_testing` or `fuz_audit` (the `testing_` prefix exempts
`testing_cordd` by name; `cord_server` takes `fuz_testing` as a
dev-dependency for its database suites, an edge the audit ignores).

## Testing

`gro test` runs the in-process vitest `unit` project: the twins
(`cord_action_specs.test.ts`, the reaction palette among them,
`cord_roles.test.ts`, `cord_text.test.ts`), the
generated surface (`action_specs.test.ts`; `to_cord_action_specs` in
`cord_action_specs.test.ts`), and the state classes (a chat space's paging,
its `seq` order, its sends, and its live merge among them: pushes, nonces,
retries, catch-up, and the held gap, its read marks, its divider, and where
it opens, and its revisions: the higher revision kept, a push below the loaded
window dropped, pushes waiting for a page on its way, and the edit and delete
state; its reactions (`cord_chat_state.reactions.svelte.test.ts`): the higher
`reaction_revision` kept in every arrival order, body and reactions merged
apart, a tombstone showing none, reaction pushes held, dropped, and kept for a
message still to come, and `react`'s answers and refusals; the call's
reactions to a line's text (`cord_call_state.svelte.test.ts`): applied to the
text a reaction names, a spoofed sender, an unknown key or reactor dropped,
one reactor's on and off and two reactors', your own shown at once and taken
back with words when it doesn't go through, never unread, kept across a
rejoin and cleared at the call's end; the
subscriptions, over a fake of their verbs and over the socket, a reaction
push reaching only its space's reaction listeners; the
read state's loads, push counts (out of order, edits, and deletes included),
mention counts, and marks; and the spaces list leaving out an unmounted kind),
a log's place-keeping and its mention runs (`cord_message_log.test.ts`), a
reaction's names in words, repeated stand-ins collapsed by kind
(`cord_reactions.test.ts`), the
mention picker's query, insert, and candidates (`cord_mention_picker.test.ts`,
which reads each pick back through `cord_text_mentions`), the text draft (an
edit's kept one included), the call's wire (`cord_line_wire.test.ts`: a
text's key, read leniently, and the reaction envelope, off-palette and
malformed ones dropped, neither read as the other), the
words for a failure and for a call's
or a watch's end (`cord_errors.test.ts`; `src/test/ui/cord_error_text.ts` words
a slot's failure for a state class's test), the socket (its re-checks, reopens,
and waiting requests), and the RPC client's routing and push dispatch
(`src/test/ui/`: the socket over real `FrontendWebsocketClient`s on fuz_app's
mock sockets, `socket_clients.ts`, and `FakeTimers`; the state classes over
fuz_app's `create_stub_api`). Its setup files are `src/test/log_off.ts`, which
turns every `Logger` off so a run's output is the tests', and
`src/test/logged_error_gate.ts`, which installs fuz_app's logged-error gate: a
test fails on any error it logs, through a `Logger` that's off included, unless
it declares it (`expect_logged_error` for one it provokes, `allow_logged_error`
with a reason for one it tolerates). A test file is named for its module,
`.svelte.` included (`ui/cords_state.svelte.test.ts`).

Every database test opens a database of its own through the spine's
`fuz_testing::fresh_test_db`: an in-process pglet server by default, so
`cargo test --workspace` runs them with nothing to set up, or, with
`FUZ_TEST_POSTGRES_URL` naming a PostgreSQL server and a role with
`CREATEDB`, a database created and dropped there per test. Rust unit tests
live in `#[cfg(test)]` modules; `router.rs`'s redeem-budget test drives the
dispatcher over a bare database. The suites in `crates/cord_server/tests/`
are `schema_ready.rs` (the drift guards of the base fixture and each kind's
fragment), `kind_schemas.rs` (a test-only kind's namespace migrating and
expected only while mounted, and left in place when unmounted; and through
`build_router`, chat's tables migrating and failing `/ready` when one of
their columns goes, or not migrating unmounted), `columns.rs` (the column
projections, over the full chain with every kind mounted), `cords.rs`,
`cord_members.rs`, `cord_invites.rs`, `cord_newcomers.rs`, `cord_spaces.rs`,
`cord_lines.rs` (the line authorizer, a token refused join and watch on a
socket, and the evictions through the dispatcher), `cord_kinds.rs` (lines
unmounted: no room verbs, a line reading as no space, the member verbs still
committing, and a chat space created and deleted beside hidden lines that
still count toward the cap; chat unmounted, an accept committing with no read
marker set), `cord_chat.rs` (chat spaces' messages: the round trip, `seq`
gap-free under concurrent writes, paging both ways, the body rules, the masks,
a removed member refused, a purge keeping its author's messages, a nonce
making a create idempotent and purged authors' nonces never colliding; edits
and deletes: an edit keeping the prior body and bumping `revision`, a
tombstone keeping its place with its revisions dropped, the no-op repeats, a
nonce's repeat answering a tombstone, who deletes whose by the tiers with each
moderated delete audited, only the author editing, the masks and a message the
space doesn't hold, and a removed author refused; and, on PostgreSQL only, a
write and a purge of its author each waiting the other out, an author's edit
and a moderator's delete each against a purge of the author, an edit and a
space delete each waiting the other out at the counter, and a repeated
nonce waiting at the counter for the first; and read state: a
marker round trip, only forward and clamped to the newest message, unread
counts leaving out the reader's own and deleted messages, capped, over live
chat spaces only, the masks, a removed member refused, a purge taking the
markers, and a joiner, through an ordinary or a newcomer link, starting read
through, a returning former member moved forward; and mentions: stored and
answered by create, list, and a nonce's repeat, the author's own account, a
stranger, a former member, and an unknown name left out, every live actor of a
name in the cord mentioned, the cap, an edit recomputing (the same body and
mentions a no-op, the same body reaching a newcomer a change), a delete and a
purge dropping the rows, and the unread `mentions` count past the marker and
capped; and, on PostgreSQL only, a write mentioning a member and a purge of
that member each waiting the other out; and reactions: added and removed,
answered and listed in the palette's order with their actors in order, the
repeats a no-op, anything off the palette refused at params, the masks, a
tombstone taking none, a delete dropping them and bumping
`reaction_revision`, an edit leaving them, a purge taking the reactor's
without a bump, and a removed reactor refused, their reactions kept; and, on
PostgreSQL only, a reaction and a purge of the reactor each waiting the other
out, and a moderator's delete and a purge of a member who reacted and is
mentioned each waiting the other out), `cord_rooms.rs` (the cord
rooms through the dispatcher, each subscription on a connection
the test reads: a subscribe answering the caller's cords only and refusing a
token, a subscribe past the cap refused and admitting none, a message
reaching every subscriber once, its mentions included, a nonce's repeat
publishing nothing, an edit and a delete each reaching every subscriber and a
no-op change none, a reaction added and removed each reaching every
subscriber as the message's reactions and a repeat none, a
publish waiting while a removal holds the cord's guard and then missing the
evicted, remove, leave, and ban ending subscriptions so nothing written
after reaches them, and an unsubscribe),
and `cord_rpc.rs` (every cord verb through `build_router`'s assembled
router: its auth spec, its params, and per family an admitted caller and the
IDOR mask; the WebSocket-only subscriptions answering as no mounted method),
sharing `tests/common/` (the fresh database, the actor and grant seeding,
`in_tx!`, the lock-wait observers, the recording closer, and the
`columns.rs` assertion come from the spine's `fuz_testing`, and `Remover`
runs the spine's own removals, the purge, the soft delete, and the grant
revoke, through their exported phases (`fuz_auth::account_purge_lock` and
`account_purge_cascade`, and their delete and revoke twins), so a race test
races the spine's own lock order and can hold a purge between its phases);
each module doc lists what it covers. `request_reads_census.rs` holds
`clippy.toml`'s disallows of axum's lenient query and path readers in place
(the spine's shared census), and `rate_limit_census.rs` the spine's rate
census over the specs `cordd` mounts (`router::cord_server_action_specs`):
every spec with side effects or callable without an account carries a rate
class or a reasoned exemption; `id_access_census.rs` the spine's id-access
census over the same specs: every id field a spec takes declares how its
access is checked; `pool_census.rs` the spine's pool census over the same
specs, on a pool of one client with a silent caller: none waits on a second
client before its first answer; `id_seeding.rs` the spine's seeded-foreign
runner over the same specs: each masked id answers another cord's row as it
answers a nil id. `transaction_isolation.rs` boots `cordd`'s router on a
database set to `repeatable read` and asserts the refusal comes before any
migration. `cordd_args.rs` needs no database: the real binary's command line
and its start-failure exit codes.

A test of what only PostgreSQL has (a lock wait seen through
`pg_stat_activity`, `ALTER DATABASE … SET`) opens its database with
`DB.postgres_only().open()` (`TestEngine::Postgres`) and carries
`#[ignore = "postgres-only: <why>"]`; one waiting on a pglet feature
carries `#[ignore = "pglet: <feature>"]` and the same engine. The
PostgreSQL leg runs everything:

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres cargo test --workspace -- --include-ignored
```

Regenerate `expected_schema.json` and the kinds' fragments after a
migration change on the default engine (the column map is the same on
either):

```bash
UPDATE_SCHEMA_READY=1 cargo test -p cord_server --test schema_ready
```

GitHub CI's `rust` job runs the PostgreSQL leg on a Postgres service
(`-p cord_server`, the crate with database tests); `xtask`'s
`tests/db_suite_lists.rs` holds that `-p` list to the crates with database
tests.

A run killed before its tests' drops ran leaves `fuz_testing_*` databases
behind; drop them by that prefix.

The `cross_backend_rust` vitest project runs
`src/test/cross_backend/*.cross.test.ts` over real HTTP against a spawned
`testing_cordd` through fuz_app's cross-backend harness; each test fires
`_testing_reset`. Its global setup builds the binary first (its
`cargo_binaries` entry, with `-p` since `default-members` excludes it;
`FUZ_TESTING_NO_REBUILD=1` skips the build) and opens its database: a
`pglet_server` of its own, built in cord's Cargo workspace, or under
`FUZ_TEST_POSTGRES_URL` a PostgreSQL database `fuz_testing_cord_rust`
dropped after the run. It's gated behind `FUZ_TEST_CROSS_BACKEND`, so a bare
`gro test` skips it. `spine_suites` runs fuz_app's shipped spine suites in
one `describe_spine_cross_suites` call, gated on the mount flags
`cord_backend_config.ts` states, with the suites cord can't run excluded
with their reasons (the rooms suite among the capability skips: it drives
the spine's test room authorizer, which cord doesn't mount, so `rooms` is
`false` and `testing_cordd` mounts no `_testing_room_evict` or
`_testing_room_publish`), and the rate
census over the live manifest, its `rate_limit_exemptions` the same table as
`rate_limit_census.rs`'s, and the id-access census over the declared surface,
its tables in `cord_id_access_tables.ts` (`src/test/id_access_census.test.ts`
runs the same census in `gro check`), and the seeded-foreign id runner over
`cord_id_seeders.ts` (`id_seeding.rs`'s twin); `auth` covers what those leave
out (the one-shot bootstrap, the instance-admin RPC and audit stream gates
for a member and a bearer token), `cords` the cord verbs, `cord_members`
invite links and members, `cord_newcomers` newcomer links, `cord_spaces` the
space verbs, `cord_chat` the chat verbs (a message written and read back over
HTTP and over `/api/ws`, paging, a token refused on create, edit, delete, and
both reaction verbs, reactions added over both and removed, in the palette's
order, anything off the palette refused, and a delete dropping them,
an author's edit and delete and an owner's delete of a member's message, a
member's own read mark and unread counts, which a token reads and sets, a
message's mentions and each reader's mention count, an edit re-reading them,
and the masks), `cord_lines` the room verbs over a cord's lines (joining, the
ICE servers a join answers, which the config's `extra_env` sets, a token
refused,
the mask, the cap, and eviction), `cord_subscriptions` the cord rooms over
`/api/ws` (two members' sockets each hearing a message once, the author's
included, its mentions with it, a cord not theirs left out, a token refused, a
removed member told `room_watch_ended` and hearing nothing after, a nonce's
repeat pushing
nothing, an edit and a delete each pushed as a higher revision, a reaction
pushed to two members' sockets once and a repeat not at all, an
unsubscribe, and the client's `CordSubscriptionsState` and `CordChatState`
over a socket catching up on a message written before the subscription and
taking one pushed after, showing the latest of an edit and a delete whatever
order their pushes are taken in, and editing and deleting its own, showing
the newer of two reactions' pushes taken in reverse and reacting through it,
and the client's `CordChatReadState` counting pushed messages and mentions and
clearing once marked read), and `cord_socket` cord verbs over
`/api/ws`, end to end (the socket itself, its upgrade and every 4001 close,
revocation and expiry alike, is the spine suites'); `action_manifest` holds
`all_cord_action_specs` to the registry `testing_cordd` mounts (each method's
input shape, auth, side effects, rate-limit class, id access, and transport,
the room verbs and subscriptions `ws`), the protocol and `_testing_*` actions
aside (`assert_frontend_specs_registered`). The config is
`cord_backend_config.ts`, the declared surface `cord_surface_spec.ts`, the
shared steps `cord_cross_helpers.ts`.

The `cross_backend_rust_no_kinds` project runs
`src/test/cross_backend/no_kinds/` against a second `testing_cordd`, the same
binary from the same global setup, built once, spawned with
`CORD_TESTING_KINDS=none` over a database of its own (under
`FUZ_TEST_POSTGRES_URL`, `fuz_testing_cord_rust_no_kinds`): every kind's
verbs answer as a method no server mounts (`method_not_found`) anonymous,
over a session and a token on HTTP, and over `/api/ws`; space create refuses
every kind as it refuses one it doesn't know; a subscription to a cord
still works; the registry equals
`to_cord_action_specs` for no kinds; `_testing_reset` empties it; and
`/ready` passes with no `cord_chat` table in the database.

```bash
npm run test:cross   # FUZ_TEST_CROSS_BACKEND=1 vitest run --project 'cross_backend_rust*'
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npm run test:cross   # on PostgreSQL
```
