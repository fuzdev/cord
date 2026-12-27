# cord_server

> The server library and `cordd`, its binary: an API-only Rust server over the
> fuz spine's crates.

**This file is a map.** Each module's `//!` doc holds its design, its locks,
and why. `cargo doc --document-private-items` renders them with their links.
The rules that reach past this crate are in the root `CLAUDE.md`.

## Where a subject is told

`src/lib.rs` is the overview: the routes, how the modules fit, and
**§ Lock order**, the one order every transaction's locks follow. Read it
before adding a lock, and add the lock's place to it.

**The process:**

- `main.rs` — `cordd`'s command line, strict, and its exit codes
- `runtime.rs` — `run_app`, `RunAppOptions` (the kinds mounted, the sweeps'
  schedules, the facts directory, the test seams), the env, the upkeep tasks
- `app.rs` — `CordApp`, the composition root
- `router.rs` — the routes, their layers and body caps, the migration chain,
  what `/ready` expects, the action registry, the per-action limiters
- `migrations.rs` — every table and why it's shaped so; § Kind namespaces,
  § Rollback, § The restricting foreign key

**Authority:**

- `roles.rs` — the roles, registered with no grant path; the offer policy
- `cord_authz.rs` — the exact-scope predicates and the member rules, pure

**Cords and their members:**

- `cord_queries.rs`, `cord_actions.rs` — cords as cells, the name rules; the
  cord verbs, and the helpers every action module shares
- `cord_member_queries.rs`, `cord_member_actions.rs` — membership, the live
  grant SQL, the cord lock, bans; the member verbs
- `cord_ban_queries.rs` — the `cord_ban` table
- `invite/` — links (`queries.rs`), newcomers' reservations
  (`redemption_queries.rs`), the sweep (`sweep.rs`), and the verbs, with what
  a token tells its holder (`actions.rs`)

**Spaces, and what every persisted kind shares:**

- `cord_space_queries.rs`, `cord_space_actions.rs` — spaces as cells, who
  sees one, `CordSpaceKind` and `CordKindMounts`; the space verbs
- `cord_kinds.rs` — `CordKinds`, the mounted kinds' state, verbs, and hooks
- `cord_space_gate.rs` — the gate every read and write of a kind's space
  passes
- `cord_space_write.rs` — the steps every write takes over the gate
- `cord_account_lock.rs` — the `account` row locks a write takes against a
  purge, several in id order
- `cord_space_counter_queries.rs` — the counters that number what's written,
  and starting someone read through a space
- `cord_read_marker_queries.rs` — each actor's place in a space, one table
  for every persisted kind
- `cord_text.rs`, `cord_text_word_chars.rs` — the rules for written text, and
  the `@username` tokenizer
- `cord_mention_queries.rs`, `cord_nonce.rs`, `cord_reactions.rs`,
  `cord_attachments.rs` — mentions, nonces, the reaction palette, and the
  rules a file follows

**Approval:**

- `cord_approval.rs`, `cord_approval_actions.rs` — a cord's and a space's
  switches, the one policy over them, and their verbs
- `cord_hold_queries.rs`, `cord_hold_actions.rs` — what waits (`cord_hold`),
  its cap and drops, what a refusal keeps and when the attachment sweep
  erases it, and reading and deciding it

**What's live:**

- `cord_sets.rs` — a cord's presence set: its subscriptions, its pushes and
  their audience, the removals' fence, the roster's holds
- `cord_presence_queries.rs`, `cord_presence_actions.rs` — the roster setting
- `cord_lines.rs` — lines as the spine's rooms, their evictions, the ICE
  servers a join answers

**Chat and the forum:**

- `cord_chat_queries.rs`, `cord_chat_actions.rs` — messages, revisions,
  mentions, reactions, read state
- `cord_chat_attachment_queries.rs`, `cord_chat_attachment_routes.rs`,
  `cord_chat_attachment_sweep.rs` — a message's files, the upload and the
  read (`/api/attachments`, outside the action registry), and erasing bytes
  no message carries
- `cord_forum_queries.rs`, `cord_forum_actions.rs` — threads, posts, and
  whom they mention; the forum's verbs
- `cord_forum_read_queries.rs` — what a reader has left to read in a forum:
  the one definition of unread, the marker per thread and the rows past it,
  which of it mentions the reader, and marking posts, a thread, or a forum
  read

A verb's inputs, answers, gates, and budget are in its `*_actions.rs` module
doc and its spec there.

## Writing here

- **A managing verb reads its caller's role afresh in its transaction.** The
  request's role-grant snapshot only answers `cord_not_found` early. The
  reads of a cord, its members, its links, its bans, and its list of spaces
  trust the snapshot for who's in the cord; every read of a kind's content,
  and of a space's list, reads membership afresh.
- **A change that takes someone out of a cord calls
  `CordSets::queue_members_left`**, last in its transaction, never the kinds'
  hook directly, and drops their holds (`query_cord_holds_drop_authors`).
- **A write answers who its push may reach only beside what it wrote**, so a
  repeat or a change that changes nothing has nothing to publish.

## The kinds' hooks

The base verbs know no kind. They call `CordKinds` (`cord_kinds.rs`), which
reaches only the mounted kinds. A hook named `queue_*` runs after the change
commits, and also when the commit step fails, since it may have landed. The
rest run in the caller's transaction.

In the transaction:

- `create_space_rows`, `delete_space_rows` — the rows a space's kind keeps
  for it: a chat or forum space's counter
- `member_joined_rows` — an accept brought someone in: chat and the forum
  read them through their spaces
- `write_hold`, `hold_draft_validate`, `hold_edit_is_written` — approving a
  hold writes it through its kind's ordinary write as its author; an author's
  new words for one follow its kind's rules, and a held edit changed back to
  its post's own words is withdrawn
- `hold_contexts` — what holds are about, for a decision: a held edit's
  post, a held reply's parent, their thread's title, one read per table for
  the batch (a plain read, in the read's transaction)
- `lock_space_audience` — before a change to who sees a space writes: chat's
  and the forum's counter
- `space_viewers_gained_rows` — who a space opened to: chat and the forum
  read them through it

After it:

- `queue_space_viewers_lost` — who a space closed to: a line evicts them
- `queue_space_deleted` — a line closes its room
- `queue_members_left_unfenced` — who left the cord: the lines evict them.
  Only `CordSets::queue_members_left` calls it

## Tests

Unit tests are in each module's `#[cfg(test)]`. The suites in `tests/` are
one per module family, beside:

- `cord_rpc` — every verb through the assembled router
- `schema_ready`, `schema_description`, `kind_schemas`, `columns` — the
  `/ready` fixtures, the whole schema, the kinds' namespaces, and the column
  registries
- `transaction_isolation`, `cordd_args` — the isolation check at boot, and the
  command line with its exit codes
- `request_reads_census`, `rate_limit_census`, `id_access_census`,
  `find_paging_census`, `pool_census`, `id_seeding` — the spine's censuses
  over the mounted specs, except `request_reads_census`, which holds the
  handlers to the spine's strict readers for query and path params

Each suite's module doc lists what it covers. They share `tests/common/`:
`CordDispatcher` calls verbs through the spine's dispatcher over the specs
`cordd` mounts; `held_tx!`, `commit_once_waited_on`, `purge_first`, and
`purge_second` build a race; and `Remover` runs the spine's own purge, soft
delete, and grant revoke, so a race test meets the spine's real lock order.

Every database test opens a database of its own through the spine's
`fuz_testing::fresh_test_db`: an in-process pglet server by default, or, with
`FUZ_TEST_POSTGRES_URL` naming a server and a role with `CREATEDB`, a
PostgreSQL database created and dropped for it. A test of what only
PostgreSQL has opens with `DB.postgres_only().open()` and carries
`#[ignore = "postgres-only: <why>"]`; one waiting on a pglet feature carries
`#[ignore = "pglet: <feature>"]`. The PostgreSQL leg runs everything:

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres cargo test -p cord_server -- --include-ignored
```

A run killed early leaves `fuz_testing_*` databases on that server; drop them
by the prefix.

After a migration change, regenerate the `/ready` fixtures (the column map is
the same on either engine) and the schema description (PostgreSQL 18 only),
and read the second's diff:

```bash
UPDATE_SCHEMA_READY=1 cargo test -p cord_server --test suite schema_ready::
UPDATE_SCHEMA_DESCRIPTION=1 FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres \
  cargo test -p cord_server --test suite schema_description:: -- --ignored
```

The fixtures hold column names alone. `schema_description.txt` is the whole
schema with every kind mounted, so its test, in the PostgreSQL leg, also
catches a changed type, default, constraint, or index.

The integration tests are one binary, `suite`: a new file in `tests/` takes a
`mod` line in `tests/main.rs`, and one file runs with `--test suite <file>::`.
A crate that gains database tests joins the PostgreSQL leg's `-p` list in
`.github/workflows/check.yml`. `cargo xtask check-release` holds both.

## testing_cordd

`crates/testing_cord_server` is the same `run_app` with the spine's testing
kit folded in through `RunAppOptions`: a fast hasher, no rate limiters but the
rooms', a daemon token, and the `_testing_*` actions. Its `main.rs` doc holds
what each is. What to know when changing the server:

- **`_testing_reset` truncates the tables the column registries list**, the
  mounted kinds' alone, so a table left out of its registry outlives a test.
- It runs no sweep; the database suites drive the passes directly.
- `CORD_TESTING_KINDS` names the kinds it mounts (comma-separated names, or
  `none`; every kind when unset). `cordd` reads no such variable.
- It binds `127.0.0.1:4161` unless `HOST` and `PORT` say otherwise, as the
  cross-backend suites' do, and needs `CORD_DAEMON_TOKEN_DIR`.
- **Never ship it.** It's the only runtime dependent of `fuz_testing`.
