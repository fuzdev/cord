# Cord roadmap

The order the work goes in, and where it stands. There are no dates: each
step is done when it's done. Order can change, and this file changes with
it. What works today is the README's
[What's here today](./README.md#whats-here-today).

## Done

- **Accounts and cords**: invite-gated signup, claiming a fresh instance,
  cords with owners, stewards, and members, invite links, bans, and the
  online roster with its visibility setting.
- **Lines**: live rooms with voice, camera, and screenshare straight between
  browsers, and text that isn't saved.
- **Chat**: saved messages with unread markers, mentions, editing,
  reactions, and attachments.
- **Approval**: a cord or a space can hold posts and edits until an owner
  or a steward approves them.
- **Spaces open to a chosen few**, beside spaces open to the whole cord.

## Now: the forum

Threads and replies work live, with unread, mentions, editing, deleting,
locking, and pinning. Still ahead: reactions, attachments, and polish.

## Next: opening the door

What an instance needs before strangers can be let in:

- signup open to anyone, with a new account limited to reading until an
  admin grants more;
- links an account can add and verify;
- an automatic copy of the host's backups somewhere else;
- a chat retention setting the instance runs with;
- schema changes that reach a running instance without wiping it;
- a Docker image and a short walkthrough for running your own;
- lines that keep your IP address from the others on them: a call goes through
  the instance's relay, unless an owner of the cord makes the line direct. A
  direct line says so before you join, and who will be able to see your
  address.

## Then: feeds

- **Feed spaces**: a cord pins an RSS, Atom, or JSON Feed source so
  everyone reads the same thing, as a list of posts that open in place or
  as a timeline.
- **Bluesky, to read**: shared feed spaces over Bluesky feeds, lists, and
  accounts. Nobody needs a Bluesky account to read them.

## The announcement

- Both desktop layouts, a sidebar beside the active space and a dashboard
  of spaces in columns, and a phone layout over the same spaces.
- A decision on removals: whether deleted words are held for a while, and who
  could see them.
- Self-hosting with docker compose behind your own reverse proxy, beside
  the zap config, and a guide covering both.
- A branding pass.

Cord is announced when these are done, in the first episode of the
[@spiderspace_org](https://www.youtube.com/@spiderspace_org) YouTube
channel, and its public instance opens to people then:
`cord.spiderspace.org`, whose repo is `ryanatkn/cord.spiderspace.org`.

## After the announcement

- **A connected Bluesky account**, optional for each member, for personal feed
  columns and for posting, replying, liking, and reposting from inside Cord.
- Connecting directly by agreement: on a line that goes through the instance,
  two people can choose to connect their browsers to each other, once both
  agree to share their addresses, for voice, video, and text.
- Feed spaces over several sources, saved items, podcasts with a synced
  position, and OPML import and export.
- Cord as a library, for building your own instance's frontend on it.

## Later, not ordered

- ActivityPub, beside Bluesky in feed spaces and as a connected account.
- One place for what's addressed to you, like mentions and replies.
- Joining a line by a link, as a guest with no account.
- Signing in with Bluesky.
- Larger calls through a server that relays them.
- Opt-in push notifications.
