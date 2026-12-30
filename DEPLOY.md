# Deploying Cord

A Cord instance runs on one dedicated Debian 13 host, provisioned and
deployed by [zap](https://zap.fuz.dev/) from [`zap.ts`](zap.ts): nginx
serves the static frontend and proxies `/api`, `/health`, and `/ready` to
`cordd`, which runs as a hardened systemd service over a local PostgreSQL,
and coturn answers STUN for calls.

zap is dry-run by default: each command below previews its plan, and
`-- --wetrun` carries it out (without the `--`, npm consumes the flag and zap
stays a dry run). The `npm run` names come from the `scripts` in
[`package.json`](package.json) and pass `--env-file .env.production zap.ts`.
The zap recipes resolve through `node_modules/@fuzdev/zap`, which
`npm install` fetches at the exact version `package.json` pins, so `zap` finds
them from any working directory.

## What you need

- `zap` on your `PATH`, and `gro`, which zap evaluates
  `zap.ts` with; both are built from source (see
  [zap's install guide](https://zap.fuz.dev/docs/install)), and the `zap`
  binary must be the same 0.x minor as the `@fuzdev/zap` package. zap takes
  `gro` by absolute path, from `ZAP_GRO` or `--gro`, never from your `PATH`,
  and evaluates `zap.ts` only with the exact build [`zap.lock`](zap.lock)
  pins. A build of `gro` isn't reproducible across machines, so unless you
  have a copy of the pinned one, pin your own in
  [step 2](#2-the-operator-env)
- this repo checked out beside fuz's Rust server crates and pglet (the
  `cordd` build, see the README), with `npm install` run for the `@fuzdev/zap` dev dependency
- the Rust toolchain and `gro`, for the build zap runs locally (`gro build`
  there is the Node gro, which `npm install` brings); `cordd` is
  built on your machine and shipped as-is, so build on Linux x86_64 with a
  glibc no newer than the host's (Debian 13 building for Debian 13 is fine;
  a Mac isn't)
- `sudo` on the host: zap runs every step through it, even as root, and
  some minimal Debian images lack it

## 1. The host and DNS

- A fresh Debian 13 host that serves nothing else: the nginx config zap
  writes assumes it's the only zap-managed site on the host.
- SSH access as root with your key. Provisioning copies root's
  `authorized_keys` to the `cord` user, then turns root login off.
- A DNS `A` record (and `AAAA`, if the host has IPv6) for the domain,
  pointing at the host. It has to resolve before the first apply, since
  certbot proves the domain over HTTP.

## 2. The operator env

```bash
cp .env.production.example .env.production   # gitignored
```

Fill in `DEPLOY_HOST`, `DEPLOY_CERTBOT_EMAIL`, and `SECRET_FUZ_COOKIE_KEYS`
(`openssl rand -hex 32`), and check the rest. This file stays on your
machine; zap generates the host's env file for `cordd` from `zap.ts`.

Unless your `gro` is a copy of the one `zap.lock` pins, pin yours, with
`ZAP_GRO` set to its absolute path:

```bash
zap lock --env-file .env.production zap.ts
git diff zap.lock   # only `gro_blake3` should change
```

`zap lock` pins whatever `gro` it's given, so give it one you built yourself.
Then commit `zap.lock`, since a deploy's wetrun refuses a dirty tree.

`npm run validate` evaluates the config offline, touching no host.

## 3. Provision

```bash
npm run apply:bootstrap            # preview, connecting as BOOTSTRAP_USER
npm run apply:bootstrap -- --wetrun
npm run apply                      # as cord from here on: preview the rest
npm run apply -- --wetrun          # converge it (a wetrun runs only a previewed plan)
```

The bootstrap run installs nginx, PostgreSQL 18, certbot, fail2ban, ufw,
and coturn (STUN only, on 3478/udp), creates the `cord` user and
database, issues the TLS certificate, writes the systemd unit and the env
file, mints the one-time bootstrap token, and last of all hardens SSH.
After it, root can't log in, and every run connects as `cord`. A
bootstrap run that stops partway is safe to rerun with `--bootstrap`,
since only its last step locks root out.

## 4. Deploy

```bash
npm run deploy                     # preview
npm run deploy -- --wetrun
```

zap builds locally (`cargo xtask check-release`, the release `cordd`,
`gro build`), uploads `build/` and `dist_artifacts/`, takes a backup on the
host ([Backups](#backups)), swaps the `current` release, restarts `cordd`,
and polls `https://<domain>/ready`. A failed backup stops the deploy before
the swap, with the old release still running. `/ready`
answers 200 only once `cordd` is up and the database schema matches the
release, so a release that doesn't get there is rolled back. The deploy
refuses when the host has drifted from `zap.ts` (run `npm run apply
-- --wetrun` first). Commit before deploying: a wetrun from a dirty tree is
refused; `--force` ships it as its own release, `<hash>-dirty-<id>`.

## 5. Claim the instance

```bash
ssh cord@<host> 'cat ~/.cord/secret_bootstrap_token'
```

Open `https://<domain>/admin`, paste the token, and choose a username and
password. That first account is the instance admin. `cordd` deletes the
token once it's used, and the claim can't be made again.

Nothing in the app resets that account's password without the current one. If
it's lost or stolen, fuz_app's
[recovery.md](https://github.com/fuzdev/fuz_app/blob/main/docs/recovery.md)
has the steps, by hand on the host with the server stopped. Its `myapp` is the
service `cordd`, and `cord` for the user, the role and the database.

## 6. The first cord

Signed in as the instance admin, the home page offers "create your first cord".
From the cord's invites tab you can make invite links, including ones
that bring someone new onto the instance; `/admin/invites` mints plain
signup invites.

## 7. Smoke test

- `curl -i https://<domain>/health` and `curl -i https://<domain>/ready`
  both answer 200
- log out and back in
- an invite round trip: from the cord's invites tab, make a link for
  someone new, open it in a private window, choose a username, sign up,
  and join; the new account shows in the cord's members
- `/admin/audit`: the new events list your real IP, not `127.0.0.1`; press
  "stream", leave it idle for more than a minute, and it still reads
  "connected"; a login elsewhere then shows up live
- `journalctl -u cordd` on the host reads as plain text
- STUN answers: in a browser's devtools console on any page, run

  ```js
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:<domain>:3478' }] });
  pc.createDataChannel('probe');
  pc.onicecandidate = (e) => e.candidate && console.log(e.candidate.candidate);
  await pc.setLocalDescription(await pc.createOffer());
  ```

  and a candidate with `typ srflx`, naming your public address, means
  coturn answered; with only `typ host` lines, it didn't (a machine with
  a public address and no NAT shows no `srflx` either; try from a home
  network), so check `systemctl status coturn` and `sudo ufw status` on
  the host
- `sudo ss -lun 'sport = 3478'` on the host lists both `0.0.0.0` and `*`
  (or `[::]`): coturn listens on both families, and on a host that can't
  bind IPv6 at all it never finishes starting
- a call on a line between two networks (a phone off Wi-Fi and a laptop)
  connects, unless either side's NAT needs a relay (below)

## Backups

The host backs itself up nightly, some minutes after 08:17 UTC
(`cord-backup.timer`), and at each deploy, before the new release's
migrations run. **Every copy stays on the host**, so a lost host loses them
all with it: nothing copies them off by itself, and [a copy off the
host](#a-copy-off-the-host) is yours to take.

Each backup is a directory in `~/app/shared/backups` on the host, named for
its kind and UTC time (`nightly-20260102T081903Z`, `predeploy-…`,
`manual-…`), holding:

- `db.dump`: the whole `cord` database, in `pg_dump`'s custom format
- `files.tar.gz`: `~/.cord/facts`, chat's larger files (the small ones are in
  the database)

The host's env file and TLS certificate aren't in it: zap makes both again
from `zap.ts` and your `.env.production`, so keep that file somewhere safe
too.

The newest 3 of each kind are kept, so [copy one off the host](#a-copy-off-the-host)
to keep it longer. Each one holds all of chat's files again, so together the
backups take several times the space of `~/.cord/facts`. A backup refuses to
start unless the disk has room for it at its largest, about the size of
`~/.cord/facts` and the database together, plus 1 GiB, since a full disk can
stop PostgreSQL. A refused backup stops deploys too; since old backups are
removed only after a new one succeeds, make room by hand
(`du -sh ~/app/shared/backups/*`).

A deleted message, and its files, stay in the backups that caught them until
those are removed: about three days for a nightly, three deploys for a
`predeploy` one, and until you remove it for a copy you took off the host. A file whose
message was deleted while the backup ran can be missing from it.

A failed nightly shows only on the host, so look now and then:

```bash
ssh cord@<host> 'systemctl --failed; ls ~/app/shared/backups'
ssh cord@<host> 'sudo journalctl -u cord-backup'
```

### By hand

```bash
ssh cord@<host> '/usr/local/bin/cord-backup manual'
```

It prints the new backup's path. To run the nightly one as the timer does,
sandbox included, use `sudo systemctl start cord-backup` on the host; do that
once after the first apply, since the timer doesn't fire until the next
08:17 UTC.

### A copy off the host

On your machine, with the name of the backup to copy. The last two lines read
the copy back (`pg_restore` comes with PostgreSQL's client package, version 18
or newer):

```bash
name=manual-20260102T030405Z
mkdir -p ~/backups/cord && chmod 700 ~/backups/cord
scp -r cord@<host>:app/shared/backups/$name ~/backups/cord/
pg_restore --list ~/backups/cord/$name/db.dump > /dev/null
tar -tzf ~/backups/cord/$name/files.tar.gz > /dev/null
```

A backup holds everyone's messages and files, password and token hashes, and
the audit log's IP addresses, so keep it as private as the host.

### Restore

A restore puts the whole instance back to when the backup was taken: what was
written since is gone, and what was deleted since is back, sign-ins, roles,
and bans included. It goes in beside the live data, then swaps, so it needs
room for a second copy of the database and the files: check `df -h ~`. First
remove anything an earlier one left: the databases `cord_replaced` and
`cord_restored`, `~/.cord/facts_replaced`, and `~/restored`.

On the host, as `cord`, load the backup while `cordd` still runs:

```bash
backup=~/app/shared/backups/nightly-20260102T081903Z
sudo -u postgres createdb -O cord cord_restored
pg_restore --no-owner --no-acl --exit-on-error -d cord_restored "$backup/db.dump"
mkdir ~/restored
tar -xzf "$backup/files.tar.gz" -C ~/restored   # its paths start at home/cord/
```

Go on only if every command above succeeded. `cordd` is down from here until
the last line. Run these one at a time:

```bash
sudo systemctl stop cordd
sudo -u postgres psql -1 -v ON_ERROR_STOP=1 \
  -c 'ALTER DATABASE cord RENAME TO cord_replaced' \
  -c 'ALTER DATABASE cord_restored RENAME TO cord'
mv -T ~/.cord/facts ~/.cord/facts_replaced
mv -T ~/restored/home/cord/.cord/facts ~/.cord/facts
sudo systemctl start cordd
```

If the renames fail, nothing was renamed and no file has moved: close whatever
is connected (a backup may be running) and run that command again, or start
`cordd` to go back. Once they succeed, the files have to follow before `cordd`
starts: if a `mv` is refused, move what's in its way aside and run it again.

Then check that `https://<domain>/ready` answers 200 and that an old message
with a file still opens. When you're sure, remove what was replaced:

```bash
sudo -u postgres dropdb cord_replaced
rm -r ~/.cord/facts_replaced ~/restored
```

`cordd` migrates an older backup forward as it starts, and refuses one from a
newer release.

**To undo a deploy whose migrations ran**, restore the `predeploy` backup taken
before the first attempt that migrated: a retry's own backup already holds
the migrated database, and only the newest 3 are kept, so a third retry removes
the one you need. Before the restore's
last line (`start cordd`), `current` must name the release that was live before
that attempt. A deploy that failed its health check usually has put it back
already; look, and point it there if not:

```bash
readlink ~/app/current; ls -t ~/app/releases
ln -sfn /home/cord/app/releases/<old release> ~/app/current
```

**On a new host**, provision and deploy first (steps 1 to 4), with a release at
least as new as the one the backup came from. Copy the backup up with `scp -r`
into `~/app/shared/backups/` and restore it the same way, instead of claiming
the instance. The accounts come from the backup, so remove the unused token at
the end: `rm -f ~/.cord/secret_bootstrap_token`.

## Operating notes

- **Migrations run when `cordd` starts**, and a rollback swaps the release
  back without undoing them; the way back is the deploy's own backup
  ([Restore](#restore)). A release that declares fewer migrations than
  the database has applied refuses to start (`binary-older-than-db`), so a
  rollback past a migration doesn't boot. Never force one past three of
  them: `cord_steward_role_rename`, whose rows an older release can't
  read; `cord_space_member_schema`, before which a release shows a
  restricted space to everyone in its cord; and `cord_hold_schema`, before
  which a release knows no approval and publishes every post at once.
  Forced past `cord_chat_attachment_schema`, an older release shows a message
  of files alone as an empty one and serves none of its files; nothing it writes
  leaks one, since a newer release serves a file only for a live message.
  Rolled forward again, the attachment sweep's next pass drops what those
  deleted messages left, and erases their files once past its grace.
- **Chat files** live under `~/.cord/facts` (the unit's one writable path
  already covers it): small ones in PostgreSQL, larger ones on disk there,
  each named by its hash; [a backup](#backups) takes the database and that
  directory together. A file is at most 25 MiB, which nginx's
  `/api/attachments` location matches (`client_max_body_size 25m`, the
  body streamed to `cordd` unbuffered); the rest of the site keeps its
  1 MiB cap. **The attachment sweep** runs in `cordd` when it starts and
  then hourly: it erases a file that no message carries, nor any post
  waiting for approval or refused in the last 30 days (a deleted message's,
  or an upload never sent), once a day has passed since anyone last
  uploaded those bytes, its database row and its disk file both, and logs
  what each pass erased, as counts, to `journalctl -u cordd`. A pass also
  erases the words of a post or an edit refused more than 30 days ago, and its
  files once nothing else carries them. A file whose
  bytes another live message also carries stays with that message. A
  crash between a pass's commit and its unlinks leaves those disk files
  behind with no row; nothing serves them, and nothing reclaims them yet.
- **Calls use STUN only.** coturn runs `stun-only` from
  `/etc/turnserver.cord.conf` (root's, 644, with no secret), which a unit
  drop-in, `/etc/systemd/system/coturn.service.d/cord.conf`, points it at
  in place of the package's untouched `/etc/turnserver.conf`; both land
  before the package, so coturn never starts on the stock config, an
  anonymous TURN relay. Logs are `journalctl -u coturn`, and `cordd`
  hands each line join `FUZ_ICE_URLS=stun:<domain>:3478`. It relays
  nothing, so it holds no secret, but a call whose two sides sit behind
  NATs that need a relay (some mobile carriers, strict corporate
  networks) won't connect.
- **A TURN relay isn't configured.** An instance that runs one needs, beyond
  this config:
  - one secret on both sides: coturn's `use-auth-secret` with
    `static-auth-secret=<secret>`, and the same value as `cordd`'s
    `SECRET_FUZ_TURN_SECRET` (32+ bytes), with the `turn:` and `turns:`
    URLs added to `FUZ_ICE_URLS`; `stun-only` comes out, and the config,
    now holding the secret, goes `root:turnserver` 640 (the package
    creates that group)
  - TLS on 5349 for `turns:` (`tls-listening-port`, `cert`, `pkey`, and
    `no-tls` out), with a certificate coturn can read: certbot's
    `privkey.pem` is root-only and coturn runs as `turnserver`, so a certbot
    deploy hook copies the certificate and key somewhere `turnserver` reads
    and restarts coturn
  - 5349/tcp open in ufw, and a relay port range (`min-port`, `max-port`)
    open for UDP (a `port_range` rule in zap's firewall config)
  - `denied-peer-ip` over loopback and the private ranges
    (`0.0.0.0-0.255.255.255`, `10.0.0.0-10.255.255.255`,
    `100.64.0.0-100.127.255.255`, `127.0.0.0-127.255.255.255`,
    `169.254.0.0-169.254.255.255`, `172.16.0.0-172.31.255.255`,
    `192.168.0.0-192.168.255.255`, `::1`,
    `fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff`,
    `fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff`,
    `::ffff:0.0.0.0-::ffff:255.255.255.255`, and the host's own public
    addresses, whose traffic arrives over loopback past ufw) with
    `no-multicast-peers`, so the relay can't reach `cordd`, PostgreSQL, or
    anything else local; coturn already denies loopback peers unless
    `allow-loopback-peers` is set, so listing them is defence in depth
- **PostgreSQL** is reached over its Unix socket as the `cord` account (peer
  auth), so no password is involved.
- **nginx**: zap runs `nginx -t` on every config write and on every plan.
- **Logs**: `journalctl -u cordd`.
