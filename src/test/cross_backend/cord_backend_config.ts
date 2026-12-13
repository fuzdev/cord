/**
 * The cross-backend `BackendConfig` for cord's one backend, the Rust `cordd`,
 * spawned as its test sibling `testing_cordd` (the fast argon2 hasher, the
 * `_testing_reset` action, the daemon-token credential, and disabled rate
 * limiters over the same `run_app`).
 *
 * The shared shape (the `/api/*` paths, `HOST`, the bootstrap block, cookie
 * keys, and the daemon-token dir) comes from fuz_app's
 * `make_default_rust_backend_config`; this declares only what differs.
 * Origins come from it too: the `http://localhost:*` allowlist with the
 * `FUZ_ALLOW_ORIGIN_WILDCARDS` opt-in its wildcard needs, so cord sets
 * neither.
 *
 * The database is the global setup's: a `pglet_server` of its own, or a fresh
 * PostgreSQL database under `FUZ_TEST_POSTGRES_URL`.
 *
 * A second backend, `rust_no_kinds`, is the same binary with no space kinds
 * mounted (`CORD_TESTING_KINDS`), over a database of its own, for the
 * `cross_backend_rust_no_kinds` project: a build that leaves the kinds out.
 * A third, `rust_forum`, mounts the forum alone, for the
 * `cross_backend_rust_forum` project: a forum-only build.
 *
 * @module
 */

import { fileURLToPath } from 'node:url';
import type { BackendConfig } from '@fuzdev/fuz_app/testing/cross_backend/backend_config.ts';
import {
	resolve_cargo_binary_path,
	type CargoBinaryOptions
} from '@fuzdev/fuz_app/testing/cross_backend/cargo_binary.ts';
import {
	make_default_rust_backend_config,
	rust_default_capabilities
} from '@fuzdev/fuz_app/testing/cross_backend/default_backend_configs.ts';
import { RUST_STANDARD_TESTING_BACKDOOR_METHODS } from '@fuzdev/fuz_app/testing/cross_backend/spine_surface_constants.ts';

/** Must match `CORD_SESSION_COOKIE_NAME` in `crates/cord_server/src/router.rs`. */
export const CORD_SESSION_COOKIE_NAME = '__Host-cord_session';

/**
 * The `testing_cordd` binary, the global setup's `cargo_binaries` entry,
 * built ahead of the spawn with its `pglet_server`. `-p` is needed: the
 * workspace's `default-members` is `cord_server` alone.
 */
export const CORD_CARGO_BINARY: CargoBinaryOptions = {
	workspace_dir: fileURLToPath(new URL('../../..', import.meta.url)),
	package: 'testing_cord_server',
	bin: 'testing_cordd'
};

/**
 * The ICE servers `testing_cordd` lists (`FUZ_ICE_URLS`): one STUN URL, then
 * a relay over two transports. The hosts are `.invalid`, so nothing ever
 * connects; the lines suite checks the join's answer against them.
 */
export const CORD_TEST_ICE_URLS = [
	'stun:stun.cord.test.invalid:3478',
	'turn:turn.cord.test.invalid:3478?transport=udp',
	'turns:turn.cord.test.invalid:5349?transport=tcp'
] as const;

/** The test relay's shared secret (`SECRET_FUZ_TURN_SECRET`), at least the spine's 32 bytes. */
export const CORD_TEST_TURN_SECRET = 'cord-testing-turn-secret-0123456789';

/** The test relay's credential life in seconds (`FUZ_TURN_TTL_SECONDS`). */
export const CORD_TEST_TURN_TTL_SECONDS = 3600;

/**
 * What `testing_cordd` mounts of the space kinds (`CORD_TESTING_KINDS`) on
 * the `rust_no_kinds` backend: none, so every kind's verbs are left out.
 */
export const CORD_NO_KINDS_TESTING_KINDS = 'none';

/**
 * What `testing_cordd` mounts of the space kinds (`CORD_TESTING_KINDS`) on
 * the `rust_forum` backend: the forum alone.
 */
export const CORD_FORUM_ONLY_TESTING_KINDS = 'forum';

/** What a backend differs in: its name, its port, and its extra env. */
interface CordBackendOptions {
	name: string;
	port: number;
	extra_env?: Record<string, string>;
}

/**
 * `testing_cordd` over real HTTP.
 *
 * Every mount flag is stated against `crates/cord_server/src/router.rs`: one
 * action registry (protocol + `build_auth_spec_set` + cord's verbs) on both
 * `/api/rpc` and `/api/ws`, the room verbs on `/api/ws` alone (over cord's
 * line authorizer), the presence verbs on `/api/ws` alone (over cord's
 * cords' authorizer), the admin audit SSE stream, and `/ready`. Cords
 * are cells, but cord mounts its own verbs over them, not the cell verbs; and
 * a chat message's files sit in the spine's fact store, served by cord's own
 * `/api/attachments` routes, never the spine's fact routes.
 *
 * @param database_url - the database the global setup provisioned
 * @param options - the backend's name, port, and extra env
 */
const cord_backend_config = (database_url: string, options: CordBackendOptions): BackendConfig =>
	make_default_rust_backend_config({
		name: options.name,
		port: options.port,
		cookie_name: CORD_SESSION_COOKIE_NAME,
		capabilities: {
			...rust_default_capabilities,
			ws: true,
			sse: true,
			cell_crud: false,
			cell_relations: false,
			fact_serving: false,
			fact_serving_admin_hash: false,
			ready: true,
			// `PROTOCOL_ACTION_SPECS` (`peer/ping`) sit in the one registry both
			// `/api/rpc` and `/api/ws` serve
			peer_request: true,
			// `build_auth_spec_set` is in that registry, so the WS endpoint mounts
			// the account actions
			ws_account_actions: true,
			// no role-gated WS endpoint beside `/api/ws`
			ws_role_gated: false,
			// the spine kit's backdoors, which `testing_cordd` mounts; cord's own
			// `_testing_cord_invite_expire` is the spine suites' `extra_methods`
			testing_backdoors: RUST_STANDARD_TESTING_BACKDOOR_METHODS
		},
		start_command: [resolve_cargo_binary_path(CORD_CARGO_BINARY)],
		database_url,
		// `RUST_LOG` targets are crate names
		rust_log: 'info,cord_server=info,testing_cord_server=info',
		// the keeper credential `_testing_reset` authenticates with
		daemon_token_dir_env: 'CORD_DAEMON_TOKEN_DIR',
		extra_env: {
			// required; the loopback hop, as production names it
			FUZ_TRUSTED_PROXIES: '127.0.0.1,::1',
			// read through `run_app`'s own env read, so the lines suite pins
			// what a configured instance's joins answer
			FUZ_ICE_URLS: CORD_TEST_ICE_URLS.join(','),
			SECRET_FUZ_TURN_SECRET: CORD_TEST_TURN_SECRET,
			FUZ_TURN_TTL_SECONDS: String(CORD_TEST_TURN_TTL_SECONDS),
			...options.extra_env
		}
	});

/**
 * `testing_cordd` with every space kind mounted, as `cordd` mounts them: the
 * backend the `cross_backend_rust` project runs every suite against.
 *
 * @param database_url - the database the global setup provisioned
 */
export const rust_backend_config = (database_url: string): BackendConfig =>
	cord_backend_config(database_url, { name: 'rust', port: 14261 });

/**
 * `testing_cordd` with no space kind mounted: the backend the
 * `cross_backend_rust_no_kinds` project runs against, on a port of its own so
 * it runs beside `rust`. Its mount flags are `rust`'s, the kinds being cord's
 * own surface, not the spine's.
 *
 * @param database_url - the database the global setup provisioned
 */
export const rust_no_kinds_backend_config = (database_url: string): BackendConfig =>
	cord_backend_config(database_url, {
		name: 'rust_no_kinds',
		port: 14262,
		extra_env: { CORD_TESTING_KINDS: CORD_NO_KINDS_TESTING_KINDS }
	});

/**
 * `testing_cordd` with the forum alone mounted: the backend the
 * `cross_backend_rust_forum` project runs against, on a port of its own so it
 * runs beside the others.
 *
 * @param database_url - the database the global setup provisioned
 */
export const rust_forum_backend_config = (database_url: string): BackendConfig =>
	cord_backend_config(database_url, {
		name: 'rust_forum',
		port: 14263,
		extra_env: { CORD_TESTING_KINDS: CORD_FORUM_ONLY_TESTING_KINDS }
	});
