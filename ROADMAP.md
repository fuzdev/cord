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
- named groups of members, which a mention can reach;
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
- **Mastodon, to read**: shared feed spaces over a public account or a tag,
  read as the feed its server already serves. Nobody needs a Mastodon
  account to read them.

## The announcement

- Both desktop layouts, a sidebar beside the active space and a dashboard
  of spaces in columns, and a phone layout over the same spaces.
- A decision on removals: whether deleted words are held for a while, and who
  could see them.
- Void: a member stops seeing someone in a cord, privately, and nobody is
  told.
- Self-hosting with docker compose behind your own reverse proxy, beside
  the zap config, and a guide covering both.
- A branding pass.

Cord is announced when these are done, with the intro video of the
[@spiderspace_org](https://www.youtube.com/@spiderspace_org) YouTube
channel. Its public instance, `cord.spiderspace.org`, opens to people then;
the instance's repo will be `ryanatkn/cord.spiderspace.org`.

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

- A connected Mastodon account, as with Bluesky, so that both networks are
  read and written in full, with what Cord adds beside them, like a void that
  neither network is told of.
- One place for what's addressed to you, like mentions and replies.
- Joining a line by a link, with no account of your own.
- Signing in with Bluesky.
- Larger calls through a server that relays them.
- Opt-in push notifications.
