# cord

> Cord is a self-hosted place for your people: a family, a friend group, a
> club, a team. It supports voice, video, and screenshare rooms, chat,
> and forums, with your feeds from Bluesky/Atproto and
> Mastodon/ActivityPub along with RSS/Atom/JSON Feed.

**Status: early.** A SvelteKit static frontend over `cordd`, an API-only Rust
server on the fuz spine. Accounts, cords, members, bans, invite links, the
online roster, and three space kinds work: lines (live calls), chat, and
forums. Feeds, the column dashboard, and linked Bluesky and ActivityPub
accounts are planned. The README's "What's here today" is the user-facing
list. Don't describe planned features as working.

**This file is rules and pointers.** The detail is in module docs, and each
rule below names the module that owns it. Read that doc before changing what
it covers, and put new detail there, not here. Two nested files map the dense
parts:

- `crates/cord_server/CLAUDE.md` — the server: its modules, the kinds'
  hooks, the database suites, `testing_cordd`
- `src/lib/ui/CLAUDE.md` — the frontend: its states and components, the
  rules that cross them, the routes, and the checks still owed

`ROADMAP.md` is the public order of the work. When a step lands or the
order changes, it changes in the same commit.

Conventions and standing rules: the [fuz-stack skill](https://docs.fuz.dev/skills/fuz-stack).

The gate has two sides, and the TS side's twin tests read the Rust sources, so
a change to either twin needs both:

```bash
gro check # typecheck, test, gen --check, format check
```

For Rust, use cargo directly:

```bash
cargo fmt --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo xtask check-release
RUSTDOCFLAGS="-D warnings" cargo doc --locked --workspace --no-deps --document-private-items
```

`gro check` runs neither ESLint nor a build, which CI adds, and neither side
runs the cross-backend suites or the PostgreSQL leg (§ Testing).

## Vocabulary and voice

- **Kinds**: a **cord** is the group ("join our cord"); it holds
  **spaces**, each with a kind and one or more views. A **line** is a live
  room (voice, video, screenshare, ephemeral text, no history; members join
  silent and each of mic, camera, and screen stays off until they turn it
  on). **chat** is persisted messages with unread markers. A **forum** holds
  threads with nested comments and reactions (a forum topic is a **thread**;
  sort order is a view choice; the reactions are planned). A **feed**,
  planned, is a source the cord pins (a Bluesky or ActivityPub feed, list,
  or account, or an RSS, Atom, or JSON Feed source), shown as a list of
  posts that each open into their thread, or as a timeline.
- **Who it's for**: your people, the ones you already know and chose, not
  strangers or an audience. The tagline is "plug unplug".
- **Views**: two switchable desktop layouts (sidebar plus main, column
  dashboard) and a phone single column, all over the same spaces. Only
  the sidebar layout is built: the dashboard, switching between the two, and
  the phone layout are planned.
- **Accounts**: the instance's own (operator-gated signup, cookie sessions);
  each cord is invite-gated, with three fixed roles (owner, steward,
  member); a space is visible to all members or a listed subset. Members
  control their own presence visibility, and the instance is honest about
  what it can see. A connected Bluesky or ActivityPub account, planned, is
  for feeds and posting, not for logging in; signing in with Bluesky comes
  later (`ROADMAP.md`).
- **Self-hosting**: one instance hosts several cords. Not federation, not a
  hosted service, not engagement-driven: never streaks, scores, or
  reputation, and no push notifications yet.

Voice for user-facing copy: describe Cord by what it is, never by contrast
with other products. Warm, low-key, unhurried.

## Where things live

Below, a bare `*.rs` module is in `crates/cord_server/src/`, and a `ui/`
path in `src/lib/`.

- `crates/cord_server/` — the server library and the `cordd` binary; its
  `tests/` holds the database suites, `expected_schema*.json` the
  `/ready` fixtures, and `schema_description.txt` the whole schema
- `crates/testing_cord_server/` — `testing_cordd`, the test-only server
- `src/lib/cord_action_specs.ts` — the wire's TS twin: cord's specs, error
  reasons, and limits
- `src/lib/cord_roles.ts`, `src/lib/cord_text.ts`,
  `src/lib/cord_text_word_chars.ts` — the twins of the member rules and of
  the rules for written text
- `src/lib/action_specs.ts` — every spec the server mounts and every
  notification it pushes, from which `gro gen` writes `action_metatypes.ts` and
  `frontend_action_types.ts`. `action_collections.gen.ts`, which writes
  `action_collections.ts`, lists the spec groups again, so a new group goes in
  both
- `src/test/` — vitest tests; `cross_backend/` holds the end-to-end suites
- `src/env.ts`, `src/hooks.ts`, `src/lib/cord_site.ts` — the static site
- `zap.ts`, `DEPLOY.md`, `.env.production.example` — the deploy
- `static/logo.svg`, `static/favicon.png` — the logo, drawn from `logo_cord`
  in `@fuzdev/fuz_ui/logos.ts`, its source, and changed with it

## Invariants

The rules someone editing elsewhere would break.

### Who may do what

- **Cord roles are checked at their exact scope.** A scope-blind check would
  let one cord's owner pass for every cord, so use the predicates in
  `cord_authz.rs`. An instance admin is a global `admin` grant, and gets no
  implicit access to a cord.
- **Every SQL read of who holds a role goes through `live_role_grant_sql` or
  `live_cord_grant_sql`** (`cord_member_queries.rs`), or, inside a larger
  predicate, the spine's `role_grant_live_sql` they're built on. A soft-deleted actor
  or account keeps its grants but is no member.
- **One role per actor and cord.** The spine can't hold this, so Cord's verbs
  do, and only they confer cord roles (`cord_authz.rs`, `roles.rs`).
- **The IDOR mask, in order**: the cord, then the space, then what's in it.
  Anyone outside a cord gets `cord_not_found`, as for a missing one, before
  anything in it is looked up. A space the caller can't see is
  `cord_space_not_found`, as a deleted one is. The room and presence verbs
  mask the same way (`cord_space_gate.rs`, `cord_lines.rs`, `cord_sets.rs`).
- **`cord_space_visible_sql` is the one visibility predicate**
  (`cord_space_queries.rs`). Every read of a space for a member goes through
  it, never through a flag read of its own.
- **No API tokens in production.** `main.rs` boots with `ApiTokens::Off`: the
  server reads no bearer, mounts no `account_token_*` verb, and deletes any
  token it finds. `testing_cord_server` takes every token, and the gates below
  hold there and in a server that lists methods for one.
- **Session only.** A verb takes a cookie session only, so a leaked API token
  can't reach it, when it confers or strips access, mints a credential, bans
  or lists whom a ban reaches, destroys, renames, pins, or locks something for
  everyone, speaks or shows someone in their own name, hears the cord live,
  or reads, decides, or switches what waits for approval. A verb that only
  reads for a member, leaves, revokes a link, changes what the caller alone
  sees, or acts on a seat, watch, or hold its own connection already has
  (`room_send` included) takes any credential. `cord_create` and
  `cord_admin_find` do too, gated on the global `admin` grant. An invite
  link's preview and redeem take callers with no account. Of the attachment
  routes, which aren't verbs, the upload and a held post's file take a
  session. Each `*_actions.rs` module doc says which and why, and the tests
  on both sides pin the lists.
- **Invite tokens are stored only as digests**, returned once at mint, and
  never listed or audited. A link lives only while its minter could still
  mint it (`invite/queries.rs`, `invite/actions.rs`).
- **The roster is hidden by default and private to its actor.** No verb shows
  a member's setting to another, nothing audits it, and the server decides
  where they show (`cord_presence_queries.rs`, `cord_sets.rs`).

### The data

- **Cords and spaces are cells, changed only through Cord's verbs.** Never
  rely on the spine's cell edit paths for them (`cord_queries.rs`,
  `cord_space_queries.rs`).
- **A cord's or a space's cell names no actor**: `created_by` and
  `updated_by` stay `NULL`, and the audit events are the record. A purge must
  never write those rows, since verbs hold them while they wait on accounts.
- **Membership changes run one at a time per cord**: the cord's scope lock,
  then the cord's row, then a fresh read that the rules apply to, never the
  request's snapshot. This needs READ COMMITTED, which `cordd` checks at boot
  (`cord_member_queries.rs`).
- **There is one lock order across every module**, the list in the server's
  `lib.rs` docs, § Lock order. A new lock states its place there.
- **Every write to a persisted space takes the steps in
  `cord_space_write.rs`**: the account, the gate, the counter, the audience
  again. Its types hold the gate before the counter; what a write locks
  between them is the caller's to order.
- **Whether a post waits for approval is `cord_post_waits`, asked once,
  under the counter** (`cord_approval.rs`): the cord's switch or the space's
  on, unless the writer is exempt (owners and stewards). A held post reaches
  a write only through approval's token, which deletes its hold as the last
  step before the write writes (`cord_space_write.rs` § Approval,
  `cord_hold_queries.rs`). A hold's row is locked after the counter and a
  chat message's row, never before, and before a forum post's or thread's
  row. Chat's create and edit ask it, and the forum's thread, reply, and
  edit.
- **`seq` orders, never time.** A `created_at` is its transaction's start, so
  it can sort a later commit earlier (`cord_space_counter_queries.rs`,
  `migrations.rs`).
- **Migrations are append-only**, except that an entry may be rewritten, and
  every database that ran it wiped, while no instance holds people's data.
  Each one fences a rollback past it (`migrations.rs`).

### What's pushed

- **A push to a cord goes only through `CordSets::queue_publish`**, behind
  the set's publish fence and with a `CordPushAudience`, which a write in a
  space reads under the space's counter. So someone removed hears nothing
  committed after, and a restricted space's pushes reach its viewers alone
  (`cord_sets.rs`).
- **A change to who sees a space never ends a cord watch.** The client reads
  any end of one as removal from the cord (`cord_sets.rs`).
- **Pushes arrive in any order, so a reader merges copies.** In chat the
  higher `revision` wins, and for reactions the higher `reaction_revision`;
  in a forum the higher `changed_seq`, for a thread and a post alike, never
  a thread's `activity_seq`, which only a reply moves. A purge moves no
  number and changes no author: the id stays, and names nobody
  (`cord_forum_actions.rs` § Pushes, `ui/cord_chat_state.svelte.ts`,
  `ui/cord_forum_tree.ts`). A held post's higher `revision` wins, alone,
  since every change to it moves that number; an approved one gives way once
  its kind's written copy arrives, or a read no longer lists it
  (`ui/cord_holds.ts`). Whether an
  unread forum post mentions the reader goes by change number too, the later
  of two equal ones winning, and the unread list, which answers none, counts
  as the newest heard before it was asked (`ui/cord_forum_unread.svelte.ts`).

### The kinds

- **Kinds mount at runtime, and the base names none.** The member, invite,
  and space verbs call `CordKinds`' hooks. The `cord` migration chain never
  references a kind's tables, nor one kind another's. On the wire an
  unmounted kind is a kind that doesn't exist (`cord_kinds.rs`,
  `cord_space_queries.rs`, `migrations.rs` § Kind namespaces). A frontend
  names the same mounts as its server (`src/lib/action_specs.ts`).

### The twins

Change both sides together. These tests read the Rust sources:

- `src/test/cord_action_specs.test.ts` — the error reasons, the numeric
  `CORD_*` limits, the `cord_*` methods, the pushes' methods, the kinds and
  their verbs, the name rules' characters, the reaction palette, the inline
  file types, and the cases in `BODY_CASES`, `CONTENT_TYPE_CASES`, and
  `NONCE_CASES`
- `src/test/cord_roles.test.ts` — every member-rule call in
  `cord_authz.rs`'s own tests
- `src/test/cord_text.test.ts` — the two character lists and `MENTION_CASES`

The `action_manifest` cross suite holds each spec's gates and budget to what
the server mounts.

### The frontend

- **Signed-in RPC goes only over the socket**, never falling back to HTTP,
  and a request the connection dropped has an unknown outcome
  (`ui/cord_socket.svelte.ts`). A chat message's files go over HTTP
  (`/api/attachments`), as the account routes do.
- **Only a definitive 401 signs the tab out.** A closed socket, a restart, or
  an outage signs out no one (`ui/cord_socket.svelte.ts`).
- **Never render a slot's `error` bare.** Word it through
  `use_format_cord_error` (`ui/cord_errors.ts`).
- **Names people chose are set apart from the app's words**: a `<bdi>` in
  markup, `to_cord_isolated` inside an attribute or a built string
  (`ui/cord_names.ts`).
- **Nothing is told by colour alone**, and a control is named for what it
  acts on ("edit your message from …").
- **A space names its audience, never a tag word like "private"**
  (`ui/cord_space_audience.ts`).

## Recipes

**A cord verb**: the spec and handler in its Rust module, reached from
`cord_action_specs()`, or from the kind's `action_specs` for a kind's own;
the TS twin in `cord_action_specs.ts`, added to
`all_cord_domain_action_specs` (a kind's own in its list,
`cord_chat_action_specs` or `cord_forum_action_specs`, and one over what waits
for approval in `cord_hold_action_specs`); any new `ERROR_CORD_*` reason or
`CORD_*` limit as a `pub const` on both sides (the twin sweep fails
otherwise); its credential gate by § Session only; its `with_id_access` and
rate class on the Rust spec, with its params in `inputs()` in
`tests/pool_census.rs` and, for an id it masks, a seeder in
`tests/id_seeding.rs` and `src/test/cross_backend/cord_id_seeders.ts`; for a
`*_find` verb, how it pages in `tests/find_paging_census.rs`; the
side-effect, session, and budget lists in
`src/test/cord_action_specs.test.ts`; words for new reasons in
`ui/cord_errors.ts`; `gro gen`; then a cross test.

**A cord table**: append a `Migration` in `migrations.rs` (its module doc says
when a shipped one may be rewritten); give it a `*_COLUMNS` const and register
it in `CORD_COLUMN_PROJECTIONS`, which the `tests/columns.rs` guard checks
and `_testing_reset` truncates by; regenerate `expected_schema.json` and
`schema_description.txt` (`crates/cord_server/CLAUDE.md` has both commands). A
table only one kind uses goes in the kind's namespace and registry instead.

**A space kind**:

1. a `CordSpaceKind` variant and a `CordKindMounts` field. `ALL` mounts it,
   every binary that names its mounts says whether it does, and
   `testing_cordd`'s `CORD_TESTING_KINDS` parse gains its arm
2. its state on `CordKinds`, an `Option` built in `CordKinds::new`, its verbs
   in `CordKinds::action_specs`, and its arms in the hooks
   (`crates/cord_server/CLAUDE.md` § The kinds' hooks). A kind whose posts
   can wait for approval also joins `holding_kinds` and the condition that
   mounts the hold verbs, in `CordKinds::action_specs`, `to_cord_action_specs`,
   and the cord's layout and settings page
3. its tables, if any, in a `cord_<kind>` namespace returned by
   `CordKindMounts::schemas`, with the fragment
   `expected_schema.<namespace>.json` (`migrations.rs` § Kind namespaces has
   the rules; a new fragment starts as a `{}` file, so its `include_str!`
   compiles), `schema_description.txt` regenerated, and a column registry named
   in `tests/columns.rs` and in `cord_tables` in `testing_cordd`'s `main.rs`. A
   kind that numbers its rows gains a `CordCountedKind`
   (`cord_space_counter_queries.rs`)
4. the TS twin's `CordSpaceKind`, its specs in `cord_kind_action_specs`, and
   its words in `CORD_SPACE_KIND_DESCRIPTIONS` once a page can show it

**A pushed notification**: its `CORD_*_METHOD` const, published through
`CordSets`; the `remote_notification` spec (`initiator: 'backend'`) in
`all_cord_action_specs`, so a push is parsed rather than warned about as an
unknown method; `gro gen`; then a `receive` handler in the
`FrontendActionHandlers` passed to `create_cord_rpc`.

**A test seam**: a `RunAppOptions` field, which `cordd` passes as `None`, or
a required choice like `invite_sweep`, where `cordd` names its production
value.

## Testing

- **Unit** (`gro test`): the twins, the generated surface, the pure modules,
  and the state classes, one file per module, a big one split by concern. No
  DOM, so logic lives in state classes and pure modules. The shared rows are
  in `src/test/ui/cord_fixtures.ts`, `src/test/rust_cases.ts` reads a table
  of cases out of the Rust sources, and a test fails on any error it logs
  without declaring it (`src/test/logged_error_gate.ts`). State classes run
  over fuz_app's `create_stub_api`, most calls a test answers by hand through
  `hold_calls` (`held_calls_test_helpers.ts`), the socket over
  `src/test/ui/socket_clients.ts`, timers over `fake_timers.ts`, and
  `cord_error_text.ts` words a slot's failure.
- **Database** (`cargo test --workspace`): each database test on an
  in-process pglet server of its own, so it needs no setup. `crates/cord_server/CLAUDE.md`
  has the suites and the PostgreSQL leg.
- **Cross-backend** (`npm run test:cross`): a vitest project per set of
  mounted kinds, over HTTP and `/api/ws`, each against a `testing_cordd` of its own.
  `cross_backend_rust` mounts every kind and runs
  `src/test/cross_backend/*.cross.test.ts`, fuz_app's shipped spine suites
  among them; `cross_backend_rust_no_kinds` mounts none (`no_kinds/`); and
  `cross_backend_rust_forum` the forum alone (`forum_only/`). The steps they
  share are in `src/test/cross_backend/cord_cross_helpers.ts`. A bare
  `gro test` skips them.

`FUZ_TEST_POSTGRES_URL` runs the last two on PostgreSQL:

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npm run test:cross
```

On GitHub CI the `build` job runs `gro check` with the build and the lint.
The `rust` job checks out fuz and pglet at `main` beside this repo, then runs
fmt, clippy, the tests on pglet, the PostgreSQL leg, `check-release`, and the
docs. The cross-backend suites run nightly, on pglet and then on PostgreSQL.

## Server runtime

`cordd` serves no static files. nginx serves the frontend in production, and
in dev Vite (port 5161, the one origin the dev env allows) proxies `/api` and
`/health` to `cordd` on port 4061. The README has how to run it and the table
of its environment variables. What to know before changing either:

- Without `DATABASE_URL` it runs boot-only (`/health` and `/`). It still
  needs `FUZ_ALLOWED_ORIGINS` and `FUZ_TRUSTED_PROXIES`, and a malformed ICE
  variable still refuses the boot.
- Spine-wide variables stay unprefixed (`FUZ_*`, `SECRET_FUZ_*`), and
  cord-only ones take `CORD_`. Where chat's files go (`~/.cord/facts`) is
  never a setting.
- `FUZ_TRUSTED_PROXIES` must name the reverse proxy. One it doesn't name
  makes every caller share the proxy's IP, so one client exhausts the per-IP
  budgets for everyone.
- `cordd` exits `0` on success, `2` when the caller must fix something, and
  `1` for everything else.

The spine crates are path deps into a sibling checkout of fuz, with a pglet
checkout beside it; cargo resolves only with both. `default-members` is
`cord_server` alone, so a bare `cargo build` never builds `testing_cordd`,
which must never ship: `cargo xtask check-release` fails if `cordd` reaches
test-only code. `rust-toolchain.toml` pins the toolchain, since the clippy
gate denies warnings.

## Deploying

`zap.ts` is the whole instance on one dedicated Debian 13 host, its comments
say why each piece is as it is, and `DEPLOY.md` is the operator's runbook. The
domain, the host, and the keys are `zap.env('NAME')` references resolved from
the operator's gitignored `.env.production`, so no instance value lives in
code. `gro check` typechecks `zap.ts`;
`zap config validate --env-file <file> zap.ts` checks it offline.

- `@fuzdev/zap` is pinned to an exact version and upgraded deliberately,
  since its recipes render what lands on servers. Keep the `zap` binary on
  the same 0.x minor.
- The deploy copies `cordd` into `dist_artifacts/` after `gro build`, which
  deletes `dist_*`, and gates on `/ready`.
- The host backs up the database and `~/.cord/facts` nightly and in the
  deploy's `prepare`, which stops the deploy when it fails. The copies stay on
  the host; `DEPLOY.md` § Backups has the restore. Data `cordd` keeps anywhere
  else on disk needs adding to the backup's `paths`.
- A rollback doesn't undo migrations, so an older binary refuses to boot past
  one. Some must never be forced past (`migrations.rs` § Rollback).
- A change to the routes or the socket can need one in `zap.ts`: the SPA
  fallback's order, the CSP's `blob:` images, the one location that takes
  bodies past 1 MiB, and the read timeout the heartbeats stay inside.

## The static site

cord.fuz.dev is this same frontend built with `PUBLIC_CORD_SITE=true`
(`npm run build:site`) and deployed to GitHub Pages with
`npm run deploy:site`. It has no server and never points at one, so nothing
there may request `/api`. `src/lib/cord_site.ts` tells how, and the instance
build is unchanged when the flag is unset. A new site page goes in
`CORD_SITE_PATHS`.
