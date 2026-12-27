/**
 * What the root layout does with a push about the account itself.
 *
 * The layout renders on the server, which builds its auth state, socket, and handlers as the
 * browser does, over a mock WebSocket. A server render runs no effect, so the test checks the
 * session and opens the socket in their place. A `$derived` made during a server render keeps
 * the first value read, so the test reads the state under one: `role_grants`, not `is_admin`.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import {
	install_mock_websocket,
	MockWebSocket,
	type MockWebSocketInstall
} from '@fuzdev/fuz_app/testing/mock_websocket.ts';

import RootLayout from '#routes/+layout.svelte';
import { cord_auth_state_context } from '#lib/ui/cord_auth_state.svelte.ts';
import type { CordSocket } from '#lib/ui/cord_socket.svelte.ts';
import { cord_rpc_context } from '#lib/ui/rpc.ts';

import { to_account_status } from './cord_fixtures.ts';

// fuz_app's client opens no socket off the browser (`esm-env`'s `BROWSER`, no seam)
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));
// the rail's links read SvelteKit's page, which has no parameter to pass
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/'), params: {} } }));

let installed: MockWebSocketInstall | null = null;
/** The layout's socket, signed out after each test, which stops its heartbeat. */
let layout_socket: CordSocket | null = null;

afterEach(() => {
	layout_socket?.set_account(null);
	layout_socket = null;
	installed?.restore();
	installed = null;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Let the transport's async message handler run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The layout's own auth state and socket, signed in as Ada, an admin, the socket open. */
const sign_in_to_layout = async () => {
	installed = install_mock_websocket();
	vi.stubGlobal('location', new URL('http://localhost/'));
	const server = { admin: true, status_reads: 0 };
	vi.stubGlobal('fetch', () => {
		server.status_reads++;
		return Promise.resolve(Response.json(to_account_status({ admin: server.admin })));
	});
	const set_auth_state = vi.spyOn(cord_auth_state_context, 'set');
	const set_rpc = vi.spyOn(cord_rpc_context, 'set');
	const { body } = render(RootLayout, {
		props: { children: createRawSnippet(() => ({ render: () => '<p>a page</p>' })) }
	});
	assert.include(body, 'a page');
	const auth_state = set_auth_state.mock.calls[0]![0];
	const { socket } = set_rpc.mock.calls[0]![0];
	layout_socket = socket;
	await auth_state.check_session();
	socket.set_account(auth_state.account!.id);
	const ws = installed.instances[0]!;
	ws.fire_open();
	server.status_reads = 0;
	return { server, auth_state, ws };
};

describe('the root layout', () => {
	test('a pushed role_grant_revoked rechecks the session once, dropping the grant', async () => {
		const { server, auth_state, ws } = await sign_in_to_layout();
		assert.lengthOf(auth_state.role_grants, 1);

		server.admin = false;
		ws.fire_message(
			JSON.stringify({
				jsonrpc: '2.0',
				method: 'role_grant_revoked',
				params: {
					role_grant_id: '77777777-7777-4777-8777-777777777777',
					role: 'admin',
					scope_kind: null,
					scope_id: null,
					reason: null
				}
			})
		);
		// the push reaches its handler, then the recheck's answer the auth state
		await settle();
		assert.strictEqual(server.status_reads, 1);
		await vi.waitFor(() => assert.lengthOf(auth_state.role_grants, 0));

		assert.strictEqual(server.status_reads, 1, 'no second recheck');
		assert.isTrue(auth_state.signed_in);
		assert.strictEqual(ws.readyState, MockWebSocket.OPEN, 'the socket stays open');
		assert.lengthOf(installed!.instances, 1);
	});
});
