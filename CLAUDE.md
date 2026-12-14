# cord

> Cord is a self-hosted place for your people: a family, a friend group, a
> club, a team. Voice, video, and screenshare rooms, live chat, and forums,
> with your Bluesky and ActivityPub feeds and the RSS, Atom, and JSON Feed
> sources you follow, in one instance you run yourself.

**Status: early.** The design is settled and implementation is underway: a
SvelteKit static frontend over `cordd`, an API-only Rust server on the fuz
spine. Working now: accounts, cords, members, bans, and invite links
(newcomer links included); a cord's spaces, lines and chats; on a line,
voice, camera, screenshare, and text with reactions, browser to browser
over WebRTC (a full mesh, over the operator's STUN and TURN servers), text
relayed and never stored; in a chat, persisted messages arriving live, read
state and unread counts, edit and delete (moderated by the member tiers),
`@username` mentions with a picker, reactions, and files (images inline,
anything else a download; a deleted message's bytes are erased by a
scheduled sweep once no message carries them); an opt-in online roster, per cord, in the
rail and on the members tab; and in a forum, threads by recent activity or
newest, each on a page of its own with its replies nested under what they
answer, counts and times changing as they're written, and new replies, new
threads, and the order waiting behind a button that counts them, so nothing
moves under a reader. The README's "What's here
today" is the user-facing list. Don't describe planned features as working.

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
  rules for text a member writes, a line's, a chat message's, and a forum
  post's, and their twin; `cord_text_word_chars.ts` holds the letters, marks, and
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
  rail's, each cord's presence set watched and held on the socket's current
  connection through fuz_app's `PresenceClient`, who's online there, and
  the routing of their pushes),
  `cord_presence_state.svelte.ts` (the member's roster setting: the flag
  and each cord's override), `cord_online.ts` (who's online, named and
  ordered), `cord_chat_read_state.svelte.ts` (the reader's place in each
  chat space of the rail's cords, and what's left to read there),
  `cord_page_visibility.svelte.ts` (whether the page is visible),
  `cord_names.ts` (a member's name as shown, the stand-in words for an
  unknown or former one, and `to_cord_isolated`, the
  bidi isolate a name takes inside an accessible name, a title, or a built
  string), `cord_space_audience.ts` (who sees a space, in words:
  "everyone in this cord", or the members chosen, named and then counted, and the cord's
  owners and stewards) and `cord_space_audience_state.svelte.ts` (the
  restricted spaces' lists in view, their changes by deltas, and the
  cord's members the cord layout lends the rail to name them),
  `cord_message_log.ts` (how a message log keeps the reader's place),
  `cord_forum_tree.ts` (a thread's posts as a tree: merged by id, each
  post's replies in `seq` order, the posts waiting outside it, where the
  next page reads from, and the replies laid out to the indent cap),
  `cord_forum_thread_list.ts` (a forum's thread list: the newer of two
  copies, the orders, and what putting it in order changes),
  `cord_forum_threads_state.svelte.ts`
  (an open forum's thread list, what's waiting to change it, and starting a
  thread), `cord_forum_sends.ts` (what a forum's forms send: the title and
  post checks, and `CordForumNonces`, the nonces they send under) and
  `cord_forum_thread_state.svelte.ts` (an open thread: every page of its
  posts, the ones waiting, and replying), `cord_catch_up.svelte.ts` (when
  an open chat space, a thread list, or a thread reads what it could have
  missed), `cord_waiting_toast.ts` (what the
  toast over them says, and how it keeps clear of a focused control),
  `cord_marks.svelte.ts` (which of a page's items are marked, until they've
  been seen),
  `cord_attachments.ts` (a chat message's files on the client: the checks
  a file passes as it's added, its declared content type, whether it shows
  inline, and its size in words) and `cord_attachment_uploads.svelte.ts`
  (a chat form's files: their uploads, one at a time, over an injected
  transport, the browser's an `XMLHttpRequest`, and the nonce their message
  is sent under, kept while the form holds what was sent),
  `cord_reactions.ts` (the palette's names in words, and a reaction's
  accessible name),
  `cord_mention_picker.ts` (the mention picker's rules: where an `@`
  being typed opens it, the members offered, and the text once one is
  picked), `keyboard.ts` (`is_key_composing`, the keys an input method
  holds), `cord_errors.ts` (refusal reasons to words, the socket's and the room
  verbs' included, a call's or a watch's end, and a line text's and a chat
  message's refusals),
  `route_params.ts`, `double_click.ts`, the `*_state.svelte.ts` classes,
  and the components (`CordNav`, the rail; `Tabs` and `Tab`, the route
  tabs, a cord's space tabs among them, which `CordSpaceTabStrip`
  renders; `CordNameForm`, for cord and space names;
  `CordNavRoster`, who's online under the rail's cord, and
  `CordOnlineMark`, the ring beside someone online; `CordPresenceSetting`,
  the account's roster setting, and `CordPresenceCordForm`, a cord's
  override on its overview;
  `CordSpaceAudience`, a space's "Seen by …" line and its full list,
  `CordSpaceAudienceForm`, changing who sees it, `CordMemberPicker`, the
  boxes it and the add form share, and `CordAudienceGlyph`, the figure a
  restricted space carries beside its words; `CordMembers`,
  `CordFormerMembers`, `CordBans`, `CordInvites`, `CordInviteForm`,
  `CordNewcomerForm`; `CordLineSpace`, `CordChatSpace`, and
  `CordForumSpace`, each kind's part of a space's page; `CordForumThread`,
  a thread's page, and `CordForumThreadForm`, starting a thread;
  `CordWaitingToast`, the button that counts what's waiting and puts it in
  place, `CordMark`, the fading mark on what it put there, and
  `CordCatchUpNotice`, the line saying a catch-up failed, which keeps its
  room once it has shown, and `CordForumBackLink`, the way back to the
  forum from a thread;
  `CordMessageLog` and `CordMessageForm`, the log and the form a line's
  text and a chat space share (the form a forum's replies too, with Enter
  a new line), and
  `CordMentionPicker`, the members a chat form offers for an `@`;
  `CordAttachmentPicker`, a chat form's files before they're sent, and
  `CordMessageAttachments`, a chat message's files in the log;
  `CordReactionChips` and `CordReactionPalette`, a message's reactions
  and the palette to add one, which a chat message and a line's text
  share;
  `CordCallControls`, the mic, camera, share, and leave buttons the call
  bar and the line's page share, `CordLineMember`, a row of the line's
  page, `CordLineTile`, a camera on it, `CordLineStage`, the peers'
  shared screens on it, and `CordLineText`, the call's text and its
  form, in the line's words; `ChoiceButtons`, one of a few picked from
  buttons in view; `MediaCheck` and its `Media*` parts, the a/v check, over fuz_ui's browser media: `LocalMedia` for the mic,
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
- `static/logo.svg`, `static/favicon.png` — the logo: two socket faces, a
  plug reaching toward each, and one looped cord, in teal; drawn from
  `logo_cord` in `@fuzdev/fuz_ui/logos.ts`, its source, and changed with it
- `src/env.ts` (`PUBLIC_CORD_SITE`), `src/hooks.ts` (its `reroute`),
  `src/lib/cord_site.ts` — the static site (see The static site)

`cord_server`'s modules (each module doc holds the detail):

- `main.rs` (`cordd`, `cordd db-status`; the strict command line — anything
  else exits `2`), `runtime.rs` (`run_app`, `RunAppOptions` with the space
  kinds mounted, the env — the spine's `BaseServerEnv` with
  `FUZ_TRUSTED_PROXIES` — `CordFactsDir`, where a chat message's files go
  (`~/.cord/facts` for `cordd`), and `extra_upkeep`: the invite sweep, the
  attachment sweep, and the fact store's orphan-temp sweeper, run with the
  spine's auth cleanup beside
  the server and joined on shutdown; the auth cleanup closes the sockets and
  audit streams of each expired session it deletes), over the spine's server toolkit (`fuz_actions::server`: signals,
  the READ COMMITTED boot check before migrations, the shutdown close — a
  1001 to every live WebSocket and the end of every audit stream — and
  drain), `app.rs` (`CordApp`, the composition root over the spine's
  `AppBackend`, and `CordFacts`, its fact store over the facts directory)
- `router.rs` — the routes, the `fuz_http::compose_stack` groups (one
  `api` group and the fallback, both capped at 1 MiB, and with chat the
  `attachments` group, whose handler caps its own body; all origin-checked,
  so every path refuses a foreign `Origin`, and the capped ones answer a
  declared over-cap body with `413` first), the spec (`cord_backend_spec`:
  the migration chain, the base one (the spine's auth, cell, and fact
  namespaces, then `cord`) and each mounted kind's namespace, and what `/ready`
  expects, the base fixture merged with each mounted kind's fragment),
  action registry, and the `__Host-cord_session` cookie
- `roles.rs`, `cord_authz.rs` — the cord roles; the exact-scope predicates
  and member rules (pure)
- `cord_queries.rs`, `cord_actions.rs` — cords, and the helpers the other
  action modules share (audit, the fresh manager-role gate)
- `cord_member_queries.rs`, `cord_member_actions.rs` — membership, the
  live-grant SQL builders, the cord lock, the ban verbs, and
  `query_cord_may_moderate`, whether a manager may take down another
  member's words
- `cord_ban_queries.rs` — the `cord_ban` table
- `cord_space_queries.rs`, `cord_space_actions.rs` — a cord's spaces and
  their cap, and the kinds' mount set (`CordKindMounts`)
- `cord_space_gate.rs` — the gate pair every read and write of a kind's
  space passes (a live member of the cord, then a live space of that kind
  they may see), with `CordSpaceGateError`, which each kind's error converts
  from; `cord_space_write.rs`, the steps every write takes over it (the
  account, the gate, the counter, the audience re-check), in an order its
  types hold; `cord_space_counter_queries.rs`, the counter each persisted
  kind numbers its rows by, and reading a space through for its members
- `cord_mention_queries.rs` — a body's `@username`s resolved against the
  members who may see the space, and `CORD_MENTION_MAX`;
  `cord_reactions.rs`, the reaction palette; `cord_nonce.rs`, the nonce
  rule; `cord_attachments.rs`, the rules a file follows (size, count,
  name, content type, inline) and possession, the check a write naming
  files makes — each every kind's
- `cord_chat_queries.rs`, `cord_chat_actions.rs` — chat spaces' messages,
  their reactions, and read state, through the gate pair, and `CordChat`,
  the chat kind's state on `CordKinds`
- `cord_forum_queries.rs`, `cord_forum_actions.rs` — forum spaces: the
  `cord_forum_space` counter, made and dropped with the space and locked by
  a visibility change, and the threads and posts it numbers, through the
  gate; the thread and post verbs, and `CordForum`, the forum kind's state
  on `CordKinds`
- `cord_chat_attachment_queries.rs`, `cord_chat_attachment_routes.rs` — a
  chat message's files: the `cord_chat_attachment` table, and the upload
  and read routes
  (`/api/attachments`), outside the action registry;
  `cord_chat_attachment_sweep.rs`, the scheduled pass that erases the
  files no message carries
- `cord_read_marker_queries.rs` — the `cord_read_marker` table, each
  actor's place in each space
- `cord_text.rs` — the rules for text a member writes (trim, length,
  blank, `validate_cord_text_body`, the one body rule each kind bounds,
  and the `@username` tokenizer), the TS `cord_text.ts`'s twin;
  `cord_text_word_chars.rs`, the Unicode letters, marks, and digits a
  username can't sit beside, the TS `cord_text_word_chars.ts`'s twin
- `cord_kinds.rs` — `CordKinds`, the mounted kinds' state on `CordApp`,
  their own verbs, and the hooks the member and space verbs call after
  commit
- `cord_sets.rs` — `CordSets` on `CordApp`, every cord's presence set
  whatever the kinds: the registry, the spine's presence verbs over cord's
  authorizer, the publish, the hide's withdrawal, and the removals'
  eviction behind the spine's publish fence
- `cord_presence_queries.rs`, `cord_presence_actions.rs` — the roster
  setting: the `cord_presence` and `cord_presence_cord` tables, the read a
  roster's holds are authorized by, and the get and set verbs
- `cord_lines.rs` — the lines as the spine's rooms: `CordLines` (the room
  registry, on `CordKinds` when lines are mounted, and the ICE
  servers its joins answer), the room verbs with join and watch
  session-only, the authorizer, and the evictions
- `invite/` — `queries.rs` (links), `redemption_queries.rs` (newcomer
  redemptions), `sweep.rs` (the invite sweep), `actions.rs` (the verbs)
- `migrations.rs` — the `cord` namespace, the kinds' own (`cord_chat`,
  `cord_forum`), and their column projections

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
  set: `line`, `chat`, and `forum`). A space names no actor, as its cord doesn't:
  `updated_by` stays `NULL` through rename and delete, and the audit
  events are the record, so no purge reaches the row. The cord's three
  role-shaped grants are stamped on it, scoped to the cord, the member one
  only while the space is open (§Invariants, per-space visibility). Owners
  and stewards create, rename, restrict, and delete; members list. A space
  is always named with its cord, and one that isn't a live space of that
  cord is `cord_space_not_found`, but only after the IDOR mask. Space names
  share the cord name rules and validator, with their own length.
  (`cord_space_queries.rs`)
- **Per-space visibility.** A space is open to everyone in its cord, or
  restricted (`restricted` in its cell's `data`, absent reading as open):
  then it's seen by the members listed on it (`cord_space_member`, one row
  per space and actor, in the base `cord` namespace, no `added_by` so a
  purge never writes it) and by the cord's live owners and stewards,
  always; a restricted space nobody is listed on is its managers' alone. A
  restricted space carries no member viewer cell grant (dropped when it's
  restricted, stamped again when it opens; never stamped when it's created
  restricted), so the spine's view paths admit only its managers.
  `cord_space_visible_sql` (`cord_space_queries.rs`) is the one predicate,
  and every read of a space for a member goes through it: the space list,
  one space (the chat gates' read, so every chat read and write and the
  unread counts), and the line authorizer. Someone who may not see a space
  reads it as missing: `cord_space_not_found` after the cord's mask, a
  line's `room_not_found`. A list names live members of the cord, any role
  (a listed steward keeps the space after a demotion); naming anyone else
  is `cord_member_not_found`, after the space's mask. Owners and stewards
  write the list by deltas (`cord_space_member_add`,
  `cord_space_member_remove`, at most `CORD_SPACE_MEMBER_IDS_MAX` actors,
  each answering the list as it stands; one already on, or not on, changes
  nothing) and set the flag through `cord_space_update` or at
  `cord_space_create` (whose `actor_ids` come only with `restricted`).
  Opening a space keeps its list, the managers' draft for restricting it
  again: `cord_space_member_list` answers an open space's list to managers
  only, empty to anyone else, and a restricted one's to everyone who sees
  it. Someone who comes to see a chat space (added, the space opened, or
  promoted from member past its list) starts read through its newest
  message (`CordKinds::space_viewers_gained_rows`, the forward-only marker
  upsert, in the change's transaction). Remove,
  leave, and ban drop the actors' list rows in their transaction (every
  actor of a banned account), so someone back through a link sees no
  restricted space they were on; a purge takes them with the actor. A
  soft-deleted actor's row stays: it admits no one (every reader is a live
  member first), is shown nowhere (the list answers live members), and
  can't be removed by name (the list verbs name live members only), and it
  admits them again on an undelete, as their grants do. The list verbs are
  audited (`cord_space_member_add` and `cord_space_member_remove`, with the
  actors they changed, ids only, when
  they changed any), and the flag is in `cord_space_create`'s and
  `cord_space_update`'s events. Who sees a space also bounds what reaches
  them live: a chat or forum write in a restricted space pushes to its
  viewers alone (§Invariants, the cord sets), a mention reaches only someone
  who may see the space (§Invariants, chat spaces), and someone a change
  closes a line to loses their seat and watch on it, told `access_ended`
  (§Invariants, lines are rooms). A demotion from owner or steward to member closes every
  restricted space the member isn't listed on, as a list removal would. Any
  change to a cord's spaces or to who sees them (create, rename, delete,
  the flag, a list change that changed anyone, a demotion that closed a
  space, a promotion in a cord holding a restricted space) publishes
  `cord_spaces_changed` (`{cord_id}`, nameless) to the cord's whole push
  room once it commits, so a client refetches its spaces and counts.
  (`cord_space_queries.rs`, `cord_space_actions.rs`)
- **Kinds mount at runtime.** A binary names the space kinds it mounts
  (`RunAppOptions.kinds`, a `CordKindMounts` with a field per kind;
  `cordd` mounts every kind, and `testing_cordd` every kind unless
  `CORD_TESTING_KINDS` names fewer), and `CordApp` holds each
  mounted kind's state in `CordKinds`, none for a kind left out. A
  kind's own verbs mount with it. The member, invite, and space verbs name no kind:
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
  the room notifications only lines send (`room_member_state`,
  `room_message`), chat's verbs, `cord_chat_event`, and
  `cord_chat_reaction_event`, and the forum's verbs and
  `cord_forum_event`; a line's room verbs and every room
  notification are a line's alone, and the presence verbs and
  notifications, a cord's set's, mount whatever the kinds), while the
  generated typed surface stays the full list. The handle carries them as `CordRpc.mounts`.
  A space's `kind` is closed on the way in (`cord_space_create` takes a
  `CordSpaceKind`) and any string on the way out (`CordSpaceJson`), so a
  client parses a list holding a kind it has never heard of.
  `CordSpacesState` keeps only the spaces of kinds it knows and mounts
  (`is_cord_known_space`, narrowing to `CordKnownSpace`, the type the
  views take), so a space of another kind, known or not, is no space to the
  rail, the tabs, and the space page (its not-found view), even from a
  server that mounts more or knows kinds this build doesn't; the overview
  offers the kinds both mounted and shown here (`cord_space_addable_kinds`,
  passed to the add form), and no form when there are none. Without lines
  the root layout makes no `CordCallState` (`cord_call_state_context` is
  unset) and passes no room handlers, so the rail has no call bar and watches
  nothing. (`cord_kinds.rs`,
  `cord_space_queries.rs`, `action_specs.ts`, `ui/rpc.ts`,
  `ui/cord_spaces_state.svelte.ts`)
- **Forum spaces.** A forum space is a space of kind `forum` with a
  counter row in `cord_forum_space` (the `cord_forum` namespace, the shape
  of chat's counter), made in the transaction that creates the space and
  dropped in the one that deletes it (`CordKinds::create_space_rows`,
  `delete_space_rows`); a visibility change locks it `FOR UPDATE` after
  the space's row, as it locks a chat space's (`lock_space_audience`).
  It keeps nothing of a member or a new viewer. Its threads are
  `cord_forum_thread` rows (a title under the cord name rules, at most
  `CORD_FORUM_THREAD_TITLE_LENGTH_MAX`), and what's written in them
  `cord_forum_post` rows: each thread's opening post, which the thread's
  create writes with it, and every reply, naming the post it answers
  (`parent_id`, the opening post's alone null) and carrying its `depth`
  (`0` there, one past its parent's below), so a thread is a tree of any
  depth and a reader indents without walking it. A reply names only its
  parent; its thread is the parent's. The tables hold the tree by their
  keys: a post names its thread within its space (`(space_id, thread_id)`)
  and its parent within its thread (`(thread_id, parent_id)`), one opening
  post per thread (a partial unique index), the depth agreeing with the
  parent's nullness (a CHECK), and every key into a thread or post
  cascades, so a thread's posts and a post's replies go with it; the
  space's cell, never the counter, is what they reference, so a space
  delete keeps them. The thread holds no author: its opening post's is
  the thread's (`author_id` on the wire), so a purge, which nulls a post's
  `author_id` and keeps the post and the tree under it, never writes a
  thread's row. The counter numbers threads and posts alike (`seq`, by
  `UPDATE … RETURNING`, so in commit order with no gap), a thread and its
  opening post sharing one number, so a thread's posts in `seq` order have
  a parent before its replies. A reply moves its thread's `activity_seq`
  and `activity_at` to its own and bumps `reply_count`, which counts every
  reply written. `pinned` and `locked` are columns no verb writes yet.
  Posts carry chat's edit and delete state (`edited_at`, `deleted_at`,
  `deleted_by`, `revision`, `deleted_by_author`, with chat's CHECKs), which
  no verb writes yet. Any live member who sees the space starts threads
  (`cord_forum_thread_create`) and replies (`cord_forum_post_create`);
  bodies follow `cord_text`'s rules, never blank, at most
  `CORD_FORUM_POST_MAX` (`validate_cord_text_body`, which chat's bodies
  go through too). Threads list by activity, pinned ones first, then the
  most recently active, one keyset over `(pinned, activity_seq)`, or newest
  first by `seq`; a thread's posts list oldest first after a cursor
  (`cord_forum_thread_list`, `cord_forum_post_list`). Every read and write
  goes through the gate (`cord_space_gate.rs`, with `CordSpaceKind::Forum`):
  outside the cord is `cord_not_found`, a space that isn't a live forum
  space of the cord the caller sees is `cord_space_not_found`, and a thread
  or post the space doesn't hold (missing, another space's, another cord's)
  is `cord_forum_thread_not_found` or `cord_forum_post_not_found`, after the
  space's mask. Each post carries its author's client's `nonce`, unique per
  (space, author) across threads and replies: a thread create repeating
  its author's nonce in the space answers the thread and opening post it
  first wrote, and a reply's the reply, whatever else either names,
  writing nothing and taking no number; a nonce its author used for the
  other shape is plain `invalid_params`. The lookup runs under the
  counter's lock, as chat's. A write re-checks its author against the
  space's audience under the counter (`cord_space_write.rs`),
  as chat's writes do. Nothing is audited. A new thread or a reply is
  published, once it commits, to its cord's presence set as
  `cord_forum_event` (`{cord_id, space_id, thread, post}`, the thread as
  the write left it and the post it wrote, each as the lists answer it),
  reaching every subscribed socket of the cord, its author's included, or a
  restricted space's viewers alone (§Invariants, the cord sets); a nonce's
  repeat publishes nothing. `cord_forum_post_create` still answers only
  `{post}`: the thread is the push's. Pushes may arrive out of order: of
  two copies of a thread the higher `activity_seq` is the newer (every
  reply moves it, and `reply_count` with it), and of a post the higher
  `revision`. A purge nulls an author without moving either, so a push
  written before one names them still, and can arrive after a read that
  doesn't. A purge only ever nulls an author, so of two copies of one thread
  or post a null `author_id` wins, whichever is newer.
  (`cord_kinds.rs`, `cord_forum_queries.rs`, `cord_forum_actions.rs`)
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
  `query_cord_space_for_member`, then a live chat space of that cord,
  for a verb naming a space, and `query_cord_spaces_for_member`, the
  cord's live chat spaces, for one reading across them; per-space
  visibility narrows the pair there and only there, through the space
  reads' predicate. Outside the cord is `cord_not_found` (the IDOR mask),
  and a missing, deleted, other cord's, or other kind's space, or one the
  reader may not see, is `cord_space_not_found` after it. A message's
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
  `cord_text`'s rules (trimmed, at most `CORD_CHAT_MESSAGE_MAX` code points,
  and not blank unless the message carries a file, when a blank body is
  stored as `''`; an edit blanks one only beside a file), and the dispatcher refuses U+0000 anywhere in params
  first (`params_nul`). Each message carries its author's client's
  `nonce` (1 to `CORD_NONCE_LENGTH_MAX` ASCII letters, digits,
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
  then who may see the space (§Invariants, per-space visibility; both the
  unlocked read and the re-read under the locks apply it, so someone taken
  off the list meanwhile drops, and the mentions are then kept only within
  the audience the write reads under the space's counter, so a change that
  committed while the write waited there drops them too): a name reaches
  every such live actor of its account in the cord; an
  unknown, former, purged, or soft-deleted one reaches no one and never
  refuses the message; the author's own account is never mentioned (the
  person, not the actor); past `CORD_MENTION_MAX` actors in the
  body's order the rest reach no one. They're stored as `cord_chat_mention`
  rows (`seq` repeated, so a reader's count is an index scan) and answered
  as the message's `mentions` (sorted actor ids, output only); the body
  stays plain text. An edit resolves afresh and replaces the rows (the same
  body and mentions is no change; the same body reaching a different set,
  someone joined or gone since, is one), a delete drops them, and a purge of
  a mentioned actor takes theirs. A created, edited, or deleted message is
  published, once it commits, to its cord's presence set as `cord_chat_event`
  (`{cord_id, space_id, message}`, the message as the list answers it),
  reaching every subscribed socket of the cord, its author's included
  (§Invariants, the cord sets). The chat verbs and the event mount with the
  kind. A space delete drops a chat space's counter in its transaction
  (`CordKinds::delete_space_rows`), so a deleted chat space keeps its messages
  but loses its counter, and no message commits into it, or changes in it,
  after the delete. **Reactions**: any live member reacts to a live message
  with one of `CORD_REACTION_EMOJIS`, a fixed palette twinned in
  `cord_reactions.rs` and `cord_action_specs.ts` (each emoji's exact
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
  cord's presence set behind its publish fence, as `cord_chat_event` is.
  Reactions aren't audited and never touch read state or counts. **Read
  state**: each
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
  Markers aren't audited. **Attachments**: a message carries up to
  `CORD_ATTACHMENT_MAX` files, fixed at create, each a
  `cord_chat_attachment` row (chat's namespace: the message, its
  `ordinal`, the file's hash, a name and a declared content type, and its
  size, read from the fact row) over the spine's fact store, which keeps
  the bytes, content-addressed, in PostgreSQL or under the facts
  directory. Its `hash` references `fact` `ON DELETE RESTRICT`, the one
  foreign key in cord's tables that neither cascades nor sets null, so a
  sweep that isn't told of it fails rather than deletes a file a message
  carries. A
  file comes in by `POST /api/attachments` (`?cord_id&space_id&name&
  content_type`, a raw `application/octet-stream` body, else `415`;
  session only; at most `CORD_ATTACHMENT_SIZE_MAX` bytes, refused
  `413` by its declared length and again as it streams), behind the chat
  gate, read before a byte of the body, and its own per-account budget and
  in-flight bounds; the uploader's actor becomes the fact's holder, and it
  answers `{hash, size}`. A create naming files (`attachments`, each
  `{hash, name, content_type}`, name and type checked at upload and again
  here) admits only files its author's actor holds: anything else, a
  missing file included, is `cord_chat_attachment_not_held`. Every message
  answered or pushed carries `attachments` (`{ordinal, name, content_type,
  size}`, never the hash), `[]` on a tombstone: a delete drops the rows in
  its transaction, and the bytes stay in the store, unreachable through
  cord, until the attachment sweep erases them. That pass
  (`cord_chat_attachment_sweep.rs`, at startup and every
  `CORD_CHAT_ATTACHMENT_SWEEP_INTERVAL`, `Off` under `testing_cordd`) runs
  in one transaction: whenever `cord_chat_attachment` exists (read by
  `to_regclass`, never by what's mounted, since an unmounted chat keeps
  its rows and the `RESTRICT` would fail the whole sweep), it drops the
  rows left on deleted messages (a binary from before deletes dropped them
  wrote none), then runs the fact store's orphan sweep with the table's
  `hash` as a reference, past `CORD_CHAT_ATTACHMENT_SWEEP_GRACE` since the
  fact's and every holder's last put; once it commits it unlinks each
  deleted fact's disk file, skipping a hash put again since, and logs its
  counts. So a deleted message's file, and an upload never sent, go a
  grace after anyone last put those bytes, and a file a live message
  carries stays, whoever else's it was; a create naming a file swept
  meanwhile is `cord_chat_attachment_not_held`, and the client uploads it
  again. A file is read by
  `GET /api/attachments/<cord_id>/<space_id>/<message_id>/<ordinal>`, any
  credential, behind the chat gate, from a live message of that space;
  every refusal past the credential is one `404`
  (`cord_chat_attachment_not_found`), identical in body. Exactly the
  raster images in `CORD_ATTACHMENT_INLINE_CONTENT_TYPES` are served
  inline as their own type; everything else, SVG included, as an
  `application/octet-stream` download, every answer with the fact store's
  `nosniff` and sandboxing CSP, `Cache-Control: private, no-cache`, and an
  `ETag` from the hash (`304` on a match). The spine's fact routes are never
  mounted. (`cord_chat_queries.rs`, `cord_chat_actions.rs`,
  `cord_space_gate.rs`, `cord_read_marker_queries.rs`, `cord_text.rs`,
  `cord_mention_queries.rs`, `cord_reactions.rs`, `cord_nonce.rs`,
  `cord_attachments.rs`, `cord_chat_attachment_queries.rs`,
  `cord_chat_attachment_routes.rs`)
- **The cord sets.** Every binary mounts `CordSets` on `CordApp`, beside
  the kinds: one presence registry (the spine's `PresenceRegistry`), a
  presence set per cord, keyed by the cord's id in the wire's lowercase
  hyphenated form, each watch and hold admitted under the cord as its scope
  (`cord_scope`, the lines' scope too, so a scope eviction reaches
  both). Cord mounts the spine's presence verbs (`fuz_actions::presence`,
  WebSocket-only) over its own authorizer (`CordPresenceAuthorize`). A
  socket subscribes to a cord with `presence_watch` (`{set_ids}`, at most
  the spine's `PRESENCE_SET_IDS_MAX`, repeats included, else a plain
  `invalid_params`; each set once), which holds a watch per
  cord, so it hears what the server publishes there and who is present,
  and no member sees it; a connection holds at most `CORD_SUBSCRIPTION_MAX`
  watches (a batch they can't all take answers `presence_watch_limit` and
  admits none of its cords). The spine reserves a watch per cord, the
  authorizer reads which of them the caller is a live member of (a live
  grant on a live actor and account, of a live cord) in one query inside
  the reserve window, and the spine admits those and drops the rest,
  answering each cord's snapshot (who is present as of its `seq`); any
  other cord, and any set id that isn't a cord's id in that canonical form
  (uppercase, braced, or unhyphenated text names no cord, so a cord is one
  set), is simply absent (the IDOR mask). `presence_unwatch` ends this
  connection's watches. Remove, leave, and ban end the removed actors'
  watches and holds of the cord, telling each watch `presence_watch_ended`
  (`removed`). **The audience is exact**: a removal fences the cord's set
  through the spine's `queue_presence_evict`, last in its transaction,
  after every database lock it takes (`CordSets::queue_members_left`, the
  one hook the member verbs call, which also calls the kinds'), and every
  push to the cord goes out behind that fence (`queue_presence_publish`),
  so a message that commits after a removal never reaches the removed
  member. The rule, its revocation (a failed commit step runs it, a
  rollback drops it and the fence, evicting nothing), and its lock-order
  argument are the spine's: `fuz_realtime`'s `presence_registry` module doc,
  "The publish fence". Cord's part of that argument is the lock its
  removals share before fencing: the cord's row (§Serialization), so a
  second removal of the cord queues there, never on the fence. Evicting for
  a removal that didn't land ends the member's subscription as a removal
  would: the client drops the cord from the rail and doesn't resubscribe,
  and the cord comes back on reload or on the home page. That is rare and
  recoverable, where missing one that landed would leak the cord's
  messages. The fence orders cord's own removal verbs only: an account
  soft-delete or purge (the spine's) closes the account's sockets after its
  commit, unfenced, so a message that commits between the two can still
  reach them; that is residual, as for the lines. **A restricted space's
  pushes** stay in the cord's one set, filtered: a chat write (create, edit,
  delete, reaction) or a forum write (a thread, a reply) reads its space's
  audience in its transaction, under the counter's lock
  (`CordPushAudience`: everyone while the space is open, else its viewers),
  and publishes to the watches admitted as those actors alone
  (the registry's `publish_to_actors`). Every change to who sees a chat
  or forum space takes its counter `FOR UPDATE` before it writes
  (`CordKinds::lock_space_audience`), so a message that commits after the
  change reads the audience after it, and someone it closed the space to
  hears nothing written there after, while their cord subscription, and
  all it carries, stays: a visibility change never ends a cord watch (the
  client reads any end of one as removal from the cord). A message
  committed before may publish after, to the audience it read. The filter
  is by actor, and a socket is one account's: another actor of that account
  on it hears what the filter lets through, so visibility is per person in
  effect, as a ban treats an account's actors.
  (`cord_sets.rs`, `cord_member_actions.rs`, `cord_chat_actions.rs`,
  `cord_forum_actions.rs`)
- **The roster.** Who's online in a cord, cord-wide: every subscription of
  the cord sees it. It's opt-in and **hidden by default**: each actor has a
  global flag (`cord_presence`, absent reading as off) and, per cord, an
  override (`cord_presence_cord`, on or off, absent following the flag), and
  an actor is shown in a cord by its override there, else its flag. A tab of
  a member shown there **holds** the cord's presence set (`presence_hold`),
  one hold per connection and actor, and the member is present while any
  of their holds stands, so three tabs are one person present. Every watch
  of the set hears `presence_joined` on a person's first hold and
  `presence_left` on the end of their last, never why, and nothing
  between, and `presence_watch` answers each cord's snapshot, the people
  present as of `seq`. Presence carries no state: online or not, never
  away, never how many tabs, and never a space, which could name a
  restricted line to the whole cord. **The server enforces it**: the
  hold's authorizer reads, in one query inside the registry's reserve
  window, that the caller is a live member of a live cord and shown there
  (`query_cord_roster_cord_ids`); anything else is simply absent from the
  answer (the IDOR mask), as is a cord whose set has `CORD_ROSTER_MEMBER_MAX`
  people present (people, not tabs: another tab of someone present is never
  refused by it). A connection holds at most `CORD_SUBSCRIPTION_MAX` sets
  (`presence_hold_limit` past it). Holds are admitted under the cord's
  scope, so remove, leave, and ban end them with the subscriptions, each
  connection told `presence_hold_lost` (`removed`). **Hiding is exact**:
  after a set, the actor holds nothing in any cord its setting hides. Every
  `cord_presence_set` queues, per cord the set leaves hidden, shown before
  or not, a withdrawal (after commit, and after a failed commit step) of
  the actor's holds on every connection, and its holds in flight, keeping
  its watches (the spine's `queue_presence_withdraw`; each connection told
  `presence_hold_lost` `withdrawn`, the set one `presence_left`), so a
  presence change never ends the cord's stream. The set reads the actor's
  cords after locking its `cord_presence` row, and the hold's authorizer
  reads through that row `FOR KEY SHARE`: a hold's read that comes first is
  counted by the set's read, a cord joined by an accept meanwhile included;
  one that meets the set's lock waits it out and reads the flag as the set
  left it and the overrides as of its start, which can hold an actor a
  racing set hides by an override. Either way the hold is in a cord the set
  leaves hidden, so its withdrawal reaches it, in flight or admitted. A set
  that shows its actor in a cord publishes `cord_presence_changed`
  (`{cord_id}`) to that actor's own subscriptions of the cord alone
  (`publish_to_actors`, behind the fence as every publish is), so its
  tabs hold the set; a set that turns nothing shown pushes nothing, and its
  withdrawals, in the cords it leaves hidden, end only a hold a racing one
  left there. Two sets of one actor whose effects run out of order (a
  hide's withdrawal landing after a later show's hold) leave the actor
  hidden until its tabs hold again: they fail closed. The setting is
  private: only its actor reads it (the get lists overrides only for cords
  it's a live member of), and it's never audited. Remove, leave, and ban
  keep the override, read by nothing until the actor is a member again; a
  purge takes the rows with the actor. An actor soft-deleted alone (no verb
  does so today; an account's soft delete closes its sockets) would keep its
  holds until its sockets close, as it keeps its cord watches. A hold of a
  cord the connection already holds as that actor answers it held and
  changes nothing (the registry's `holds`, read before the authorizer).
  (`cord_sets.rs`, `cord_presence_queries.rs`, `cord_presence_actions.rs`)
- **Lines are rooms.** A binary that mounts lines mounts the spine's room
  verbs (`fuz_actions::room`, WebSocket-only) over one room registry: a
  member sits on one line across the instance, the newest join winning
  (the spine's rooms seat an actor once), and
  a line seats at most `CORD_LINE_MEMBER_MAX`, the voice mesh's size. A
  line's room key is its space id in the wire's lowercase hyphenated form
  and no other, so a space is one room. A line's membership is checked at
  join and watch: the authorizer admits a live member (a live grant on a
  live actor and account) of a live cord into a live line of that cord
  they may see (§Invariants, per-space visibility), under the cord as its
  scope (`cord_scope`), reading the database inside the
  registry's reserve window, never the request's grants; anything else is
  `room_not_found`, as a missing room is (the IDOR mask). It checks the
  cord's own liveness, which the space verbs don't. Join and watch take a
  cookie session only (§Verbs), the spine's `admit_credentials` gate. Seats
  and watches are evicted after commit, and after a failed commit step,
  which may have landed the change (the spine's `queue_room_evict`, a
  revocation), from each verb's `post_commit_effects` through the kinds'
  hooks: remove, leave, and ban (every actor of the account it takes out)
  evict the actor's seats, joins in flight, and watches under the cord's
  scope, and a space delete closes the space's room. A change that closes a
  restricted line to someone still in the cord (restricting it, taking them
  off its list, demoting them while unlisted) evicts that actor's seat,
  join in flight, and watch on that line alone (the spine's
  `RoomEvictTarget::ActorInRoom`), told `access_ended`
  (`CordKinds::queue_space_viewers_lost`); any other role change evicts no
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
  row. A visibility change (restricting or opening a space, a list add or
  remove, and a create naming a list) takes the cord lock first, as space
  create does, so it serializes against the membership changes and each
  other: a member removed, banned, or demoted while being listed is seen
  one way or the other. Then it reads the role, then the named actors'
  membership unlocked, locks their accounts `FOR KEY SHARE` in id order,
  reads them again under the locks (a purged or departed one is
  `cord_member_not_found`), and then locks the space's row `FOR NO KEY
  UPDATE` (`query_cord_space_lock_for_visibility`). The accounts come
  before the space's row, so it never waits on an account holding the
  space or its counter; a purge, the one writer `FOR KEY SHARE` meets,
  never writes the cord's row, a space's, or a counter, so holding them
  while waiting on an account closes no cycle. A purge of a listed member
  is waited out (the member then gone) or waits for the change, its
  cascade then taking the new row. A chat space's read-through for those
  who gained it (`query_cord_space_read_through`) locks their accounts `FOR
  KEY SHARE` in id order first, whatever the caller holds (a list add holds
  them already, a promotion holds the member's through its revoke, and
  opening a space holds none), so a purge of one of them, which takes no
  cord lock, is waited out there; it then upserts in one statement the
  markers of those whose actors still exist, so a purged one is left out.
  The upsert key-shares their actors (accounts held) and the space's cell
  (held). `FOR KEY SHARE` meets only a purge's `FOR UPDATE`, and a purge
  never waits on a cord's row, a space's, or a counter, so the wait closes
  no cycle. After the space's row, a visibility change
  locks the space's audience (`CordKinds::lock_space_audience`: a chat or
  forum space's counter, `FOR UPDATE`, which conflicts with every one of its
  writes' counter locks, the key-share ones included), then writes. A chat write
  waiting at the counter holds only accounts `FOR KEY SHARE` and its own
  gate reads, none of which the change wants, so the counter adds no
  cycle: the write then reads the audience the change left. A chat write
  whose gate read came before a visibility change waits at the counter
  and then re-checks its actor against the audience it reads there: one
  the change closed the space to is refused `cord_space_not_found`, as the
  gate would answer after the change, so nothing lands, is edited, deleted,
  or reacted to by someone who can no longer see the space (a create checks
  before its nonce's lookup). A role set takes the cord's scope
  lock and row first (which the role change re-takes). A demotion to
  member (of a steward or owner) then locks every live restricted space's
  row `FOR NO KEY UPDATE` in id order, then each one's audience, and only
  then the role change's own locks (the member's account and offers); once
  the grant is written it reads which of those spaces the member no longer
  sees. A promotion from member locks the restricted spaces the member
  isn't listed on (`FOR NO KEY UPDATE`, id order) while still a member,
  then the role change's locks, then reads them through each such chat
  space (above), holding their account. The spaces and counters come
  before the account, so it never waits on a counter while holding a row a
  purge or revoke waits on, and visibility changes and space creates queue
  on the cord lock it holds. Remove, leave, and ban drop the actors' list
  rows after their revokes and link ends, under the cord lock and the
  accounts the revoke (or the ban's key share) holds, so the drop waits on
  no one: the rows are theirs, list writers queue on the cord lock, and a
  purge's cascade waits at the account. A chat message create takes no
  cord lock and adds no edge: it takes
  the author's account `FOR KEY SHARE` first (so a purge of the author is
  waited out, or waits, and never meets the insert midway), then reads the
  gate, then, naming files, locks their `fact` rows `FOR KEY SHARE` in hash
  order and reads the author's holds on them (the attachment sweep's orphan
  pass, the only writer in cord that locks a fact harder, skips a locked one, and a purge
  of the author, which drops their holds, is already waited out at the
  account), then locks the space's counter row (`FOR NO KEY UPDATE`, before
  its nonce's lookup and its bump, and its audience's read), which only
  creates, a visibility change, and a space delete lock (the delete after
  the space's row, which the insert's foreign-key key share doesn't wait
  on): a create at the counter first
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
  either (under the row lock those rows only shrink), and its attachment
  rows, which no purge cascade reaches, so they need no account lock. A moderated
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
  `CORD_MENTION_MAX` of them, and only those, locked `FOR KEY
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
  message first, and the cord set's publish fence then holds its publish
  until the change's eviction has run. The fence (§The cord sets) is the
  spine's, and so is its lock-order argument (`fuz_realtime`'s
  `presence_registry` module doc, "The publish fence"): remove, leave, and
  ban acquire it last in their handler, after every lock their own work
  takes, and the lock two of them share before it is the cord's row, so
  another removal of the cord queues behind that row lock, which the holder
  keeps until it commits, before it ever reaches the fence.
  The attachment sweep takes no cord lock and waits on no writer of a
  fact: its orphan pass locks candidate `fact` rows `FOR UPDATE SKIP
  LOCKED` (a fact a create holds `FOR KEY SHARE` is skipped; a create
  reaching one the pass holds waits, then is refused as not held), then
  the holders' accounts `FOR KEY SHARE` in id order, so a purge, whose
  cascade also deletes `fact_holder` rows, is waited out (the spine's
  order). Its leftover-row delete reads only deleted messages, whose rows
  no verb touches (a delete of a tombstone writes nothing), and no purge
  cascade reaches `cord_chat_attachment`. No edge is added.
  A forum write (a thread create or a reply) takes no cord lock and adds
  no edge, in chat's order: the author's account `FOR KEY SHARE` first,
  then the gate, then the space's counter (`cord_forum_space`, `FOR NO KEY
  UPDATE`), which only forum writes, a visibility change (`FOR UPDATE`,
  through `lock_space_audience`), and a space delete lock, then the
  author re-checked against the audience read there, then the nonce's
  lookup. A thread create then bumps the counter and inserts the thread and
  its opening post, rows of its own. A reply reads its parent unlocked (a
  post's row is never deleted but with its space's cell), then locks its
  thread's row `FOR NO KEY UPDATE`, then bumps the counter, inserts, and
  moves the thread's activity. The rule for every write to a thread's
  tree, today's and any later one's (a lock, a pin, a delete): the thread's
  row after the counter, and before any post's row. Only a writer holding
  the counter takes a thread's row, so it closes no cycle; a purge, whose
  cascade nulls a post's `author_id` and writes no thread, meets a write
  at the author's account, waited out one way or the other as for chat,
  and meets a reply at its parent's row too: `author_id` is in the nonce's
  unique index, so the purge's null is a key update (`FOR UPDATE`) and
  conflicts with the reply's foreign-key `KEY SHARE` on its parent.
  Whichever comes first, the other waits it out; the reply holds nothing
  else a purge takes, so the wait closes no cycle. A write and a space delete meet at the counter as chat's do: one
  that holds it first lands before the delete, and one after finds no
  counter, `cord_space_not_found`; one that waited there on a visibility
  change that closed the space to its author is refused
  `cord_space_not_found`. The forum's lists read under the gate with no
  lock. (`cord_forum_queries.rs`)
  A chat read set takes the reader's account `FOR KEY SHARE` first, as a
  create does, then reads the gate and the counter unlocked, then upserts
  the marker, whose row only its own actor's sets lock: no new edge. An
  accept that grants a role then sets the joiner's markers, still holding
  the cord's row lock (so a space create waits it out): it reads the
  counters unlocked and its inserts key-share the joiner's actor row (the
  grant's insert already holds that) and each space's cell (which a space
  delete's `FOR NO KEY UPDATE` doesn't conflict with), and the rows it may
  update are the joiner's own: no new edge.
  A presence set takes the caller's account `FOR KEY SHARE` first, as a
  chat read set does, so a purge is waited out; reads the named cords'
  membership unlocked (any outside it refuses the whole set); then makes
  the caller's `cord_presence` row when absent (`ON CONFLICT DO NOTHING`,
  waiting out a concurrent insert) and locks it `FOR UPDATE`, so two sets
  of one actor serialize whole and each reads the shown cords the last one
  left; then reads the caller's cords with their overrides, writes, and
  derives what it turned. Its rows are written only by their own actor's
  sets and a purge's cascade (waited out at the account), and its inserts
  key-share the actor's row (account held) and the cords' cells, which a
  membership change's `FOR NO KEY UPDATE` never meets: no new edge. A
  hold's authorizer (`presence_hold`'s read in `CordPresenceAuthorize`) is
  one statement inside the presence registry's reserve window, holding
  nothing past it: it takes the actor's `cord_presence` row `FOR KEY
  SHARE` (which meets only a set's `FOR UPDATE`) and reads the membership
  and overrides. One that reaches the row while a set holds it waits the
  set out and reads the flag as the set left it and the overrides as of
  its start, which can hold the actor in a cord the racing set hides by an
  override; one that takes it first makes the set's `FOR UPDATE` wait, so
  the set's read of the actor's cords follows it. Every set withdraws the
  actor's holds in each of its cords it leaves hidden, so either way a
  hold admitted where the set hides the actor is in flight or admitted
  when the post-commit withdrawal reaches it. The hold holds no other lock,
  so the wait closes no cycle; a set waits on a hold only for one
  statement.
  The read-only verbs trust the snapshot, except the message and unread
  lists, which read through the chat gates. What the account-row locks
  rest on (each spine writer's lock on the row, and a purge's order) is
  the spine's contract in `fuz_auth::account_queries`' module doc.
  (`cord_member_queries.rs`, `invite/queries.rs`, `cord_space_queries.rs`,
  `cord_chat_queries.rs`, `cord_presence_queries.rs`)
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
  links, and drops its actors from the cord's spaces' lists, all in one
  transaction; the last-owner rule counts live members only, and nobody
  bans themself. Accept refuses a banned account first,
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
  that keep failing only put the session in doubt, settled by the auth
  state's `recheck_session`: a definitive 401 is the one answer that signs
  the tab out, and a live session naming another account moves it there, so
  a server restart or an outage signs no one out. The socket then follows
  the account the auth state holds; a live session reopens a revoked socket
  on a fresh client.
  (`ui/cord_socket.svelte.ts`)
- **Twins and their pins**: `cord_action_specs.ts` twins the Rust specs,
  error reasons, and limits, and `src/test/cord_action_specs.test.ts` sweeps
  the Rust sources so the reasons, the numeric `CORD_*` limits, and the
  `cord_*` methods match exactly; `cord_roles.ts` twins the roles and member
  rules, and `src/test/cord_roles.test.ts` replays `cord_authz.rs`'s own test
  calls; `CordKindMounts` in `cord_action_specs.ts` twins the server's, and
  `cord_action_specs.test.ts` holds its flags to the Rust struct's fields
  and `CordSpaceKind`'s variants, `ALL` to `ALL`, and chat's specs to the
  verbs `cord_chat_actions.rs` builds, the forum's to those
  `cord_forum_actions.rs` builds, and a line's to the spine's room verbs
  (the `cross_backend_rust_no_kinds` project holds them to what the server
  leaves out), and the pushes' methods to the server's
  `CORD_*_METHOD` constants; `cord_text.ts` twins `cord_text.rs`, and
  `src/test/cord_text.test.ts` holds the two invisible-character lists and
  the two word-character lists identical and to their Unicode properties,
  and replays the server's mention cases (`MENTION_CASES`) against
  `cord_text_mentions`, while `cord_action_specs.test.ts` replays the server's
  body cases (`BODY_CASES`, in `cord_text.rs`, every kind's written text)
  against `CordChatMessageBody`, the chat create input's check, and
  `CordForumPostBody`; `CordForumThreadTitle` keeps the cord name rules'
  twin with its own length;
  `CordNonce` twins
  `is_cord_nonce`, each side testing the same cases;
  `CordAttachmentContentType` twins `is_cord_attachment_content_type`,
  `cord_action_specs.test.ts` replaying its `CONTENT_TYPE_CASES`, and the
  inline types are held equal;
  `CORD_REACTION_EMOJIS` twins the server's palette, which
  `cord_action_specs.test.ts` reads out of `cord_reactions.rs` and holds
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
- `cord_space_actions.rs`: `cord_space_list`, `cord_space_create`
  (`{cord_id, kind, name, restricted?, actor_ids?}`, `actor_ids` only with
  `restricted: true`), `cord_space_update` (`{cord_id, space_id, name?,
  restricted?}`, at least one), `cord_space_delete`,
  `cord_space_member_add` and `cord_space_member_remove` (`{cord_id,
  space_id, actor_ids}`, 1 to `CORD_SPACE_MEMBER_IDS_MAX`), and
  `cord_space_member_list` (`{cord_id, space_id}`), the three answering
  `{restricted, actor_ids}`; a space answered carries `restricted`
- `cord_chat_actions.rs`, mounted with chat: `cord_chat_message_create`
  (`{cord_id, space_id, body, nonce, attachments?}`, `attachments` 1 to
  `CORD_ATTACHMENT_MAX` uploaded files),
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
  answered or pushed carries `mentions`, the actors it mentions, its
  `reactions` and `reaction_revision`, and its `attachments`
- `cord_chat_attachment_routes.rs`, mounted with chat, two routes outside
  the action registry: `POST /api/attachments` (the upload, session only,
  answering `{hash, size}`) and `GET
  /api/attachments/<cord_id>/<space_id>/<message_id>/<ordinal>` (the read,
  any credential whose scope reaches beyond RPC)
- `cord_forum_actions.rs`, mounted with the forum:
  `cord_forum_thread_create` (`{cord_id, space_id, title, body, nonce}`,
  answering `{thread, post}`, the thread and its opening post),
  `cord_forum_thread_list` (`{cord_id, space_id, order, ...}`: `order`
  `activity`, past `before_pinned` and `before_activity_seq` together,
  or `new`, below `before_seq`; `limit` up to
  `CORD_FORUM_THREAD_LIST_LIMIT_MAX`; answering `{threads, has_more}`),
  `cord_forum_post_create` (`{cord_id, space_id, parent_id, body, nonce}`,
  answering `{post}`), and `cord_forum_post_list` (`{cord_id, space_id,
  thread_id, after_seq?, limit?}`, oldest first, `limit` up to
  `CORD_FORUM_POST_LIST_LIMIT_MAX`, answering `{thread, posts,
  has_more}`); a thread answered carries its opening post's `author_id`,
  and a post its `parent_id`, `depth`, and the edit and delete fields
- the spine's room verbs, over `/api/ws` only (`cord_lines.rs`):
  `room_join`, `room_leave`, `room_send`, `room_state_set`, `room_watch`,
  `room_unwatch`
- the spine's presence verbs, over `/api/ws` only, mounted whatever the
  kinds over cord's authorizer (`cord_sets.rs`): `presence_watch`,
  `presence_unwatch`, `presence_hold`, `presence_release` (each
  `{set_ids}`, a cord's id each, at most the spine's
  `PRESENCE_SET_IDS_MAX`, repeats included, each set once); a watch answers
  `{snapshots}`, each `{set_id, seq, members}` with `members` `{actor_id}`
  each, the people
  present as the watch saw them, and the others `{set_ids}`, the cords
  held, or whose watches or holds this connection ended
- `cord_presence_actions.rs`, mounted whatever the kinds:
  `cord_presence_get` (`{}`) and `cord_presence_set` (`{visible?, cords?}`,
  at least one; `cords` 1 to `CORD_PRESENCE_CORDS_MAX` entries `{cord_id,
  visible}`, `visible` `true`, `false`, or `null` to clear the override,
  each cord once), each answering `{visible, cords}`, the overrides
  `{cord_id, visible}` in the cords the caller is a live member of

The server pushes, over `/api/ws`: `cord_chat_event` (with chat; a message
written, edited, or deleted), `cord_chat_reaction_event` (with chat; a
message's reactions changed), and `cord_forum_event` (with the forum; a
thread started or a reply written, the post with its thread as it then
stands) to a cord's subscribers (a restricted space's
viewers among them), `cord_spaces_changed` (`{cord_id}`, whatever the kinds;
a cord's spaces or who sees them changed) to all of them,
`cord_presence_changed` (`{cord_id}`, whatever the kinds; its actor is now
shown there) to that actor's own subscriptions of the cord,
`presence_watch_ended` to a subscription a removal ended,
`presence_joined` and `presence_left` to a cord's watches as people
become present and stop, `presence_hold_lost` to a connection whose hold
a removal or a hide ended, and the room notifications (`room_watch_ended`
among them) to a line's seats and watchers.

The verbs that confer or strip a role or mint a credential
(`cord_member_role_set`, `cord_member_remove`, `cord_invite_create`,
`cord_invite_accept`), the ban verbs (`cord_member_ban`, `cord_ban_list`,
`cord_ban_delete`), `cord_former_member_list`, the verbs that decide who
sees a space (`cord_space_create`, `cord_space_update`, whose flag restricts
or opens it, `cord_space_member_add`, `cord_space_member_remove`),
`cord_space_delete` (it takes a space from everyone in it) and `cord_update`
(everyone in the cord sees its name change), `cord_chat_message_create`, `cord_chat_message_update`,
`cord_chat_reaction_add`, `cord_chat_reaction_remove`,
`cord_forum_thread_create`, and `cord_forum_post_create` (each speaks in
its author's or reactor's name to everyone in the space),
`cord_chat_message_delete` (a moderator's takes down another member's
words), `presence_watch` (it hears every message and post written in the
cord),
`cord_presence_set` and `presence_hold` (they show the member to the cord in
their own name; the spine's presence verbs that admit take a session only by
default, as its specs declare), and the room verbs that seat or watch
(`room_join`, `room_watch`: a seat hears a line live and a watch sees who is
on it, and a token can open `/api/ws`; the spine's default too) take a
cookie session only, so a leaked API token reaches none of them; a token
gets the spine's `credential_type_required`. The rest take any credential:
`cord_invite_revoke`, `cord_leave`, and `cord_chat_read_set` confer nothing
(the last touches only the caller's own marker), `cord_create` is gated on
the instance `admin` grant, as the spine's admin-gated `role_grant_assign`
is, `cord_presence_get` reads only the caller's own setting, and the other
room verbs, `presence_unwatch`, and `presence_release` run only on a seat,
watch, or hold their own connection has, which only join, watch, and hold
grant. `room_join`, `room_watch`, `presence_watch`, `presence_hold`, and
`cord_presence_get` draw on the spine's per-account budget (they read the
database; a watch or a hold once, however many cords it names), and join,
send, and state set on the spine's per-connection room limiter, at its
default. A hold takes no room limiter: a cord its connection already holds
is answered held with no read and no new hold, so repeating one tells the
set nothing, and each new hold is at most one event, bounded by the cords
the caller is shown in and the per-account budget. `cord_presence_set` draws
on the mutation budget. `cord_chat_message_create`,
`cord_chat_message_update`, `cord_chat_message_delete`,
`cord_chat_reaction_add`, `cord_chat_reaction_remove`,
`cord_chat_read_set`, `cord_forum_thread_create`, and
`cord_forum_post_create` draw on the mutation budget, as the space writes
(the list writes among them) do, and `cord_chat_message_list`,
`cord_chat_unread_list`, `cord_forum_thread_list`, `cord_forum_post_list`,
and `cord_space_member_list` on the per-account one, since a client pages
and repeats them as it scrolls. The attachment
upload takes a cookie session only too (it stores bytes in the uploader's
name), and has its own per-account budget
(`CORD_ATTACHMENT_UPLOAD_RATE_LIMIT` and a daily one), one upload at a time
per account, and a bound on uploads in flight across the instance (a busy
refusal is `cord_chat_attachment_upload_busy`, and spends none of the
budget); its body has a deadline sized for a file at the cap on a slow link
(`408 cord_chat_attachment_upload_timeout` past it), and one that breaks off
is a quiet `400 cord_chat_attachment_upload_incomplete`. The read takes any
credential the chat list does, with no budget of its own.

## Recipes

**A cord verb**: the spec and handler in its Rust module, reached from
`cord_action_specs()`; the TS twin in `cord_action_specs.ts`, added to
`all_cord_domain_action_specs`; any new `ERROR_CORD_*` reason or `CORD_*`
limit as a `pub const` on both sides (the twin sweep fails otherwise); words
for new reasons in `ui/cord_errors.ts`; `gro gen`; then a cross test.

**A cord table**: append a `Migration` in `migrations.rs` (never edit one
that has shipped); give it a `*_COLUMNS` const and register it in
`CORD_COLUMN_PROJECTIONS` (the `columns.rs` guard); regenerate
`expected_schema.json` with `UPDATE_SCHEMA_READY=1`. `_testing_reset`
truncates every registered table. A table
only a space kind uses goes in the kind's own namespace instead (below).

**A test seam**: a `RunAppOptions` field, which `cordd` passes as `None`
(or `false`), or a required choice like `invite_sweep`, the spine's
schedule shape, where `cordd` names its production value.

**A space kind**: a `CordSpaceKind` variant and a `CordKindMounts` field
(`ALL` mounts it, every binary that names its mounts says whether it
does, and `testing_cordd`'s `CORD_TESTING_KINDS` parse gains its arm); its
state as an `Option` on `CordKinds` (or a `bool` while it holds nothing in
memory), built in `CordKinds::new`; its verbs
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
auth UI and the RPC client. Each state class's and component's module doc
holds its full behavior; this section is the map and the rules that cross
modules.

**The root layout** provides the app-lived state by context, so it survives
navigation: `cord_rpc_context` (`ui/rpc.ts`: the throwing `api`, and the
`socket`), `cord_auth_state_context` (`CordAuthState`, also set on fuz_app's
`auth_state_context`), `cords_state_context` (`CordsState`, fetched on
sign-in, reset on sign-out), and, reset with it, `cord_spaces_state_context`
(`CordSpacesState`), `cord_space_tabs_context` (`CordSpaceTabs`), the one
`CordSubscriptionsState`, `cord_presence_state_context`
(`CordPresenceState`, fetched on sign-in), `cord_page_visibility_context`,
and, by the build's mounts, `cord_call_state_context` (`CordCallState`, with
lines) and `cord_chat_read_state_context` (`CordChatReadState`, with chat).
It names the build's kinds (`CORD_KIND_MOUNTS_ALL`) for `create_cord_rpc`
and `CordSpacesState` (§Invariants, kinds mount at runtime), merges the
subscriptions' and the room client's `receive` handlers (fuz_app's
`merge_frontend_action_handlers`: a cord's set's pushes to the first, a
line's room events, through `to_room_notification_handlers`, to the other),
drives the `CordSocket` from the same account id as its reset effect, and
checks the session on mount.

**Transport.** Signed in, every request goes over the account's WebSocket on
`/api/ws` (§Invariants; `ui/cord_socket.svelte.ts`); signed out (an invite
link's preview and redemption), over HTTP on `/api/rpc` (`ui/rpc.ts`).

**Where each part lives:**

- **A call** — `ui/cord_call_state.svelte.ts`: one fuz_app `RoomClient` per
  account, fuz_ui's `RemoteAudio` and three `LocalMedia` (mic, camera,
  screen), the line you're on, its `RoomState` and `RtcMesh` (made in the
  Join click, never in an effect), the call's `phase` and `ended`, rejoin on a
  dropped seat, counted and lingering watches, and the line's text and its
  reactions (`send_text`, `react`, `unread`). The wire is
  `ui/cord_line_wire.ts`: `CORD_LINE_SLOTS` (only ever appended), the member
  state, and the text and reaction envelopes beside the mesh's signals. The
  camera and screen turn on only from the line's page; `CORD_LINE_VIDEO_MAX`
  is a client-side, advisory cap. Components: `CordLineSpace`,
  `CordCallControls`, `CordLineMember`, `CordLineTile`, `CordLineStage`,
  `CordLineText`.
- **A chat space's messages** — `ui/cord_chat_state.svelte.ts`, built per
  open space by `CordChatSpace` (keyed by the space): paging by `seq`, sends
  one at a time with a nonce, the live merge and catch-up, the held gap, the
  revision and `reaction_revision` merge rules, editing, deleting, and
  reacting, where it opens, the read marks it asks for, and the stop when a
  read finds the space gone or closed to the reader (`on_space_gone`, which
  loads the spaces again). A send carrying files isn't optimistic: it waits
  on the form's uploads, keeps the form until the create lands, and is sent
  again from the form under the same nonce and hashes.
- **A chat form's files** — `ui/cord_attachment_uploads.svelte.ts`, built
  per open space by `CordChatSpace`: the checks as a file's added (the
  twinned caps and name rule, the content type falling back to
  `application/octet-stream`), uploads one at a time with progress and
  abort, the server's busy refusal (one upload per account, across tabs)
  waited out and tried again, image previews from object URLs (which need
  `blob:` in `img-src`; `zap.ts`'s CSP adds it), `ready`, what the create
  names (settled as not sent once the page closes), `landed`, letting a
  send that ended unknown go once its message shows (`CordChatState`'s
  `on_own_landed`), and `reupload`, for a create refused as
  `cord_chat_attachment_not_held`. `CordAttachmentPicker` shows them (a button, a drop onto
  the form, a paste into the field); `CordMessageAttachments` shows a sent
  message's under its body, the inline raster types as images, anything
  else a download, each link named for its file and message. While a space
  is open, a drop of files outside its form does nothing.
- **Live pushes and the roster** — `ui/cord_subscriptions_state.svelte.ts`:
  one fuz_app `PresenceClient` over the account's socket
  (`create_presence_rpc`), which follows the connection and converges each
  set's watch and hold one request at a time; the state wants a watch and a
  hold of every cord in the rail, lets go of a cord the rail loses, and
  routes `cord_chat_event`, `cord_chat_reaction_event`, `cord_forum_event`
  (to the root's `listen_all_spaces`, the unread counts, then to the open
  page's `listen` on its space),
  `cord_spaces_changed`, and `cord_presence_changed`, the presence
  notifications going to the client. A watch the server ended
  (`presence_watch_ended`) lets the cord's hold go and drops the cord from
  the rail. Who's online in a cord (`online`, `is_online`) reads the
  client's members of its set: the watch's snapshot and `presence_joined`
  and `presence_left` past its `seq`, a person online while any of their
  tabs holds the set (the server tells the cord each person once). The
  server decides where the member is shown, so a hold it leaves out is
  quiet. A transient refusal is retried on the client's backoff; any other
  refusal of a watch or hold, and a hold the server ended
  (`presence_hold_lost`), lasts until the next connection, where the
  client asks again and the server decides, or until the next
  `cord_presence_changed`, which holds the cord again (it reaches the tab
  that made the set too, so a set holds nothing on its answer). A cord
  given up on (left out, ended, past the cap) is not heard, so a late event
  for it is dropped. The setting is
  `ui/cord_presence_state.svelte.ts` (`/account` sets the flag through
  `CordPresenceSetting`, a cord's overview its override through
  `CordPresenceCordForm`: follow the account's setting, show me here, or
  hide me here). The members tab marks who's online (`CordOnlineMark`).
- **Unread counts** — `ui/cord_chat_read_state.svelte.ts`: per chat space of
  the rail's cords, loaded on each subscription and when the page comes back
  into view, a failed load tried again on a backoff, counted up from pushes,
  marks sent forward only.
- **The log and the form**, shared by a line's text and a chat space:
  `CordMessageLog` (`role="log"`, pinned to the bottom, bidi isolates, the
  history out of the live region; `ui/cord_message_log.ts` keeps the place
  and marks mentions), `CordMessageForm` over `CordTextDraft`, the mention
  picker (`ui/cord_mention_picker.ts`, `CordMentionPicker`), and the
  reactions (`ui/cord_reactions.ts`, `CordReactionChips`,
  `CordReactionPalette`).
- **The rail** — `CordNav`: home, your cords (the one you're on with its
  spaces nested, lines with how many are on each, chat spaces with unread
  counts, `@` while one mentions you), account, admin for instance admins,
  a/v check, about, log out; signed out, log in, sign up, a/v check, about,
  and the claim link while the instance has no accounts. The call bar sits
  under home while you're on a line. A restricted space carries
  `CordAudienceGlyph`, its link named with who sees it. Under the cord
  you're on, after its spaces, "online here" lists who's online
  (`CordNavRoster`): you first while you're shown, then the members by
  name, each with a ring (not the unread dot), the list named by the
  heading, the rest counted past a few; nobody online says
  nothing.
- **Who sees a space** — `ui/cord_space_audience.ts` (the words) and
  `ui/cord_space_audience_state.svelte.ts` (the lists, in the root's
  context beside `CordSpacesState`): the space's page names its audience
  (`CordSpaceAudience`), and its settings page, for owners and stewards,
  changes it (`CordSpaceAudienceForm`); the add form chooses it at create.
  Never a tag word like "private": a space names its audience. A
  `cord_spaces_changed` push (`CordSubscriptionsState`'s
  `on_spaces_changed`, the root's) loads again the cord's spaces, its
  unread counts, and its held lists, so a space closed to you leaves the
  rail and its page turns not-found, live; it never ends the cord's
  subscription.
- **A forum** — `ui/cord_forum_threads_state.svelte.ts`, built per open
  forum space by `CordForumSpace` (keyed by the space): the thread list in
  the URL's order (`?order=new`, recent activity without it), paged by the
  order's keyset cursor, and starting a thread (`CordForumThreadForm`),
  which opens its page once it lands. A thread's page
  (`s/[space_id]/t/[thread_id]`, `CordForumThread`, keyed by the space and
  the thread) builds `ui/cord_forum_thread_state.svelte.ts`: every page of
  the thread's posts read before any shows, the tree by `parent_id`
  (`ui/cord_forum_tree.ts`, whose cursor only a page moves, never a push or
  an own reply), nested lists through one recursive snippet down to
  `CORD_FORUM_INDENT_MAX` levels (`CORD_FORUM_INDENT_MAX_NARROW` in the app
  shell's narrow mode), past which replies sit flat, each "in reply to"
  what it answers, as is any post at the cap that follows them in its
  list (`names_parent`). One inline reply form at a time, and one at the
  foot for the opening post; while a reply is on its way its form stays
  open and no other opens. Forum forms take Enter as a new line and
  Ctrl+Enter or Cmd+Enter to post (`CordMessageForm`'s `enter_sends` off,
  `is_key_send`), and keep their text until the server answers (a reply's
  send answers `CordTextSent`'s `keep`; the thread form's draft is built
  with `keep`), each send under a nonce kept while the form holds the
  same words (`CordForumNonces`), so posting again after an unknown
  outcome repeats it.
- **A forum, live** — updates stream in, but nothing moves under the
  reader. Both states take the space's pushes (`receive`) and keep the
  newer copy of what's shown where it stands (a row's count and time, a
  post); what others write waits: on the list, new threads and the order
  new activity gives (`changed`, put in order by `apply_order`, with
  `changed_new` the threads started since the first page was read), on a
  thread, new replies (`waiting_count`, put in place by `show_waiting`;
  one whose parent isn't held isn't counted, and is read for). What this
  tab writes shows at once, by its answer or its push, matched by a nonce
  it sent and the signed-in actor; a reply whose outcome was unknown,
  found written later, is let go from its form (`on_own_landed`). An
  inline form that closes as its reply lands takes focus to the reply only
  when focus was in it, and never scrolls to it when the form was out of
  view. A post's header and a row's line never wrap on their times, so a
  tick moves nothing. `CordWaitingToast` counts what waits, in the words
  of `ui/cord_waiting_toast.ts`: it sits at the bottom of the view with a
  place of its own in the page, so it moves nothing, announces its words
  from a live region that's always mounted, and moves clear of a focused
  control's form, though never while it's pressed. A press puts everything
  in place, takes focus to the first of it (a thread's in reading order,
  which no indent cap changes), and marks each (`CordMarks`, `CordMark`: a
  word, "new", or on the list "new replies" for a thread that isn't, and a
  tint, fading once the item has been in view for `CORD_MARK_DURATION` on
  a visible page). `CordCatchUp` (`ui/cord_catch_up.svelte.ts`) reads what
  a push could have missed, on a new subscription and as the page comes
  back into view, retried on a backoff that no push cuts short, its
  failure worded for a read that retries itself
  (`use_format_cord_catch_up_error`), ended by a space or thread gone: the
  list reads the activity order from the top, whichever order it shows, to
  the first page with an unpinned thread it had already read through; a
  thread reads past its cursor, and also when it holds fewer posts than
  its newest copy counts for `CORD_FORUM_THREAD_SHORT_GRACE`, once per
  copy, since a forum's `seq` is the space's and shows no gap in one
  thread. The list's pages follow the cursor the last page answered, never
  a row a push has changed.
- **A cord's pages** — the `c/[cord_id]` layout owns `CordPageState`
  (`ui/cord_page_state.svelte.ts`), holds the session gates, the not-found
  view, and loading and error states, and mounts a tab page only once the
  route's cord has loaded. `CordSpaceTabStrip` renders the space tabs over
  `CordSpaceTabs` (`ui/cord_space_tabs.svelte.ts`: editor-style preview and
  permanent tabs, kept per account and cord in `localStorage`).

**Rules that cross modules:**

- The state classes hold fuz_app `AsyncSlot`s (`KeyedAsyncSlot` per row),
  each failure a fuz_app `RequestError`. A component words one where it
  renders, through `use_format_cord_error` (`ui/cord_errors.ts`): cord's
  words for its reasons (`CORD_REQUEST_ERROR_REASONS`), fuz_app's for the
  rest. **Never render a slot's `error` bare.** A line text's and a chat
  message's sends settle in their state classes, with words set there.
- Per-cord states drop responses for a cord they've moved off, and their
  `fetch` and `reset` are safe to call from an `$effect` (a `reset` reads
  nothing trackably, so the root's reset effect doesn't rerun on writes).
  Per-cord views (`CordPageState`, `CordSpacesState`'s `loaded_spaces` and
  `get_space`) answer only for the cord the route names.
- A page that names the actors who wrote what it shows hands their ids to
  `CordPageState.ensure_actors`, waiting ones included (a chat space's
  authors, mentions, and reactors, a line's members, and a forum's
  authors): one the member list lacks, who may have joined since it loaded,
  has it loaded again, once per actor and one load at a time, and is
  "someone" until then, a former member only after.
- Ordering is by `seq`, never by time; of two copies of a message the higher
  revision wins, of its reactions the higher `reaction_revision`. Of two
  copies of a forum thread the higher `activity_seq` wins, and of a post the
  higher `revision`, a null author winning either way.
- No colour alone: pressed chips carry a ring, a mention is bold, a message
  mentioning you has a rule down its side. Controls are named for their
  message ("edit your message from …"). History and reactions sit outside
  the log's live region.
- Names people chose (a cord's, a space's, a member's) are set apart from
  the app's words: a `<bdi>` in markup where a name sits beside other words,
  `to_cord_isolated` (U+2068 and U+2069) inside an `aria-label`, a
  `title`, or a string built for one (`to_cord_actor_label` for an actor
  named in one: a member's name isolated, "you" and the stand-ins as they
  are). A page's `<title>` stays plain.
- **Owed, not yet done:** a real screen-reader, bidi, input-method, and
  touch pass over the chat log, its controls, the mention picker, a
  chat form's files (the picker, its drop and paste, the chips, a message's
  images and downloads), the roster (the rail's list, the members
  tab's marks, and the two settings forms), and a forum (the thread list,
  a thread's nested replies and their flat run past the cap, its
  forms, their Ctrl+Enter included, the toast over what's waiting, its
  announcements and where focus goes once pressed, and the marks). Don't
  describe these as verified.
- The invites and settings tabs, and a space's settings page, show only to
  owners and stewards, and their pages guard themselves too, fetching
  nothing for anyone else.

The typed surface is generated: `action_specs.ts` lists every spec the
server mounts with every kind and the notifications it pushes,
`to_cord_action_specs` narrows it to a build's kinds, and
`action_collections.gen.ts` / `action_metatypes.gen.ts` /
`frontend_action_types.gen.ts` generate the typed modules (the last the
`FrontendActionHandlers` map). A new spec group goes in `action_specs.ts` and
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
  tabs, each `/c/[cord_id]/s/[space_id]` (a header row: a restricted
  space's glyph, the name, "keep as a permanent tab" while it's a preview,
  and for owners and stewards a gear, "manage {space}"; then "Seen by …"
  with, for them, a "change" link; then the kind's part. A line's page: who's
  on it, from a watch, before you join; join (disabled while the line is
  full), and once on it, the call's status, the mic, the camera, sharing
  your screen, leave, the stage while someone else shares, a tile for each
  camera on, the call's text, and who's speaking; a chat space's page: its
  messages, earlier ones as you scroll up, and the form to write one; a
  forum's page: its threads by recent activity or newest, "more threads",
  "start a thread", and the toast that puts new activity in order; an id
  the loaded list lacks shows the not-found view), under a forum space each
  `/c/[cord_id]/s/[space_id]/t/[thread_id]`,
  a thread's page ("back to {space}", its title, the opening post, the
  replies nested, the toast that shows new ones, and the reply forms; a
  space that isn't a forum of the cord shows the space's not-found view,
  and a thread the space doesn't hold, or a malformed id, the thread's),
  and under each
  `/c/[cord_id]/s/[space_id]/settings`, the space's settings for owners and
  stewards (who sees it, at `#who-sees-it`, the name, and delete; anyone
  else gets a quiet line, and a space they can't see the not-found view),
  the space's tab staying current there;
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
`default_transaction_isolation` is `read committed`. With a database,
a chat message's files go under `~/.cord/facts` (made `0700` at
boot; `$HOME` unset refuses the boot), never a setting. The ICE
vars (`FUZ_ICE_URLS`, `SECRET_FUZ_TURN_SECRET`, `FUZ_TURN_TTL_SECONDS`)
are optional, read by the spine's `IceEnv` in the same env read
(`runtime::read_env`), boot-only included, so a malformed one refuses the
boot (exit `2`) even where no line is mounted; unset lists no servers. The
README's table lists every variable; spine-wide names stay unprefixed and
cord-only ones take `CORD_`. `FUZ_TRUSTED_PROXIES`, the spine's, names the
reverse proxy whose `X-Forwarded-For` is believed, and is always required
(unset refuses the boot); `127.0.0.1,::1` is a local nginx, and `,` trusts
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
  once claimed and keeps a chat message's larger files (`~/.cord/facts`).
- **The env file** is `fuz_app_env_base` plus hand-written
  `FUZ_ALLOWED_ORIGINS`, `FUZ_TRUSTED_PROXIES=127.0.0.1` (the pinned zap's
  trusted-proxies recipe writes a prefixed name `cordd` doesn't read),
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
  upgrade, not the requests sent over the socket after it. The site's body
  cap stays 1 MiB; `/api/attachments` has a location of its own
  (`extra_locations`) taking up to the per-file cap, the body streamed to
  `cordd` unbuffered (`proxy_request_buffering off`), so the server's gate
  refuses before nginx spools anything, with the `/api` block's rate limit,
  connection caps, and `Authorization` forwarding repeated.
- **The deploy** builds locally (`cargo xtask check-release`, the release
  `cordd`, `gro build`, then the binary into `dist_artifacts/`, after
  `gro build` since it deletes `dist_*`) and gates on `/ready`. A rollback
  doesn't undo migrations, and a binary that declares fewer `cord`
  migrations than the database has applied refuses to boot (the spine's
  `binary-older-than-db`), so every migration fences a rollback past it.
  Two must never be forced past: `cord_steward_role_rename` (an older
  binary can't read its rows) and `cord_space_member_schema` (an older
  binary would show restricted spaces to everyone in their cord).
  `cord_presence_schema` isn't among them: an older binary has no roster,
  so it shows no one.
  `cord_chat_attachment_schema` isn't among them: an older binary shows a
  message of files alone as empty and serves none of its files.
  The `cord_forum` namespace fences nothing against a binary from before
  the forum: the spine checks only the namespaces a binary declares, so it
  boots over a database where the forum's migrations ran, leaving their
  tables alone (`/ready` ignores a table it doesn't expect); it reads a
  forum space as a kind it doesn't know, no space at all, which still
  counts toward the cord's cap. Once a binary declares `cord_forum`, each
  of its migrations fences as the others do, so a binary that knows only
  the counter refuses to boot over the threads' and posts' tables.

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

The same `run_app` with the test-only pieces, over `fuz_testing`'s testing
binary kit (`testing_spine_run_options`, `testing_standard_specs`,
`testing_action_manifest_factory`): the fast hasher, disabled rate limiters
(the room limiter aside), a daemon token under `CORD_DAEMON_TOKEN_DIR`
(required), `_testing_reset` (a fresh keeper, then a
truncate of cord's tables, the mounted kinds' (chat's and the forum's),
the cell tables, and the fact tables, and every line's seats and watches and every cord's
presence set, its watches and holds, dropped unannounced),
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
the manifest reports every method mounted above it. Its `invite_sweep` and
`attachment_sweep` are `Off`, so no sweep pass writes beside the suites (the
database suites drive the passes directly), and its facts directory is `facts` under
`CORD_DAEMON_TOKEN_DIR`. It mounts every space kind unless `CORD_TESTING_KINDS`
names the ones to mount (comma-separated kind names, or `none`; a blank
value, an unknown name, or a repeat refuses to start, exit `2`), read before
`db-status` so the report follows it; the `_testing_reset` truncate takes the
mounted kinds' tables only. `cordd` reads no such variable. It binds
`127.0.0.1:4161`. **Every cord table goes in its
column projections**, which `_testing_reset` truncates by, or rows outlive a
test. Never ship it: it is the only runtime
dependent of `fuz_testing`, and `cargo xtask check-release` fails if `cordd`
reaches `fuz_testing` or `fuz_audit` (the `testing_` prefix exempts
`testing_cordd` by name; `cord_server` takes `fuz_testing` as a
dev-dependency for its database suites, an edge the audit ignores).

## Testing

`gro test` runs the in-process vitest `unit` project: the twins
(`cord_action_specs.test.ts`, `cord_roles.test.ts`, `cord_text.test.ts`), the
generated surface (`action_specs.test.ts`), the pure helpers, and the state
classes in `src/test/ui/`, one file per module (`.svelte.` included,
`ui/cords_state.svelte.test.ts`; a big one may split by concern, as
`cord_chat_state.reactions.svelte.test.ts`). The state classes run over
fuz_app's `create_stub_api`; the socket over real `FrontendWebsocketClient`s
on fuz_app's mock sockets (`socket_clients.ts`) and `FakeTimers`;
`cord_error_text.ts` words a slot's failure for a test. No DOM in unit tests,
so logic lives in state classes and pure modules. Setup files:
`src/test/log_off.ts` turns every `Logger` off, and
`src/test/logged_error_gate.ts` installs fuz_app's logged-error gate: a test
fails on any error it logs, through a `Logger` that's off included, unless
it declares it (`expect_logged_error` for one it provokes,
`allow_logged_error` with a reason for one it tolerates).

Every database test opens a database of its own through the spine's
`fuz_testing::fresh_test_db`: an in-process pglet server by default, so
`cargo test --workspace` needs no setup, or, with `FUZ_TEST_POSTGRES_URL`
naming a PostgreSQL server and a role with `CREATEDB`, a database created and
dropped there per test. Rust unit tests live in `#[cfg(test)]` modules; the
suites in `crates/cord_server/tests/` are one per module family (`cords.rs`,
`cord_members.rs`, `cord_invites.rs`, `cord_newcomers.rs`, `cord_spaces.rs`,
`cord_lines.rs`, `cord_kinds.rs`, `cord_chat.rs`, `cord_forum.rs`,
`cord_sets.rs`, `cord_roster.rs`, the roster's setting and holds,
`cord_attachments.rs`,
the files' routes through `build_router` and the attachment sweep), plus
`cord_rpc.rs` (every verb through `build_router`'s assembled router),
`schema_ready.rs` and `kind_schemas.rs` (the `/ready` fixtures and the kinds'
namespaces), `columns.rs`, `transaction_isolation.rs`, `cordd_args.rs` (no
database), and the spine's censuses over the specs `cordd` mounts
(`request_reads_census.rs`, `rate_limit_census.rs`, `id_access_census.rs`,
`pool_census.rs`, `id_seeding.rs`); each module doc lists what it covers.
They share `tests/common/`, over the spine's `fuz_testing` (the fresh
database, actor and grant seeding, `in_tx!`, the lock-wait observers), with
`Remover` running the spine's own purge, soft delete, and grant revoke
through their exported phases, so a race test races the spine's own lock
order.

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
`src/test/cross_backend/*.cross.test.ts` over real HTTP and `/api/ws` against a
spawned `testing_cordd` through fuz_app's cross-backend harness; each test
fires `_testing_reset`. Its global setup builds the binary (with `-p`, since
`default-members` excludes it; `FUZ_TESTING_NO_REBUILD=1` skips the build)
and opens its database: a `pglet_server` of its own, or under
`FUZ_TEST_POSTGRES_URL` a PostgreSQL database `fuz_testing_cord_rust`
dropped after the run. It's gated behind `FUZ_TEST_CROSS_BACKEND`, so a bare
`gro test` skips it. `spine_suites` runs fuz_app's shipped spine suites,
gated on the capabilities `cord_backend_config.ts` states (the spine's
`ConsumerCapabilities`, its backdoors the kit's
`RUST_STANDARD_TESTING_BACKDOOR_METHODS`), the capability skips cord owes
declared with their reasons; the suites over the spine's reference policies
(its test room and presence authorizers) and over verbs cord doesn't mount
skip themselves with the spine's reasons, plus the rate census, the
id-access census (its tables in `cord_id_access_tables.ts`;
`src/test/id_access_census.test.ts`
runs it in `gro check` too), and the seeded-foreign runner
(`cord_id_seeders.ts`, `id_seeding.rs`'s twin). The other files are one per
verb family, as the Rust suites are (`auth` covers what the spine suites
leave out); `action_manifest` holds `all_cord_action_specs` to the registry
`testing_cordd` mounts (fuz_app's `assert_frontend_specs_registered`), and
`cord_attachments` drives a file's upload, its
message, its read, and its delete over raw HTTP, `cord_roster` a cord's
online roster over real sockets (two of a member's tabs are one person
present), and `cord_room_client` fuz_app's `RoomClient` over a cord's lines,
each tab a fuz_app `SocketTab`
(a join, a newer tab's join taking the seat, a rejoin after a dropped
socket, and one refused after a removal). `cord_subscriptions` also drives the client's
`CordSubscriptionsState`, `CordChatState`, and `CordChatReadState` over a real
socket, and `cord_forum` its `CordForumThreadsState` and
`CordForumThreadState`, each send held to settling within a bound (over
the socket directly, not `CordSocket`), and both over the cord's pushes
through `CordSubscriptionsState` across a dropped connection. The config is
`cord_backend_config.ts`, the declared surface `cord_surface_spec.ts`,
the shared steps `cord_cross_helpers.ts`.

The `cross_backend_rust_no_kinds` project runs
`src/test/cross_backend/no_kinds/` against a second `testing_cordd` spawned
with `CORD_TESTING_KINDS=none` over a database of its own (under
`FUZ_TEST_POSTGRES_URL`, `fuz_testing_cord_rust_no_kinds`): every kind's
verbs answer `method_not_found` over every transport, space create refuses
every kind as unknown, subscriptions still work, the registry equals
`to_cord_action_specs` for no kinds, and `/ready` passes with no `cord_chat`
or `cord_forum` table.

The `cross_backend_rust_forum` project runs
`src/test/cross_backend/forum_only/` against a third `testing_cordd` spawned
with `CORD_TESTING_KINDS=forum` over a database of its own (under
`FUZ_TEST_POSTGRES_URL`, `fuz_testing_cord_rust_forum`), a forum-only build:
the forum's verbs work, a line's and chat's answer `method_not_found` over
every transport, chat's `/api/attachments` routes answer as an unrouted path,
space create refuses `line` and `chat` as unknown, subscriptions and the
roster still work, a subscription hears `cord_forum_event`, the registry
equals `to_cord_action_specs` for the forum alone, and `/ready` passes with
the `cord_forum` tables and no `cord_chat` one.

```bash
npm run test:cross   # FUZ_TEST_CROSS_BACKEND=1 vitest run --project 'cross_backend_rust*', every project
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npm run test:cross   # on PostgreSQL
```
