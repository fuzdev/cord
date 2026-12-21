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
- backups, with a copy off the host;
- a chat retention setting the instance runs with;
- schema changes that reach a running instance without wiping it;
- a Docker image and a short walkthrough for running your own.

## Then: feeds

- **Feed spaces**: a cord pins an RSS, Atom, or JSON Feed source so
  everyone reads the same thing, as a list of posts that open in place or
  as a timeline.
- **Bluesky**: shared feed spaces over Bluesky feeds, lists, and accounts,
  and an optional connected account per member for personal feed columns
  and for posting, replying, liking, and reposting from inside Cord.

## The announcement

- Both desktop layouts, a sidebar beside the active space and a dashboard
  of spaces in columns, and a phone layout over the same spaces.
- Connecting directly by agreement: joining a line no longer shows people
  each other's IP addresses. A line's text goes through the instance's
  server, and two people connect directly, for voice, video, and text, once
  both agree to share theirs. A line can also be set to prefer or require
  it, and the app shows how you're connected to each person.
- Self-hosting with docker compose behind your own reverse proxy, beside
  the zap config, and a guide covering both.
- A branding pass.

Cord is announced when these are done, in the first episode of the
[@spiderspace_org](https://www.youtube.com/@spiderspace_org) YouTube
channel, and its public instance opens to people then:
`cord.spiderspace.org`, whose repo is `ryanatkn/cord.spiderspace.org`.

## After the announcement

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
