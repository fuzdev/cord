# Cord

[<img src="static/logo.svg" alt="two teal socket faces leaning apart, a plug reaching toward each, joined by one looped cord" align="right" width="192" height="192">](https://cord.fuz.dev/)

> self-hosted voice, video, chat, and forums for connection with your people 🔌 pre-alpha

> ⚠️ **Not ready to be used.** There is no release and no supported install.
> Lines, chat, and forums work; feeds, the column dashboard, the phone
> layout, forum reactions and attachments, and linked Bluesky and ActivityPub
> accounts are planned. APIs, wire shapes, and the database schema break
> without notice, and its security is not ready to be trusted.

_plug unplug_

Cord is a self-hosted place for your people: a family, a friend group, a
club, a team. It supports voice, video, and screenshare rooms, chat,
and forums, with your feeds from Bluesky/Atproto and
Mastodon/ActivityPub along with RSS/Atom/JSON Feed.

Cord is part of the [Fuz stack](https://www.fuz.dev/stack)
([intro post](https://www.fuz.dev/blog/1-fuz-is-a-free-software-stack-for-human-agency), [@fuzdev](https://github.com/fuzdev)).

AI disclosure: this codebase is LLM-generated with uneven human review.

## What it is

A **cord** is your group ("join our cord"). Inside it, everything is a
**space**, and each space has a kind:

- **line**: a live room with voice, video, screenshare, and text that
  isn't saved. You join silent, and your mic, camera, and screen each stay
  off until you turn them on.
- **chat**: saved messages, with unread markers so you can catch up.
- **forum**: threads with nested comments, sorted by activity or newest
  first. Reactions are planned.
- **feed**, planned: a source the cord pins so everyone sees the same thing: a
  Bluesky or ActivityPub feed, list, or account, or an RSS, Atom, or JSON
  Feed source. Read it as a list of posts that each open into their
  thread, or as a timeline.

The same spaces are to be seen through different views. Today there is a
sidebar with the active space beside it. Planned: a dashboard of spaces in
columns side by side on desktop, a single column on a phone, and more ways
to view a space's contents, like a list, a tree, or a table.

Accounts belong to your instance, the operator decides who can sign up,
and each cord is joined by invite. Each cord has owners, stewards, and
members, and a space can be open to the whole cord or to a chosen few.

Connected accounts are planned, for later: a member will be able to connect a
Bluesky account (or any atproto PDS account) or an ActivityPub account, to get
personal feed columns and to post, reply, like, and repost from inside Cord.
Nobody will need one to hang out or to read the cord's shared feeds.

Cord is built around the people in it. Members decide who sees them online,
globally and per cord. The instance aims to be plain about what its operator
can and can't see. There are no streaks or scores and no push notifications
to start; unread markers and highlighted mentions wait for when you come
back. Your cord's chats and forums live on your instance, in its own
database.

## What's here today

- a SvelteKit static frontend (`src/routes/`) with the account pages:
  logging in and out, invite-gated signup, claiming a fresh instance, your
  account and its sessions, and an admin area for minting signup invites
  and managing accounts and sessions
- cords: the instance's admins create cords and become their owners; the
  home page lists your cords (or, for an instance admin with none, offers
  to create the first), each cord has a page with its name, your role, and its
  members, its owners and stewards can rename it, and the admin area lists
  every cord with its member count
- invites and members: owners and stewards share invite links, and the
  instance admins among them can make ones that welcome someone new to the
  instance; the cord's members can be given roles, removed, banned and
  unbanned, or leave, as long as the cord keeps an owner
- spaces: a cord's owners and stewards add spaces to it (lines, chats, and forums),
  rename them, and delete them; its members see them in the rail and open
  them as tabs on the cord's page, a preview tab and the ones they keep
  (remembered in the browser)
- who sees a space: a space is open to everyone in the cord, or only to
  the members its owners and stewards choose, along with the owners and
  stewards themselves, who always see it. They choose when they add a
  space and can change it later from its settings; each space's page
  says who sees it, and in the rail a small figure of two people marks
  each space that isn't open to everyone
- voice and video on a line: a line's page shows who's on it; joining turns
  nothing on, and your mic, camera, and screen stay off until you turn them
  on; whoever has their camera on shows in a tile above the list, and a
  screen someone shares shows large above those, with its sound and a volume
  for it (the newest share, or the one you pick); the sound and video go
  from browser to browser, so everyone on a line can see each other's IP
  address, and the server only relays how each can reach the others; the rail
  shows how many are on each line of the cord you're on, and a call bar keeps
  the call going as you move around. A call can cross networks through the STUN
  and TURN servers the operator configures; with none, it connects only where
  browsers can reach each other directly, as on one network. A camera's picture
  gets smaller as a line fills, and a screen sends a few frames a second; at
  most `CORD_LINE_VIDEO_MAX` cameras and screens are on at once. Sharing needs
  a browser that can share a screen; most phone browsers can't
- text on a line: whoever's on a line can write to the others there; it
  passes through the instance's server, which can read it but doesn't save
  it; each person's copy is gone when they leave, and nobody who joins
  later sees it; the call bar counts messages that came while the line's page
  wasn't open; anyone on the line can react to a message from a small set of
  emoji, and those reactions go when the text does
- chat: a cord's members write in a chat space and read its whole
  history, loading earlier messages as they scroll up; the messages are
  saved on the instance, where its operator can read them too, and new
  ones arrive live; each member can edit and delete their own (the
  operator can still see what an edited message said before; a delete
  removes the text), and owners and stewards can remove others' by the
  same rules as removing a member, a note taking the message's place; the
  instance saves each member's place in each chat space, so a space opens
  at their first unread message, and the rail counts what's unread; an
  `@username` mentions a member, typing an `@` offers the members who see
  the space to pick from, and a message mentioning you is marked, as is its
  count in the rail; members react to messages from a small set of emoji, each
  reaction showing who it's from
- forums: a cord's members start threads in a forum space, each with a title
  and an opening post, and reply to any post, the replies nesting under it;
  the threads list by recent activity or newest first, and each opens on a
  page of its own; they're saved on the instance, where its operator can
  read them too. New replies and threads arrive live without moving what
  you're reading: reply counts change in place, and a button at the bottom
  says what's new, then puts it where it belongs, marked until you've seen
  it. Each member can edit and delete their own posts, an opening post's
  edit taking the thread's title with it, and owners and stewards can remove
  others' by the same rules as in chat, a note taking the post's place; a
  thread whose opening post is gone lists as a deleted thread while its
  replies stand. Owners and stewards pin a thread to the top of the list by
  recent activity, and lock one so only they can reply or edit there, while
  everyone can still delete what they wrote. A post is unread until it's
  been on your screen: the rail counts the threads with something unread,
  each thread says how many of its posts are, and a button in it goes to the
  next one; a forum or a thread can also be marked all read. An `@username`
  in a post mentions a member as it does in chat, typing an `@` offers the
  members who see the forum, and a post mentioning you is marked. While one
  is unread, so are the forum's count in the rail and the thread's in the
  list, and a second button in the thread goes to it
- approval: posts and edits in a cord's chats and forums can wait until an
  owner or a steward approves them. It starts on in a new cord; its owners can
  turn it off, or have a single space always wait. Owners' and stewards' own
  posts never wait. The author sees their waiting post, and can edit or
  withdraw it; owners and stewards decide on a page that shows what each post
  is about. A post that isn't approved stays readable to its author and the
  cord's owners and stewards for 30 days, unless its author dismisses it
- who's online: each member chooses whether the members of their cords
  can see when they have Cord open, off until they turn it on, and can
  choose differently for any cord; the rail lists who's online in the cord
  you're on and the members tab marks them. It shows only that someone is
  here, never which space they're in or what they're doing; the instance itself knows when
  you're connected either way
- files in chat: up to 10 per message, 25 MB each; pictures show in the
  message, other files download, and only the space's members can open them
- an a/v check page, for anyone: your camera, mic, screen share, and
  output, a recording, and a WebRTC call to itself, all local to the
  browser
- the server, `crates/cord_server` (the `cordd` binary): accounts and
  sessions, invite-gated signup, first-account bootstrap, the cord, invite,
  member, and space actions, the chat actions (writing, paging, editing,
  deleting, reacting, and read state), the upload and serving of chat
  messages' files, the forum actions (starting threads, replying, editing
  and deleting posts, pinning and locking threads, listing threads and their
  posts, and read state), the approval actions, the subscriptions that push
  what changes in a cord's chats and forums to its members' open tabs, the
  online roster and its setting, the
  room actions a line's call runs on, a JSON-RPC endpoint, a WebSocket
  endpoint, and health and readiness checks

Lines came first, since hanging out is the point, then chat and forums.
Feeds are planned; the order the rest comes in is
[ROADMAP.md](./ROADMAP.md).

## Planned shape

- **Server**: an API-only Rust server built on [fuz](https://www.fuz.dev/)'s
  Rust server crates (accounts and sessions, database, actions, realtime).
- **Frontend**: a SvelteKit static build, served by the instance's nginx.
- **Storage**: Postgres. A cord and its spaces are cells, the fuz stack's
  shared data shape, and messages, threads, and posts are planned to answer
  the same cell interface, so a view written once can show any of them.
- **Calls**: WebRTC in a full mesh, which suits small groups, over coturn
  on the instance: it answers STUN, and relays as TURN where the operator
  configures it. Calls are to go through that relay unless an owner makes a
  line direct, so the people on a line don't learn each other's IP addresses.
- **Self-hosting**: one instance can host several cords, each invite-gated.
  A zap config for a single Debian host is here today (see
  [Deploying](#deploying)); docker compose behind your own reverse proxy
  is planned, along with a self-hosting guide. Only the optional Bluesky
  connection needs the instance at a public HTTPS origin; everything else
  runs fine on a LAN. There is no hosted service.

## Developing

Prerequisites:

- Node.js, the version in `package.json` `engines`
- the Rust toolchain pinned in `rust-toolchain.toml` (rustup installs it
  automatically)
- [Gro](https://github.com/fuzdev/gro) for the `gro` commands, installed
  globally (`npm i -g @fuzdev/gro`); the `npm run` scripts work without it
- for the server only, [fuz](https://github.com/fuzdev/fuz)'s Rust server
  crates and [pglet](https://github.com/fuzdev/pglet) checked out beside
  this repo (see [The server](#the-server)); the frontend builds without
  them

```bash
npm i
gro dev    # or `npm run dev`, the frontend dev server on localhost:5161
gro check  # typecheck, test, gen check, format check
gro build  # production build of the static frontend
```

The build in `build/` is static files plus `spa.html`, which whatever
serves them must fall back to for paths with no prerendered page (a cord's
pages, `/c/<id>` and its tabs).

### The server

`cordd` is built on fuz's Rust server crates, which aren't published yet.
Building it needs a checkout of them beside this repo, at the paths the
root `Cargo.toml` names, and a checkout of pglet beside that, as `pglet/`
(fuz's test harness depends on it by path, and cargo loads it for any
build); without both, cargo can't resolve the workspace, so the server
doesn't build from this repo alone. The frontend builds and
checks on its own.

The Rust side uses cargo directly:

```bash
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --check
cargo xtask check-release   # no production binary links test-only code
```

The workspace's crates live in `crates/`: `cord_server` (the `cordd`
server), `testing_cord_server` (`testing_cordd`, a test-only build of the
same server with a fast password hasher, a test reset action, and no rate
limits; never deploy it), and `xtask`, whose `check-release` fails if
`cordd` depends on any test-only crate.

To run `cordd` locally you need Postgres. Copy `.env.development.example`
to `.env.development`, fill in `SECRET_FUZ_COOKIE_KEYS`
(`openssl rand -hex 32`), load it into your shell, and run the server:

```bash
createdb cord
cp .env.development.example .env.development   # then edit it
set -a; . ./.env.development; set +a           # load it (bash)
cargo run -p cord_server                       # cordd, on 127.0.0.1:4061
```

`cordd` reads only its process environment:

| Variable                           | Purpose                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `DATABASE_URL`                     | Postgres connection; unset runs a boot-only server (`/health` and `/`)   |
| `FUZ_ALLOWED_ORIGINS`              | always required: comma-separated origins (`http://localhost:5161`)       |
| `FUZ_ALLOW_ORIGIN_WILDCARDS`       | `true` lets a wildcard origin boot (refused otherwise); `true`/`false`   |
| `SECRET_FUZ_COOKIE_KEYS`           | required with a database: cookie-signing keys, 32+ characters each       |
| `FUZ_BOOTSTRAP_TOKEN_PATH`         | token file that opens first-account bootstrap                            |
| `FUZ_DB_CHECKOUT_TIMEOUT_MS`       | a request's pool checkout bound in ms (default 5000); failing it is 503  |
| `FUZ_DB_AUDIT_CHECKOUT_TIMEOUT_MS` | an audit write's pool checkout bound in ms (default 30000)               |
| `HOST`, `PORT`                     | bind address, default `127.0.0.1:4061`                                   |
| `FUZ_TRUSTED_PROXIES`              | required: proxy IPs/CIDRs trusted for `X-Forwarded-For`; `,` for none    |
| `NO_COLOR`                         | set, logs are plain text (production sets it for journald)               |
| `FUZ_ICE_URLS`                     | comma-separated `stun:`/`turn:`/`turns:` URLs a call's browsers use      |
| `SECRET_FUZ_TURN_SECRET`           | required when a TURN URL is listed: the relay's shared secret, 32+ bytes |
| `FUZ_TURN_TTL_SECONDS`             | a TURN credential's life, 600 to 604800 (default 43200, 12 hours)        |

The ICE variables are optional. Unset, a call's browsers connect only
where they reach each other directly, as on one network, which is all local
development needs. `FUZ_ICE_URLS` lists the STUN and TURN servers each join
answers; a TURN URL needs `SECRET_FUZ_TURN_SECRET`, the secret the relay
shares (coturn's `static-auth-secret`), from which `cordd` mints each seat a
credential that expires after `FUZ_TURN_TTL_SECONDS`. A malformed value, or a
secret or TTL set without a TURN URL, refuses the boot.

It runs its migrations on start. With the server up, the frontend dev
server proxies `/api` (WebSocket included) and `/health` to port 4061, so
the two work together on one origin; if you move `cordd` with `HOST` or `PORT`,
change the proxy target in `vite.config.ts` too. On a fresh database,
write a token to the file at `FUZ_BOOTSTRAP_TOKEN_PATH` before starting
`cordd`; it must be owner-only (mode `0600`), which
`(umask 077; openssl rand -hex 32 > <path>)` gives you. Then open `/admin`
in the frontend and submit the token to create the first account, which is
the instance admin. After that, the instance admin mints invites at
`/admin/invites`, and new accounts sign up at `/signup` with a username or
email that matches an invite (or freely, if an instance admin turns on open
signup there).

The server's routes:

- `GET /health`: liveness
- `GET /ready`: readiness; checks the database schema against
  `crates/cord_server/expected_schema.json`, merged with the fragment of
  each mounted space kind with tables of its own
- `/api/account/{status,login,logout,password}`: sessions and the account
- `POST /api/account/bootstrap`: first-account creation, token-gated
- `POST /api/account/signup`: invite-gated signup
- `/api/rpc` (GET and POST): JSON-RPC 2.0 with the account, instance-admin,
  role-grant offer, and cord actions
- `/api/ws`: the same actions over a WebSocket, and the notifications the
  server pushes; the frontend holds it open while signed in and sends its
  signed-in JSON-RPC over it, using `/api/rpc` only while signed out
- `/api/attachments`: with chat, a message's files: the upload, over a
  session, and the read
- `GET /api/admin/audit/stream`: the audit log as a live server-sent event
  stream, for instance admins signed in with a session

`cordd db-status` prints a read-only report of the database's tables and
migrations.

### Tests that need Postgres

`gro test` and `cargo test --workspace` need no database: the Rust database
tests run each on an in-process [pglet](https://github.com/fuzdev/pglet)
server of its own. The few that test what only PostgreSQL has, or wait on
a pglet feature, are ignored there; to run every database test on
PostgreSQL, name a server and a role with `CREATEDB`, through which each
test creates and drops a database of its own:

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres cargo test --workspace -- --include-ignored
```

The end-to-end tests run three `testing_cordd` servers, each over a
`pglet_server` of its own, or, with `FUZ_TEST_POSTGRES_URL` set, a
PostgreSQL database created and dropped for the run:

```bash
# end-to-end tests of auth, cords, members, invites, newcomer links,
# spaces, lines, chat and its files, forums, approval, and the online roster,
# plus fuz_app's shared spine suites: build testing_cordd and pglet_server, and
# drive three testing_cordd servers over HTTP and WebSocket, one with every
# space kind, one with none, and one with forums alone
npm run test:cross
```

## Deploying

[`zap.ts`](zap.ts) describes a whole instance on one dedicated Debian
host: nginx serving the frontend, PostgreSQL, and `cordd` as a hardened
systemd service, provisioned and deployed with
[zap](https://zap.fuz.dev/). [DEPLOY.md](DEPLOY.md) is the runbook.
Deploying needs the `zap` binary and the `gro` binary it evaluates `zap.ts`
with, both built from source ([install](https://zap.fuz.dev/docs/install)).
The Node gro, from npm ([Developing](#developing)), builds the frontend, and
`package.json` installs zap's recipes from npm. The `cordd` build also needs
fuz's server crates and pglet beside this repo.

[cord.fuz.dev](https://cord.fuz.dev/) is a static site built from the same
frontend (`npm run build:site`): the intro, about, and the a/v check, with
no server behind it.

## Built with

The fuz stack: TypeScript,
[Svelte](https://github.com/sveltejs/svelte),
[SvelteKit](https://github.com/sveltejs/kit),
[fuz_css](https://github.com/fuzdev/fuz_css),
[fuz_ui](https://github.com/fuzdev/fuz_ui),
[fuz_app](https://github.com/fuzdev/fuz_app),
[Gro](https://github.com/fuzdev/gro), and Rust.

## License

[0BSD](LICENSE)
