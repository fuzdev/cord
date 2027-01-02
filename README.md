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

Lines came first, since hanging out is the point, then chat and forums.
Feeds are planned; the order the rest comes in is
[ROADMAP.md](./ROADMAP.md).

### Accounts

The frontend is a static SvelteKit app, in `src/routes/`. Its account pages
are for:

- logging in and out
- signing up with an invite
- claiming a fresh instance
- your account, any role offered to it, and its sessions
- the admin area, where admins mint signup invites and manage accounts and
  sessions

### Cords

- The instance's admins create cords, and become the owners of the ones they
  create.
- The home page lists your cords. An instance admin can create one there.
- Each cord has a page with its name, your role, and its members. Its owners
  and stewards can rename it.
- The admin area lists every cord with its member count.

### Invites and members

- Owners and stewards share invite links. The instance admins among them can
  also make links that welcome someone new to the instance.
- Members can be given roles, removed, banned, and unbanned, and they can
  leave. A cord always keeps at least one owner.

### Spaces

- A cord's owners and stewards add lines, chats, and forums to it, and can
  rename and delete them.
- Members see the cord's spaces in the rail, the list at the side, and open
  them as tabs on the cord's page. Opening a space reuses one preview tab.
  Tabs you keep stay until you close them, and the browser remembers them.
- A space is open to everyone in the cord, or only to the members its owners
  and stewards choose. Owners and stewards always see every space.
- They choose who sees a space when they add it, and can change that later in
  the space's settings.
- Each space's page says who sees it. In the rail, a small figure of two
  people marks each space that isn't open to everyone.

### Lines: voice, video, and screenshare

- A line's page shows who's on it, and the rail shows how many are on each
  line of the cord you're on.
- Joining turns nothing on. Your mic, camera, and screen stay off until you
  turn them on.
- Whoever has their camera on shows in a tile above the list of people.
- A shared screen shows large above the tiles, with its sound and a volume
  for it. When several are shared, the large one is the newest, or the one you
  pick.
- A call bar keeps the call going as you move around the app.
- Sound and video go from browser to browser, so everyone on a line can see
  each other's IP address. The server only relays how each browser can reach
  the others.
- A call can cross networks through the STUN and TURN servers the operator
  configures. With none, it connects only where browsers can reach each other
  directly, as on one network.
- At most `CORD_LINE_VIDEO_MAX` cameras and screens are on at once. A camera's
  picture gets smaller as a line fills, and a screen sends a few frames a
  second.
- Sharing needs a browser that can share a screen. Most phone browsers can't.

### Lines: text

- Whoever's on a line can write to the others there, and react to a message
  from a small set of emoji.
- The text passes through the instance's server, which can read it but doesn't
  save it. Each person's copy, reactions included, is gone when they leave, and
  nobody who joins later sees it.
- The call bar counts the messages that came while the line's page wasn't
  open.

### Chat

- A chat's messages are saved on the instance, where its operator can read
  them too. New ones arrive live.
- Members can read the whole history. Earlier messages load as they scroll up.
- Members can edit and delete their own messages. The operator can still see
  what an edited message said before, but deleting a message removes its text.
- Owners and stewards can remove others' messages, by the same rules as
  removing a member. A note takes the message's place.
- The instance saves each member's place in each chat, so a chat opens at
  their first unread message. The rail counts what's unread.
- An `@username` mentions a member. Typing an `@` offers the members who see
  the space. A message that mentions you is marked, and so is the chat's count
  in the rail.
- Members react to messages from a small set of emoji, and each reaction shows
  who it's from.
- A message can carry up to 10 files, 25 MB each. Pictures show in the
  message, and other files download. Only the space's members can open them.

### Forums

- Members start threads, each with a title and an opening post. They can reply
  to any post, and the replies nest under it.
- Posts are saved on the instance, where its operator can read them too.
- The threads list by recent activity or newest first, and each opens on a page
  of its own.
- New replies and threads arrive live without moving what you're reading. Reply
  counts change in place. A button at the bottom says what's new, and pressing
  it puts the new posts where they belong, marked until you've seen them.
- Members can edit and delete their own posts. Editing an opening post can
  change the thread's title too.
- Owners and stewards can remove others' posts, by the same rules as in chat. A
  note takes the post's place. A thread whose opening post is gone lists as a
  deleted thread while it still has replies.
- Owners and stewards can pin a thread to the top of the list by recent
  activity.
- They can also lock a thread, and then only they can reply or edit there.
  Everyone can still delete what they wrote.
- A post is unread until it's been on your screen. The rail counts the threads
    with something unread, and each thread says how many of its posts are unread.
  A button in the thread goes to the next unread one. You can also mark a whole
  thread or forum read.
- An `@username` in a post mentions a member, as in chat, and a post that
  mentions you is marked. While one is unread, the forum's count in the rail
  and the thread's in the list are marked too, and a second button in the
  thread goes to it.

### Approval

Posts and edits in a cord's chats and forums can wait until an owner or a
steward approves them.

- Approval starts on in a new cord. Its owners can turn it off, or have a
  single space always wait.
- Owners' and stewards' own posts never wait.
- The author sees their waiting post, and can edit or withdraw it.
- Owners and stewards decide on a page that shows what each post is about.
- A post they turn down stays readable to its author and the cord's owners and
  stewards for 30 days, unless its author dismisses it.

### Who's online

- Each member chooses whether the members of their cords can see when they have
  Cord open. It's off until they turn it on, and they can choose differently
  for any cord.
- The rail lists who's online in the cord you're on, and the members tab marks
  them.
- The list shows only that someone is here, never which space they're in or
  what they're doing.
- The instance itself knows when you're connected, whatever you choose.

### The a/v check page

Anyone can check their camera, mic, screen share, and sound output, make a
recording, and place a WebRTC call to themselves. It all stays in the browser.

### The `cordd` server

The server is `crates/cord_server`, and `cordd` is its binary. It has:

- accounts and sessions, invite-gated signup, and first-account bootstrap
- the actions for cords, invites, members, spaces, and approval
- the chat actions: writing, paging, editing, deleting, reacting, and read
  state
- the upload and serving of chat messages' files
- the forum actions: starting threads, replying, editing and deleting posts,
  pinning and locking threads, listing threads and their posts, and read state
- the subscriptions that push what changes in a cord's chats and forums to its
  members' open tabs
- the online roster and its setting
- the room actions a line's call runs on
- a JSON-RPC endpoint, a WebSocket endpoint, and health and readiness checks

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
[Vite](https://github.com/vitejs/vite),
[fuz_css](https://github.com/fuzdev/fuz_css),
[fuz_ui](https://github.com/fuzdev/fuz_ui),
[fuz_app](https://github.com/fuzdev/fuz_app),
[Gro](https://github.com/fuzdev/gro), and Rust.

## License

[0BSD](LICENSE)
