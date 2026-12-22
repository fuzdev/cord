/**
 * zap configuration for a Cord instance on a dedicated Debian 13 host.
 *
 * One host runs nginx, PostgreSQL, the `cordd` systemd service, and coturn as
 * a STUN-only server for calls. nginx terminates TLS, serves the prerendered
 * frontend from `build/`, and proxies `/api`, `/health`, and `/ready` to
 * `cordd` on loopback. The domain and the
 * rest of the operator-side values are `zap.env('VAR')` references resolved from the
 * operator's env file at apply time; see `.env.production.example` and
 * `DEPLOY.md`.
 *
 * The host is dedicated: the nginx recipe's rate-limit zone name is fixed, so
 * two zap-managed sites can't share one nginx.
 *
 * Hardening:
 * - a dedicated `cord` user (not root), with root's SSH keys copied over
 * - SSH hardening (root login disabled, key-only auth), applied last
 * - a hardened systemd unit (`ProtectSystem=strict`, `ProtectHome=read-only`,
 *   the kernel and namespace restrictions; the one writable path is the
 *   config dir, where `cordd` deletes the bootstrap token once it's claimed
 *   and keeps chat's files (`facts/`))
 * - fail2ban and ufw (SSH, HTTP, HTTPS, and STUN's 3478/udp in)
 * - coturn as STUN only: it relays nothing, so it holds no secret
 * - PostgreSQL over the Unix socket as the service account (peer auth)
 *
 * Backups of the database and chat's files stay on the host, nightly and
 * before each deploy (`DEPLOY.md` § Backups).
 *
 * ## SSH lockout prevention
 *
 * The order of operations is designed for recovery:
 * 1. the `cord` user is created early, with root's keys (alternate access)
 * 2. `verify-post-firewall` aborts if SSH stops working after the firewall
 * 3. `verify-pre-hardening` re-checks the keys and sudo before root login is
 *    disabled, the very last step
 *
 * The first apply on a fresh host connects as `bootstrap_user` (`zap apply
 * --bootstrap`); every later run connects as `cord`.
 *
 * @module
 */

import type { ZapBuilder } from '@fuzdev/zap/zap.ts';
import { fail2ban_jail } from '@fuzdev/zap/recipe_fail2ban.ts';
import { SSHD_VALIDATE, ssh_hardening, ssh_hardening_verify } from '@fuzdev/zap/recipe_ssh.ts';
import { debian_ssh_service } from '@fuzdev/zap/recipe_debian_ssh.ts';
import {
	ssl_params,
	SSL_PARAMS_PATH,
	limit_conn_directives,
	limit_zones,
	NGINX_CONF_PATH,
	RATE_LIMIT_ZONE,
	NGINX_VALIDATE,
	nginx_config_verify
} from '@fuzdev/zap/recipe_nginx.ts';
import {
	debian_nginx_spa_site,
	debian_nginx_catch_all,
	debian_nginx_conf
} from '@fuzdev/zap/recipe_debian_nginx.ts';
import { debian_web_firewall } from '@fuzdev/zap/recipe_debian_firewall.ts';
import {
	hardened_systemd_timer,
	hardened_systemd_unit
} from '@fuzdev/zap/recipe_debian_systemd.ts';
import { postgres_backup_script } from '@fuzdev/zap/recipe_backup.ts';
import { postgres_apt_repo } from '@fuzdev/zap/recipe_debian_postgres.ts';
import {
	debian_certbot_reload_nginx_hook,
	debian_certbot_standalone_issue
} from '@fuzdev/zap/recipe_debian_certbot.ts';
import { certbot_webroot_switch } from '@fuzdev/zap/recipe_certbot.ts';
import { spa_csp } from '@fuzdev/zap/recipe_csp.ts';
import { fuz_app_bootstrap_token } from '@fuzdev/zap/recipe_fuz_app_bootstrap.ts';
import { fuz_app_env_base, fuz_app_trusted_proxies } from '@fuzdev/zap/recipe_fuz_app_env.ts';

//
// Constants
//

/** The service account, its database role, and the SSH login after bootstrap. */
const DEPLOY_USER = 'cord';
/** The PostgreSQL database. */
const DATABASE_NAME = 'cord';
/** The systemd unit, named for the binary it runs. */
const SERVICE_NAME = 'cordd';
/** `cordd`'s loopback port, where nginx proxies. */
const PORT = '4061';
/** coturn's STUN port, UDP only; `FUZ_ICE_URLS` names it. */
const STUN_PORT = 3478;

const HOME_DIR = `/home/${DEPLOY_USER}`;
/** Holds the one-shot bootstrap token and chat's files (`facts/`); mode 700. */
const CONFIG_DIR = `${HOME_DIR}/.cord`;
/** Chat's files too large for a database row, where `cordd` always keeps them. */
const FACTS_DIR = `${CONFIG_DIR}/facts`;
const APP_DIR = `${HOME_DIR}/app`;
const RELEASES_DIR = `${APP_DIR}/releases`;
const SHARED_DIR = `${APP_DIR}/shared`;
const CURRENT_LINK = `${APP_DIR}/current`;
/** The host's backups, one directory each, named `<kind>-<UTC stamp>`; mode 700. */
const BACKUP_DIR = `${SHARED_DIR}/backups`;
/** The backup units' name, and the script's: `cord-backup <kind>`. */
const BACKUP_NAME = 'cord-backup';
const BACKUP_SCRIPT = `/usr/local/bin/${BACKUP_NAME}`;

//
// Templates
//

// The host's env file: the shared fuz_app base, then cord's own lines.
const ENV_BASE = {
	user: DEPLOY_USER,
	service: DATABASE_NAME,
	config_dir: CONFIG_DIR
};
const ENV_EXTRA = `
# Security - allowed origins for API requests
FUZ_ALLOWED_ORIGINS=https://{{domain}}

${fuz_app_trusted_proxies()}
# Plain-text logs for journald (cordd colors its logs unless NO_COLOR is set)
NO_COLOR=1

# The ICE servers each line join answers: the host's STUN-only coturn, so a
# call's browsers learn their public addresses and connect across networks.
# No TURN URL, so no SECRET_FUZ_TURN_SECRET; see DEPLOY.md for a relay.
FUZ_ICE_URLS=stun:{{domain}}:${STUN_PORT}
`;

// coturn as a STUN server only: it answers binding requests (a browser's
// public address) and ignores every TURN request, so it relays nothing and
// needs no secret. UDP only (browsers send STUN over UDP), and no TLS, DTLS,
// or admin CLI. RFC 5780's NAT discovery stays off with the old STUN forms and
// the software attribute, which keeps each answer small (a smaller
// amplification gain for a spoofed request). The realm matters only with
// credentials, so it's a placeholder for a relay. Logs go to syslog, so
// `journalctl -u coturn` reads them. It listens on every IPv4 and IPv6
// address, named so coturn doesn't enumerate the interfaces. A relay instance
// needs more than this file; DEPLOY.md lists it.
const TURNSERVER_CONF_PATH = '/etc/turnserver.cord.conf';
const TURNSERVER_CONF = `# Written by zap from cord's zap.ts; edits here are overwritten.
stun-only
listening-ip=0.0.0.0
listening-ip=::
listening-port=${STUN_PORT}
no-tcp
no-tls
no-dtls
no-cli
no-rfc5780
no-stun-backward-compatibility
response-origin-only-with-rfc5780
no-software-attribute
no-multicast-peers
fingerprint
realm={{domain}}
syslog
`;

// A drop-in on the package's unit pointing coturn at cord's config in place of
// the stock `/etc/turnserver.conf`, which stays untouched (so no conffile
// prompt or held upgrade). The stock unit's `ExecStart` has its `-c` swapped
// and keeps `--pidfile=` (no pidfile; the unit runs as `turnserver`, which
// can't write the default one). The network-online ordering lets the
// `listening-ip` binds find their addresses at boot.
const COTURN_DROP_IN = `# Written by zap from cord's zap.ts; edits here are overwritten.
[Unit]
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=
ExecStart=/usr/bin/turnserver -c ${TURNSERVER_CONF_PATH} --pidfile=
`;

// Content-Security-Policy for the prerendered SPA: the recipe's baseline, with
// 'wasm-unsafe-eval' for the blake3 WASM and `blob:` images for a chat form's
// previews of the files about to be sent (object URLs of the picked files). The
// frontend loads nothing from other origins. `connect-src` carries
// `wss://{{domain}}` for the WebSocket.
const CSP = spa_csp({ wasm_unsafe_eval: true, img_src_extra: ['blob:'] });

// The admin audit log stream (`/api/admin/audit/stream`) rides the recipe's
// `location /api`: the spine answers it `X-Accel-Buffering: no`, so nginx
// passes each event on as it is written, and its keep-alive comment every 15s
// keeps an idle stream inside the block's 60s read timeout.
//
// `/api/ws` stays on the recipe's `/api` block, which carries the upgrade
// headers. Its 60s read and send timeouts hold an idle socket open: the
// frontend's client sends a heartbeat once either direction has been idle for
// fuz_app's `DEFAULT_HEARTBEAT_INTERVAL`, and `cordd` answers it, so a frame
// passes each way well inside them (`src/test/ui/cord_socket.svelte.test.ts` pins
// the relation). A signed-in frontend sends its RPC over the socket,
// so the block's rate limit counts its upgrade, not those requests; the
// server's own per-action limits count them.

// The SPA fallback. The static build prerenders `/admin` as `admin.html` beside
// an `admin/` directory with no `index.html`, so `$uri.html` must come before
// any directory match (a `$uri/` entry would 403 on `/admin/`), and the
// fallback is the build's `spa.html`, which serves `/c/<cord_id>` and its tabs
// and renders the SPA's 404 for unknown paths.
const SPA_TRY_FILES = '$uri $uri.html $uri/index.html /spa.html';

// A chat message's files: the upload (`POST /api/attachments`) and the reads
// (`GET /api/attachments/<cord>/<space>/<message>/<ordinal>`, and a post
// waiting for approval's at `.../<space>/holds/<hold>/<ordinal>`) ride a block of
// their own, the one place nginx takes a body past the site's small cap.
// `client_max_body_size` matches `cordd`'s per-file cap
// (`CORD_ATTACHMENT_SIZE_MAX`), and `proxy_request_buffering off` streams
// the body to `cordd` as it arrives, so the server's gate (who may upload to
// that space) refuses before nginx has spooled a byte to disk, and `cordd`
// counts the bytes itself. The block sets no `add_header`, so it keeps the
// server's security headers; `cordd` adds the sandboxing ones a file is read
// with. The `/api` block's rate limit, connection caps, and `Authorization`
// forwarding are repeated here, since a block's own directives replace them.
const ATTACHMENT_LOCATIONS = `    location /api/attachments {
        limit_req zone=${RATE_LIMIT_ZONE} burst=50 nodelay;
${limit_conn_directives()
	.map((line) => `        ${line}`)
	.join('\n')}
        client_max_body_size 25m;
        proxy_request_buffering off;

        proxy_pass http://127.0.0.1:{{port}};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Authorization $http_authorization;

        proxy_connect_timeout 60s;
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }`;

//
// zap configuration
//

export default (zap: ZapBuilder): void => {
	//
	// Target: the host over SSH, as `cord` once provisioned. A fresh host has no
	// `cord` user yet, so the first apply runs with `--bootstrap` and connects as
	// `bootstrap_user` (root on a stock Debian image) instead.
	//

	zap.target({
		host: zap.env('DEPLOY_HOST'),
		user: DEPLOY_USER,
		bootstrap_user: zap.env('BOOTSTRAP_USER'),
		package_manager: 'apt',
		service_manager: 'systemd'
	});

	//
	// Phase 1: Foundation
	//

	// Set a root password for console recovery out of band (`sudo passwd root`
	// on first console access); it's a one-time step, not convergence state.

	// Swap file, so a small host doesn't OOM during apt or a burst
	zap.swap({
		id: 'swap-file',
		name: '2GB swap file',
		size: '2G'
	});

	//
	// Phase 2: User
	//

	zap.user({
		id: 'create-user',
		name: 'Create cord user with SSH keys and sudo',
		username: DEPLOY_USER,
		shell: '/bin/bash',
		home_mode: '711', // lets nginx traverse the home directory to build/
		ssh_keys: { copy_from: 'root' },
		sudo: 'nopasswd',
		depends_on: ['swap-file']
	});

	//
	// Phase 3: Packages (the planner batches them and updates the cache)
	//

	zap.pkg({ id: 'curl', name: 'curl', from: { apt: 'curl' } });
	zap.pkg({ id: 'fail2ban', name: 'fail2ban intrusion prevention', from: { apt: 'fail2ban' } });
	zap.pkg({ id: 'nginx', name: 'nginx web server', from: { apt: 'nginx' } });
	zap.pkg({ id: 'certbot', name: 'certbot SSL tool', from: { apt: 'certbot' } });
	zap.pkg({ id: 'jq', name: 'jq JSON processor', from: { apt: 'jq' } });
	zap.pkg({ id: 'ufw', name: 'ufw firewall', from: { apt: 'ufw' } });
	zap.pkg({
		id: 'needrestart',
		name: 'needrestart auto-restart helper',
		from: { apt: 'needrestart' }
	});

	// PostgreSQL 18 from the PGDG apt repository
	zap.apt_repo({
		id: 'postgresql-repo',
		name: 'PostgreSQL apt repository',
		...postgres_apt_repo(),
		depends_on: ['curl']
	});

	zap.pkg({
		id: 'postgresql',
		name: 'PostgreSQL 18 database',
		from: { apt: 'postgresql-18' },
		depends_on: ['postgresql-repo']
	});

	//
	// Phase 4: Security
	//

	zap.file({
		id: 'fail2ban-config',
		name: 'fail2ban jail.local',
		path: '/etc/fail2ban/jail.local',
		content: { type: 'inline', content: fail2ban_jail() },
		depends_on: ['fail2ban']
	});

	zap.service({
		id: 'fail2ban-service',
		name: 'fail2ban service',
		service: 'fail2ban',
		enabled: true,
		running: true,
		restart_on: ['fail2ban-config'],
		depends_on: ['fail2ban-config']
	});

	// coturn's config and the unit drop-in land before the package: its postinst
	// reloads systemd and starts the unit, so the first start already runs the
	// STUN-only config, never the stock one (an anonymous TURN relay). The
	// config holds no secret and is root's, 644, since the `turnserver` user it
	// must be readable by doesn't exist before the install. zap makes the
	// drop-in's directory. Debian 13's native unit ignores
	// `/etc/default/coturn`'s `TURNSERVER_ENABLED`, which only the sysvinit
	// script reads; postinst enables the unit.
	zap.file({
		id: 'coturn-config',
		name: 'coturn STUN-only config',
		path: TURNSERVER_CONF_PATH,
		content: {
			type: 'template',
			template: TURNSERVER_CONF,
			vars: { domain: zap.env('DEPLOY_DOMAIN') },
			kinds: { domain: 'hostname' }
		},
		mode: '644',
		owner: 'root',
		group: 'root'
	});

	zap.file({
		id: 'coturn-drop-in',
		name: 'coturn unit drop-in for the cord config',
		path: '/etc/systemd/system/coturn.service.d/cord.conf',
		content: { type: 'inline', content: COTURN_DROP_IN },
		mode: '644',
		owner: 'root',
		group: 'root'
	});

	zap.pkg({
		id: 'coturn',
		name: 'coturn STUN server',
		from: { apt: 'coturn' },
		depends_on: ['coturn-config', 'coturn-drop-in']
	});

	zap.service({
		id: 'coturn-service',
		name: 'coturn service',
		service: 'coturn',
		enabled: true,
		running: true,
		restart_on: ['coturn-config', 'coturn-drop-in'],
		depends_on: ['coturn']
	});

	// SSH, HTTP, HTTPS, and STUN in; everything else denied
	zap.firewall({
		id: 'ufw-firewall',
		name: 'Configure ufw firewall',
		...debian_web_firewall({ allow_extra: [{ port: STUN_PORT, proto: 'udp' }] }),
		depends_on: ['nginx', 'ufw']
	});

	// Checkpoint: SSH still works after the firewall
	zap.verify({
		id: 'verify-post-firewall',
		name: 'Verify SSH after firewall',
		assertions: [{ type: 'command', run: 'true' }],
		depends_on: ['ufw-firewall']
	});

	//
	// Phase 5: PostgreSQL
	//

	// PostgreSQL's stock `default_transaction_isolation` is read committed,
	// which `cordd` requires at boot; nothing here changes it.
	zap.database({
		id: 'postgresql-init',
		name: 'Initialize PostgreSQL database',
		engine: 'postgresql',
		database_name: DATABASE_NAME,
		username: DEPLOY_USER,
		depends_on: ['postgresql', 'verify-post-firewall']
	});

	//
	// Phase 6: Directories
	//

	zap.directory({
		id: 'app-dir',
		name: 'Application directory',
		path: APP_DIR,
		mode: '755',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['verify-post-firewall', 'create-user']
	});

	zap.directory({
		id: 'releases-dir',
		name: 'Releases directory',
		path: RELEASES_DIR,
		mode: '755',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['app-dir']
	});

	zap.directory({
		id: 'shared-dir',
		name: 'Shared directory',
		path: SHARED_DIR,
		mode: '755',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['app-dir']
	});

	// Runtime state: the bootstrap token and chat's files. It must exist before systemd starts
	// the unit, since a missing `ReadWritePaths` entry fails namespace setup
	// (status 226).
	zap.directory({
		id: 'cord-config-dir',
		name: 'cord config directory',
		path: CONFIG_DIR,
		mode: '700',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['create-user']
	});

	// `cordd` makes this when it starts, but the first deploy's backup runs
	// before `cordd` ever has, and the backup fails on a missing directory.
	zap.directory({
		id: 'facts-dir',
		name: 'Chat files directory',
		path: FACTS_DIR,
		mode: '700',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['cord-config-dir']
	});

	// Owner-only: a dump holds everyone's messages and password hashes
	zap.directory({
		id: 'backup-dir',
		name: 'Backup directory',
		path: BACKUP_DIR,
		mode: '700',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['shared-dir']
	});

	//
	// Phase 7: Configuration files
	//

	// The one-shot token for claiming the first account at /admin. Minted once;
	// the check also passes after `cordd` has consumed and deleted it (the
	// `bootstrap_lock` row). See `recipe_fuz_app_bootstrap` for rotating a stuck token.
	zap.script({
		id: 'bootstrap-token',
		name: 'Create bootstrap token',
		...fuz_app_bootstrap_token({
			user: DEPLOY_USER,
			service: DATABASE_NAME,
			config_dir: CONFIG_DIR
		}),
		depends_on: ['cord-config-dir', 'postgresql-init']
	});

	// The env `cordd` runs with, loaded by the unit's `EnvironmentFile`. It
	// names only the token's path, so it doesn't wait on the token.
	zap.file({
		id: 'env-production',
		name: 'Production environment',
		path: `${SHARED_DIR}/.env.production`,
		content: fuz_app_env_base({
			...ENV_BASE,
			port: PORT,
			cookie_keys: zap.env('SECRET_FUZ_COOKIE_KEYS'),
			extra: {
				template: ENV_EXTRA,
				vars: {
					domain: zap.env('DEPLOY_DOMAIN')
				},
				kinds: {
					domain: 'hostname'
				}
			}
		}),
		mode: '600',
		owner: DEPLOY_USER,
		group: DEPLOY_USER,
		depends_on: ['shared-dir', 'postgresql-init']
	});

	zap.file({
		id: 'systemd-service',
		name: 'systemd service unit',
		path: `/etc/systemd/system/${SERVICE_NAME}.service`,
		content: {
			type: 'inline',
			content: hardened_systemd_unit({
				description: 'cordd, the Cord server',
				exec_start: `${CURRENT_LINK}/dist_artifacts/cordd`,
				user: DEPLOY_USER,
				working_directory: CURRENT_LINK,
				read_write_paths: [CONFIG_DIR],
				env_file: `${SHARED_DIR}/.env.production`,
				after: ['network.target', 'postgresql.service'],
				wants: ['postgresql.service'],
				// above what nginx may hold open to the service (the site's 512-connection
				// cap) plus the database pool; systemd's soft default is 1024
				limit_nofile: 8192,
				hardening_comment: `# Additional sandboxing for an Axum/tokio daemon over local PostgreSQL (its Unix
# socket). AF_UNIX+AF_INET[6] cover the TCP listener and the Postgres socket.
# The writes are the config dir's: deleting the claimed bootstrap token, and chat's files under facts/.
# MemoryDenyWriteExecute stays off, as on the other fuz_app hosts, for the
# argon2/tokio runtime.`
			})
		},
		depends_on: ['env-production']
	});

	zap.service({
		id: 'cordd-service',
		name: `${SERVICE_NAME} service`,
		service: SERVICE_NAME,
		enabled: true,
		// no `running: true`; the first apply's restart trigger does start it, and
		// it retries every 5s until the first deploy lands a binary
		// an env change (e.g. a cookie-key rotation) must reach the process too
		restart_on: ['systemd-service', 'env-production'],
		depends_on: ['systemd-service', 'cord-config-dir']
	});

	// Backups: the database and chat's files, nightly by the timer below and
	// before each deploy's swap (the deploy's `prepare`). Root-owned, so the
	// service account runs the script but can't change what the timer runs.
	zap.file({
		id: 'backup-script',
		name: 'backup script',
		path: BACKUP_SCRIPT,
		content: {
			type: 'inline',
			content: postgres_backup_script({
				database: DATABASE_NAME,
				dir: BACKUP_DIR,
				paths: [FACTS_DIR],
				// uploads still arriving; a finished one is renamed out of here
				exclude: [`${FACTS_DIR}/.tmp`],
				// Per kind, fewer than the recipe's 14: every backup archives all of
				// chat's files again, on the disk PostgreSQL shares, and a deleted
				// message lives on in each one until it's pruned.
				keep: 3,
				// Above the recipe's 256, since PostgreSQL stops when its disk fills.
				// Checked once, before the backup starts, and it doesn't count the
				// backup's own size: chat's files can still fill the disk PostgreSQL
				// shares.
				min_free_mib: 1024
			})
		},
		mode: '755',
		owner: 'root',
		group: 'root',
		depends_on: ['backup-dir', 'facts-dir', 'postgresql-init']
	});

	const backup_units = hardened_systemd_timer({
		description: 'Cord nightly backup',
		exec_start: `${BACKUP_SCRIPT} nightly`,
		user: DEPLOY_USER,
		read_write_paths: [BACKUP_DIR],
		// the small hours across the Americas
		on_calendar: '*-*-* 08:17:00 UTC',
		after: ['postgresql.service']
	});
	zap.file({
		id: 'backup-service-unit',
		name: 'backup service unit',
		path: `/etc/systemd/system/${BACKUP_NAME}.service`,
		content: { type: 'inline', content: backup_units.service },
		depends_on: ['backup-script']
	});
	zap.file({
		id: 'backup-timer-unit',
		name: 'backup timer unit',
		path: `/etc/systemd/system/${BACKUP_NAME}.timer`,
		content: { type: 'inline', content: backup_units.timer },
		depends_on: ['backup-service-unit']
	});
	zap.service({
		id: 'backup-timer',
		name: 'nightly backup timer',
		service: `${BACKUP_NAME}.timer`,
		enabled: true,
		running: true,
		// both, since zap reloads systemd only when this service acts
		restart_on: ['backup-service-unit', 'backup-timer-unit'],
		depends_on: ['backup-timer-unit']
	});

	//
	// Phase 8: TLS certificate
	//
	// The first issuance uses `certbot certonly --standalone` (never `--nginx`,
	// so certbot never edits the nginx config): it stops nginx briefly to free
	// port 80, then the nginx config below brings it back with the SSL block.
	// Renewal runs unattended from certbot.timer and can't stop nginx, so
	// `certbot-renewal-webroot` re-issues once over `--webroot` to switch the
	// renewal authenticator.
	//

	zap.directory({
		id: 'certbot-webroot-dir',
		name: 'ACME challenge webroot',
		path: '/var/www/certbot',
		mode: '755',
		owner: 'root',
		group: 'root',
		depends_on: ['create-user']
	});

	// the certificate's name, its registration email, and the addresses its names
	// must resolve to, for both certbot scripts
	const certificate = {
		domain: zap.env('DEPLOY_DOMAIN'),
		email: zap.env('DEPLOY_CERTBOT_EMAIL'),
		expected_addresses: [zap.env('DEPLOY_HOST')]
	};

	zap.script({
		id: 'ssl-certificate',
		name: 'SSL certificate via certbot (bootstrap)',
		...debian_certbot_standalone_issue(certificate),
		depends_on: ['nginx', 'certbot']
	});

	// Idempotent: once the renewal config records webroot, the check passes.
	// The switch re-issues the certificate, and certbot runs deploy hooks only for
	// `renew` before 5.3, so it runs the reload hook itself.
	const certbot_reload_hook = debian_certbot_reload_nginx_hook();
	zap.script({
		id: 'certbot-renewal-webroot',
		name: 'Switch cert renewal to webroot',
		...certbot_webroot_switch({ ...certificate, deploy_hook: certbot_reload_hook }),
		depends_on: ['certbot-webroot-dir', 'nginx-service', 'certbot-deploy-hook']
	});

	// certbot.timer renews but reloads nothing, so nginx would keep serving the old
	// certificate: certbot runs this hook after each renewal to reload it.
	zap.file({
		id: 'certbot-deploy-hook',
		name: 'Reload nginx after certbot renews',
		...certbot_reload_hook,
		depends_on: ['certbot']
	});

	//
	// Phase 9: nginx
	// zap owns the whole config, SSL directives included; certbot only manages
	// the cert files. The site waits on the certificate so its files exist when
	// nginx starts.
	//

	zap.file({
		id: 'nginx-ssl-params',
		name: 'nginx shared SSL parameters',
		path: SSL_PARAMS_PATH,
		content: { type: 'inline', content: ssl_params({ session_cache_zone: 'fuz_app_SSL' }) },
		validate: NGINX_VALIDATE,
		depends_on: ['nginx']
	});

	zap.file({
		id: 'nginx-rate-limit',
		name: 'nginx limit zones',
		path: '/etc/nginx/conf.d/limits.conf',
		content: { type: 'inline', content: limit_zones() },
		validate: NGINX_VALIDATE,
		depends_on: ['nginx']
	});

	// nginx.conf over the package's: the worker limits the site's connection caps
	// need (the stock 768 worker connections is below what 512 proxied
	// connections hold, two each) and the client timeouts, which bound the header
	// phase the caps don't count.
	zap.file({
		id: 'nginx-main-conf',
		name: 'nginx main config',
		path: NGINX_CONF_PATH,
		content: { type: 'inline', content: debian_nginx_conf() },
		validate: NGINX_VALIDATE,
		depends_on: ['nginx']
	});

	zap.file({
		id: 'nginx-config',
		name: 'nginx site config',
		path: `/etc/nginx/sites-available/${zap.env('DEPLOY_DOMAIN')}`,
		content: debian_nginx_spa_site({
			domain: zap.env('DEPLOY_DOMAIN'),
			port: PORT,
			root: `${CURRENT_LINK}/build`,
			csp: CSP,
			// includeSubDomains on, which the recipe leaves off by default
			hsts: { include_subdomains: true },
			client_max_body_size: '1m',
			client_max_body_size_comment:
				"cordd's JSON bodies stay small; a chat message's files ride their own location.",
			spa_try_files: SPA_TRY_FILES,
			extra_locations: ATTACHMENT_LOCATIONS
		}),
		validate: NGINX_VALIDATE,
		depends_on: [
			'nginx',
			'ssl-certificate',
			'nginx-main-conf',
			'nginx-ssl-params',
			'nginx-rate-limit'
		]
	});

	// The limits file's earlier name, whose `global` zone the new file's zones
	// replace (nginx refuses a reload that re-keys a zone under its name), so the
	// new file goes beside it and this one goes once the site has moved off it.
	// TODO: drop once every host has converged off it
	zap.script({
		id: 'nginx-old-rate-limit-removed',
		name: 'Remove the old rate_limit.conf',
		check: "sudo test ! -e '/etc/nginx/conf.d/rate_limit.conf'",
		run: `set -e
sudo rm -f -- '/etc/nginx/conf.d/rate_limit.conf'
${NGINX_VALIDATE}`,
		depends_on: ['nginx-config']
	});

	zap.link({
		id: 'nginx-enabled',
		name: 'Enable nginx site',
		path: `/etc/nginx/sites-enabled/${zap.env('DEPLOY_DOMAIN')}`,
		target: `/etc/nginx/sites-available/${zap.env('DEPLOY_DOMAIN')}`,
		depends_on: ['nginx-config']
	});

	// One-time: remove the default site, then validate the config
	const nginx_catch_all = debian_nginx_catch_all();
	zap.script({
		id: 'nginx-remove-default',
		name: 'Remove default nginx site',
		...nginx_catch_all.remove_default,
		depends_on: ['nginx-enabled']
	});
	// A host name no site serves gets no answer (444, and no TLS handshake)
	zap.file({
		id: 'nginx-catch-all',
		name: 'nginx catch-all server',
		...nginx_catch_all.catch_all,
		depends_on: ['nginx-remove-default']
	});

	zap.service({
		id: 'nginx-service',
		name: 'nginx service',
		service: 'nginx',
		enabled: true,
		running: true,
		reload_on: [
			'nginx-main-conf',
			'nginx-config',
			'nginx-ssl-params',
			'nginx-rate-limit',
			'nginx-old-rate-limit-removed',
			'nginx-enabled',
			'nginx-catch-all'
		],
		depends_on: ['nginx-catch-all', 'nginx-old-rate-limit-removed']
	});

	// Re-checks the on-disk config with `nginx -t` on every plan
	zap.verify({
		id: 'nginx-config-valid',
		name: 'nginx config passes nginx -t',
		...nginx_config_verify(),
		depends_on: ['nginx-service']
	});

	//
	// Phase 10: SSH hardening, last
	// Disables root login and password auth; only `cord`, with a key, gets in.
	//

	// The last chance to abort before root login is disabled
	zap.verify({
		id: 'verify-pre-hardening',
		name: 'Final verification before SSH hardening',
		assertions: [
			{
				type: 'path_exists',
				path: `${HOME_DIR}/.ssh/authorized_keys`,
				mode: '600',
				owner: DEPLOY_USER,
				not_empty: true
			},
			{ type: 'command', run: 'sudo whoami', expect: 'root' }
		],
		depends_on: ['nginx-service']
	});

	// One options object for the drop-in and its verify, so the two can't drift
	const hardening = { user: DEPLOY_USER };

	// `00-` so the hardening sorts before any other drop-in: sshd keeps the first
	// value it reads, so a later one (a cloud image's `50-cloud-init.conf`) can't
	// re-enable password auth
	zap.file({
		id: 'ssh-hardened-config',
		name: 'SSH hardening config',
		path: '/etc/ssh/sshd_config.d/00-hardened.conf',
		content: { type: 'inline', content: ssh_hardening(hardening) },
		validate: SSHD_VALIDATE,
		depends_on: ['verify-pre-hardening']
	});

	// The drop-in's earlier name; removed after its replacement is in place.
	// TODO: drop once every host has converged off it
	zap.script({
		id: 'ssh-old-hardened-config-removed',
		name: 'Remove the old 99-hardened.conf SSH drop-in',
		check: "sudo test ! -e '/etc/ssh/sshd_config.d/99-hardened.conf'",
		run: "sudo rm -f -- '/etc/ssh/sshd_config.d/99-hardened.conf'",
		depends_on: ['ssh-hardened-config']
	});

	zap.service({
		id: 'ssh-service',
		name: 'sshd',
		...debian_ssh_service({ reload_on: ['ssh-hardened-config', 'ssh-old-hardened-config-removed'] }),
		depends_on: ['ssh-hardened-config', 'ssh-old-hardened-config-removed']
	});

	// Re-asserts the hardening in sshd's effective config on every plan
	zap.verify({
		id: 'ssh-hardening-valid',
		name: 'Effective sshd config is hardened',
		...ssh_hardening_verify(hardening),
		depends_on: ['ssh-service']
	});

	//
	// Deploy
	//

	// Built locally: the release audit first (no production binary may link
	// test-only code), then `cordd`, then the static frontend. The copy comes
	// after `gro build`, which deletes `dist_*` directories as it starts.
	// `/ready` is the gate: it answers 200 only when the live schema matches
	// the release's `expected_schema.json`, so a release that can't serve its
	// schema, or doesn't come up at all, rolls back. Migrations run at boot and
	// aren't undone by a rollback, so they must stay additive. `prepare` backs
	// up before the swap, and a failed backup stops the deploy there: that copy
	// is the way back from a migration.
	zap.deploy({
		build:
			'cargo xtask check-release && cargo build --release --bin cordd && gro build && mkdir -p dist_artifacts && cp target/release/cordd dist_artifacts/cordd',
		artifacts: ['build/', 'dist_artifacts/'],
		path: APP_DIR,
		releases: 5,
		prepare: [`${BACKUP_SCRIPT} predeploy`],
		service: SERVICE_NAME,
		health: { domain: zap.env('DEPLOY_DOMAIN'), path: '/ready' }
	});
};
