# ui/

> The frontend: Svelte 5 state classes, the pure modules under them, and the
> components, over `cordd`'s API and fuz_app's RPC, room, and presence
> clients.

**This file is a map.** Each module's doc comment, a component's in its
`<script>`, holds its full behavior. The rules that reach past this
directory are in the root `CLAUDE.md`.

## The app's state

The root layout (`src/routes/+layout.svelte`) makes the state that lives as
long as the app, gives it by context so it survives navigation, and forgets
it when the signed-in account changes:

- `cord_rpc_context` (`rpc.ts`) — the throwing `api`, the `socket`, and the
  build's `mounts`
- `cord_auth_state.svelte.ts` — the session, set on fuz_app's
  `auth_state_context` too
- `cord_socket.svelte.ts` — the account's WebSocket: routing, waiting
  requests, reconnects, and the session re-check
- `cords_state.svelte.ts` — your cords
- `cord_subscriptions_state.svelte.ts` — the cords this tab hears live, who's
  online in each, and the routing of their pushes
- `cord_spaces_state.svelte.ts`, `cord_space_audience_state.svelte.ts`,
  `cord_space_tabs.svelte.ts` — the open cord's spaces, who sees the
  restricted ones, and its space tabs; here rather than in the cord layout
  because the rail nests them
- `cord_presence_state.svelte.ts` — your roster setting
- `cord_page_visibility.svelte.ts` — whether the page is visible
- `cord_call_state.svelte.ts` — with lines mounted: the call, its media and
  text, and the lines watched
- `cord_chat_read_state.svelte.ts` — with chat mounted: your place in each
  chat space and what's unread
- `cord_forum_read_state.svelte.ts` — with the forum mounted: the posts left
  to read in each thread (`cord_forum_unread.svelte.ts`), and sending the
  ones seen (`cord_forum_mark_sender.ts`)
- `cord_space_read_states.ts` — those two by kind, as the rail reads them.
  When each loads a cord is one `CordUnreadLoader`'s
  (`cord_unread_loader.svelte.ts`)

It names the build's kinds once (`CORD_KIND_MOUNTS_ALL`), for
`create_cord_rpc` and `CordSpacesState`. A build without a kind makes none of
that kind's state, and its views do without.

## A page's state

Built by the page that shows it:

- `cord_page_state.svelte.ts` — a cord's pages share one `CordPageState`: the
  cord, its members, your role, and the names of who wrote what
- `cord_holds_state.svelte.ts` — with chat or the forum mounted, the cord
  layout's one `CordHoldsState`: what waits for approval, kept live, which
  the waiting page and the spaces' views share; `cord_hold_contexts.svelte.ts`
  — what the waiting page's holds are about, read in batches apart from them;
  `cord_hold_edit_drafts.svelte.ts` — the waiting page's open edits, kept as
  a post moves between its sections
- `cord_members_state.svelte.ts`, `cord_bans_state.svelte.ts`,
  `cord_former_members_state.svelte.ts`, `cord_invites_state.svelte.ts`
- `cord_chat_state.svelte.ts` — an open chat space: paging, sending, editing,
  deleting, reacting, the merge rules, catching up, gaps, marking read
- `cord_attachment_uploads.svelte.ts` — a chat form's files and their nonce
- `cord_forum_threads_state.svelte.ts`, `cord_forum_thread_state.svelte.ts` —
  an open forum's thread list, and an open thread: paging, replying,
  editing, deleting, pinning and locking, the merge rules, catching up by
  change number
- `cord_forum_reading.svelte.ts` — which of an open thread's posts are unread,
  and reading them as they're seen
- `cord_join_state.svelte.ts` — an invite link and a newcomer's way in

Shared under them: `cord_catch_up.svelte.ts` (when a view reads what it could
have missed), `cord_text_draft.svelte.ts` (a form's draft, and the shape a
send answers in), `cord_marks.svelte.ts` (what's marked until it's seen).
Beside them, `cord_message_focus.svelte.ts` holds where focus goes as an
edit closes or a confirmed delete lands, for chat's log and a forum thread,
and as a held post is decided, withdrawn, or dismissed.

## The pure modules

Rules and words kept apart from the page, so they're tested without one:
`cord_errors.ts` (every refusal in words), `cord_names.ts`,
`cord_time.svelte.ts` (the logs' clock, and a time in words),
`cord_line_wire.ts`, `cord_message_log.ts`, `cord_mention_picker.ts`,
`cord_mentions.ts` (a body's mentions in runs, and a space's members to
offer, for chat and the forum alike),
`cord_reactions.ts`, `cord_attachments.ts`, `cord_online.ts`,
`cord_space_audience.ts`, `cord_forum_tree.ts`, `cord_forum_thread_list.ts`,
`cord_holds.ts` (which copy of a held post wins, where it shows, and the
waiting page's sections and quotes), `cord_approval.ts` (the switches'
words, and a form's line where posts wait), `cord_forum_sends.ts`,
`cord_waiting_toast.ts`, `keyboard.ts`, `double_click.ts`,
`route_params.ts`, `media_device_options.ts`, `media_dropouts.ts`.

## The components

- **The shell** — `CordNav`, the rail, with the call bar and `CordNavRoster`;
  `Tabs` and `Tab`, the route tabs; `CordSpaceTabStrip`, a cord's space tabs
- **A cord** — `CordNameForm`, `CordMembers`, `CordFormerMembers`, `CordBans`,
  `CordInvites`, `CordInviteForm`, `CordNewcomerForm`
- **Who sees a space** — `CordSpaceAddForm`, `CordSpaceAudience`,
  `CordSpaceAudienceForm`, `CordMemberPicker`, `CordAudienceGlyph`
- **The roster** — `CordOnlineMark`, `CordPresenceSetting`,
  `CordPresenceCordForm`
- **A line** — `CordLineSpace`, with `CordCallControls` (the rail's too),
  `CordLineMember`, `CordLineTile`, `CordLineStage`, `CordLineText`
- **A chat space** — `CordChatSpace`, with `CordAttachmentPicker` and
  `CordMessageAttachments`
- **A forum** — `CordForumSpace`, `CordForumThreadForm`, `CordForumThread`,
  `CordForumBackLink`, with `CordWaitingToast`, `CordMark`,
  `CordForumUnreadButton`, and `CordMarkAllRead`
- **What waits for approval** — `CordHeldPost` (a held post, except a new
  message in chat's log) and `CordHoldControls` (its
  author's and its deciders' controls, chat's log's too); the switches,
  `CordApprovalForm` (the cord's) and `CordSpaceApprovalForm` (a chat or
  forum space's)
- **Shared by the kinds** — `CordMessageLog` (a line's text and chat),
  `CordMessageForm` (those and a forum's replies and their edits),
  `CordTextField` (the field of that form and of `CordForumThreadForm`, with
  `CordMentionPicker`), `CordMentionText` (a body's mentions marked),
  `CordMessageControls` (a chat message's and a forum post's edit, delete,
  and remove),
  `CordReactionChips`, `CordReactionPalette`, and `CordCatchUpNotice` (chat
  and forums)
- **The a/v check** — `MediaCheck` and its `Media*` parts, over fuz_ui's
  browser media
- **Offered roles** — `RoleGrantOffers`, the roles offered to the signed-in
  account, on `/account` and where `/admin` refuses it
  (`role_grant_offers.ts`)
- `ChoiceButtons` — one of a few, picked from buttons in view

## Rules that cross modules

**State classes:**

- Each operation is a fuz_app `AsyncSlot`, or a `KeyedAsyncSlot` per row, and
  its failure a `RequestError`. Word one where it renders, through
  `use_format_cord_error`. The exception is a send that settles in its state
  class (a line text, a chat message, a forum post), with its words set
  there. Another is `CordHoldContexts`, which reads in batches and words any
  failure the same way, so it keeps no error.
- A `fetch`, a `reset`, and whatever takes a push read nothing trackably, so
  an `$effect` may call them. A method that does read says so in its doc.
- A state that outlives its cord drops an answer for a cord it has moved off,
  and answers only for the cord asked about. One built per space or thread is
  keyed by it in the page, and changes nothing after `dispose`.

**What's live:**

- A push reaches a tab only while its cord is subscribed on the current
  connection, so a view reads again after a new subscription its own load
  didn't cover (`CordCatchUp`, over `CordSubscriptionsState.subscribed_since`).
- A space's pushes come through `CordSubscriptionsState.listen`, the open
  page's, or `listen_all_spaces`, for what follows every space: the root's
  read states, the cord layout's holds, and the waiting page's contexts.
  `cord_spaces_changed` reaches the root's `on_spaces_changed` (the unread
  counts), then `listen_spaces_changed`: the root's (the spaces, their audiences, the
  members) and the cord layout's (the open cord, as a flip of its approval
  switch pushes it). Each new subscription to a cord after its first reaches
  `listen_spaces_changed` too, since a push may have been missed while the
  socket was down; every one of those reads is quiet.
- A read refused because the space is gone calls `on_space_gone`, as a refused
  write does in a forum. It has the cord's spaces loaded again, so the page
  turns into its not-found view.
- **In a forum nothing others write moves what's being read.** It waits
  behind a `CordWaitingToast`; what this tab writes shows at once.
- **What's unread counts the same wherever it shows**, from the kind's one
  read state: a page tells it what its own reads answered and what's been
  seen, and keeps no count of its own. A post behind the toast hasn't been
  seen, so it stays unread. Whatever shows every kind's counts asks
  `cord_space_read_states_context`, never which kind a space is.
- A nonce marks a write as this tab's own only with the signed-in actor as
  its author, since every reader sees the nonces. A form that keeps its words
  until a send lands keeps the nonce with them, so sending again can't post
  twice.

**Gates:**

- Session views wait on `session_checked`, and signed-in ones gate on
  `signed_in`. A gate in front of one of fuz_app's forms never waits on
  `verifying`, which would unmount the form mid-submit.
- Admin UI gates on `auth_state.is_admin`, the global grant. The root layout
  rechecks the session on a pushed `role_grant_revoked`, so the gate closes
  without a reload.
- A tab or a control hidden by role is a courtesy: a managers' page guards
  itself too and fetches nothing for anyone else, and the server judges
  again.

**Words and access:**

- A page that names who wrote what it shows hands their ids to
  `CordPageState.ensure_actors`, waiting ones included. Until the list is read
  again someone it lacks is "someone", a former member only after.
- A name in markup beside other words sits in a `<bdi>`. In an `aria-label`,
  a `title`, or a string built for one it's wrapped by `to_cord_isolated`, or
  `to_cord_actor_label` for an actor. A page's `<title>` stays plain.
- Shapes tell states apart, colour only beside them: a pressed chip has a
  ring, a mention is bold, the roster's ring isn't the unread dot.
- History and reactions sit outside the log's live region.
- While a form submits, its fields are `readonly` (`CordMessageForm`'s
  stays editable) and its button `aria-disabled`, so focus stays and a
  failure keeps what was typed.

## Routes

In `src/routes/`, prerendered signed out and filled in by the browser:

- `/` — the intro; signed in, your cords, and a create form for instance
  admins
- `/about`, `/av` — the project; the a/v check, all local, for anyone
- `/login`, `/signup`, `/account` — fuz_app's forms, and on `/account` any
  role offered to you, your roster setting, and your sessions
- `/join` — where an invite link lands (`/join#<token>`; the fragment never
  reaches a server)
- `/admin` — the gate (health, bootstrap, login, and for an account that
  isn't an admin, who can grant it the role and any role offered to it), then
  `accounts`, `audit`, `cords`, `invites`, and `sessions`

A cord's pages aren't prerendered: the web server falls back to the build's
`spa.html` for all of them. The `c/[cord_id]` layout holds the session gates,
the not-found view, and the loading and error states, and mounts a page only
once the route's cord has loaded:

- `/c/[cord_id]` — the overview: your role, the spaces, adding one, your
  roster override
- `members`; `waiting`, what waits for approval, its tab shown while
  anything may; for owners and stewards `invites` and `settings` (its name,
  and, in a build with chat or the forum, its approval switch, owners
  changing it)
- `s/[space_id]` — a space, by its kind; `s/[space_id]/settings` — who sees
  it, its approval switch (not a line's), its name, and deleting it, for
  owners and stewards
- `s/[space_id]/t/[thread_id]` — a forum's thread

## Still owed

None of this has been checked with a real screen reader, right-to-left names,
an input method, and touch. Don't describe it as verified:

- the chat log and its controls, the mention picker
- a chat form's files: the picker, drop and paste, the chips, a message's
  images and downloads
- the roster: the rail's list, the members tab's marks, the two settings
  forms
- a forum: the thread list, nested replies and their flat run past the cap,
  the forms and Ctrl+Enter, the waiting toast's announcements and where focus
  goes once it's pressed, the marks, "{n} unread" and the next one's button,
  "@{n}" above it and what its next button offers, a post's mention marks
  and the rule beside one mentioning you, the row's and the rail's "@" words,
  the picker in the body fields that offer mentions, the thread form's post
  among them,
  "mark all read", a post's controls and its edit forms, the pin and lock
  buttons and their words, and the words kept to copy where a thread can't
  take them
- what waits for approval: the marks and their rule, the held posts in the
  log and the forum, their controls and edit forms, the waiting tab's count,
  the waiting page, the two switches and their words, and the forms' line
  where posts wait (read as each field's description)
