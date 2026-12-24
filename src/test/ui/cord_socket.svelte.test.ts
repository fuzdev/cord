import { afterEach, assert, describe, test, vi } from 'vitest';
import {
	DEFAULT_BACKOFF_FACTOR,
	DEFAULT_HEARTBEAT_INTERVAL,
	DEFAULT_RECONNECT_DELAY
} from '@fuzdev/fuz_app/actions/socket.svelte.ts';
import { DEFAULT_WS_RECEIVE_TIMEOUT } from '@fuzdev/fuz_app/actions/register_action_ws.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { SessionRecheck } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';

import { CordAuthState } from '#lib/ui/cord_auth_state.svelte.ts';
import {
	CORD_SIGNED_OUT_MESSAGE,
	CORD_SOCKET_ACCOUNT_CHANGED_MESSAGE,
	CORD_SOCKET_ACCOUNT_CHANGED_REASON,
	CORD_SOCKET_CANCELLED_MESSAGE,
	CORD_SOCKET_LOST_MESSAGE,
	CORD_SOCKET_LOST_REASON,
	CORD_SOCKET_NO_SOCKET_MESSAGE,
	CORD_SOCKET_WAIT_TIMEOUT_MESSAGE,
	CORD_SOCKET_WAIT_TIMEOUT_REASON
} from '#lib/ui/cord_errors.ts';
import {
	CORD_SOCKET_RECHECK_RECONNECTS,
	CORD_SOCKET_REOPEN_WINDOW,
	CORD_SOCKET_WAIT_TIMEOUT,
	CordSocket
} from '#lib/ui/cord_socket.svelte.ts';

import { FakeTimers } from './fake_timers.ts';
import {
	install_socket_clients,
	type DrivenSocketClient,
	type SocketClients
} from './socket_clients.ts';

// fuz_app's client opens no socket off the browser (`esm-env`'s `BROWSER`, no seam)
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface SocketHarness {
	socket: CordSocket;
	/** Every client the socket built, oldest first. */
	clients: Array<DrivenSocketClient>;
	/** The auth state the socket follows: the account signed in now. */
	auth: SocketAuth;
	/** Sign the auth state in as `account_id` (or out), then run the root layout's account effect. */
	sign_in: (account_id: string | null) => void;
	/** The session rechecks the socket made, by the auth state's account each asked about. */
	rechecks: { count: number; account_ids: Array<string | null> };
	timers: FakeTimers;
}

/** The auth state's account, which a fake recheck moves as `AuthState.recheck_session` applies its answer. */
interface SocketAuth {
	account_id: string | null;
}

/** The mock sockets and timers the test's clients run on, put back after each test. */
let installed: SocketClients | null = null;

/** Real clients over mock sockets, for one test. */
const install = (): SocketClients => {
	installed ??= install_socket_clients();
	return installed;
};

/**
 * A `CordSocket` over real clients on mock sockets, and fake timers of its own. `recheck` answers each
 * session recheck, applying its answer to `auth` as the auth state does; the socket follows `auth`.
 */
const create_socket = (
	options: {
		recheck?: (signal: AbortSignal, auth: SocketAuth) => Promise<SessionRecheck>;
		browser?: boolean;
	} = {}
): SocketHarness => {
	const { clients, create_client } = install();
	const auth: SocketAuth = { account_id: null };
	const rechecks: SocketHarness['rechecks'] = { count: 0, account_ids: [] };
	const timers = new FakeTimers();
	const socket: CordSocket = new CordSocket({
		recheck_session: (signal) => {
			rechecks.count++;
			rechecks.account_ids.push(auth.account_id);
			return options.recheck?.(signal, auth) ?? Promise.resolve('valid');
		},
		get_account_id: () => auth.account_id,
		create_client,
		browser: options.browser ?? true,
		timers
	});
	const sign_in = (account_id: string | null): void => {
		auth.account_id = account_id;
		socket.set_account(account_id);
	};
	return { socket, clients, auth, sign_in, rechecks, timers };
};

/** A recheck that finds the session gone, signing the auth state out. */
const recheck_invalid = (_signal: AbortSignal, auth: SocketAuth): Promise<SessionRecheck> => {
	auth.account_id = null;
	return Promise.resolve('invalid');
};

/** A thrown RPC error's `message`. */
const to_message = (error: unknown): unknown => (error as { message?: unknown }).message;

/** A thrown RPC error's `code` and `data.reason`. */
const to_code_and_reason = (error: unknown): [unknown, unknown] => {
	const e = error as { code?: unknown; data?: { reason?: unknown } };
	return [e.code, e.data?.reason];
};

/** Settle `promise` into its value or its rejection, without throwing. */
const settled = async (
	promise: Promise<unknown>
): Promise<{ value?: unknown; error?: unknown }> => {
	try {
		return { value: await promise };
	} catch (error) {
		return { error };
	}
};

/** Let pending promise callbacks run (`setImmediate`, which the fake timers leave real). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const json_response = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
	installed?.restore();
	installed = null;
	vi.unstubAllGlobals();
});

describe('CordSocket lifecycle', () => {
	test('opens no socket off the browser', async () => {
		const { socket, sign_in, clients } = create_socket({ browser: false });
		sign_in(ADA);
		assert.strictEqual(clients.length, 0);
		assert.strictEqual(socket.status, 'initial');
		assert.isFalse(socket.connected);
		assert.isFalse(socket.will_reconnect);
		const { error } = await settled(socket.request('heartbeat', undefined));
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			undefined
		]);
		assert.strictEqual(to_message(error), CORD_SOCKET_NO_SOCKET_MESSAGE);
	});

	test('opens nothing while signed out', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(null);
		assert.strictEqual(clients.length, 0);
		assert.strictEqual(socket.status, 'initial');
	});

	test('connects when an account signs in', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		assert.strictEqual(clients.length, 1);
		const client = clients[0]!;
		assert.strictEqual(client.connect_count, 1);
		assert.strictEqual(socket.status, 'connecting');
		assert.isTrue(socket.will_reconnect, 'signed in, requests wait for the socket');
		client.open();
		assert.isTrue(socket.connected);
		assert.strictEqual(socket.status, 'connected');
	});

	test('the same account again changes nothing', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		clients[0]!.open();
		sign_in(ADA);
		assert.strictEqual(clients.length, 1);
		assert.strictEqual(clients[0]!.disconnect_count, 0);
		assert.isTrue(socket.connected);
	});

	test('disconnects when the account signs out', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		sign_in(null);
		assert.strictEqual(client.disconnect_count, 1);
		assert.strictEqual(clients.length, 1);
		assert.isFalse(socket.connected);
		assert.isFalse(socket.will_reconnect, 'signed out, requests go over HTTP');
		assert.strictEqual(socket.status, 'initial');
	});

	test('replaces the client when another account signs in', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		clients[0]!.open();
		sign_in(BEA);
		assert.strictEqual(clients.length, 2);
		assert.strictEqual(clients[0]!.disconnect_count, 1);
		assert.strictEqual(clients[1]!.connect_count, 1);
		assert.strictEqual(socket.status, 'connecting', 'reads the new client');
	});

	test('message handlers follow the current client only', () => {
		const { socket, sign_in, clients } = create_socket();
		const seen: Array<string> = [];
		socket.add_message_handler((event) => seen.push(String(event.data)));
		sign_in(ADA);
		clients[0]!.push({ n: 1 });
		sign_in(BEA);
		assert.strictEqual(clients[0]!.message_handler_count, 0, 'unsubscribed from the old client');
		assert.strictEqual(clients[1]!.message_handler_count, 1, 'subscribed to the new one');
		clients[0]!.push({ n: 2 });
		clients[1]!.push({ n: 3 });
		assert.deepEqual(seen, ['{"n":1}', '{"n":3}']);
	});

	test('requests go to the current client', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		clients[0]!.open();
		const result = socket.request('heartbeat', undefined);
		assert.strictEqual(clients[0]!.requests[0]?.method, 'heartbeat');
		clients[0]!.requests[0]!.resolve(null);
		assert.isNull(await result);
	});
});

describe('CordSocket session recheck', () => {
	test('a non-terminal close reconnects on the client’s own backoff, asking nothing', () => {
		const { socket, sign_in, clients, rechecks } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		client.close(1006);
		assert.strictEqual(socket.status, 'reconnecting');
		assert.isTrue(socket.will_reconnect);
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(rechecks.count, 0);
		assert.strictEqual(clients.length, 1, 'the client reconnects itself');
		client.open();
		assert.isTrue(socket.connected);
	});

	test('a 4001 whose session is gone ends it and opens nothing', async () => {
		const { socket, sign_in, clients, rechecks } = create_socket({
			recheck: recheck_invalid
		});
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		client.close(4001);
		assert.isTrue(socket.revoked);
		socket.recheck_session_if_in_doubt();
		await socket.recheck_session();
		assert.strictEqual(rechecks.count, 1);
		assert.strictEqual(clients.length, 1, 'no reconnect');
		assert.strictEqual(client.connect_count, 1);
		assert.strictEqual(socket.status, 'initial');
	});

	test('a 4001 whose session is still live reopens on a fresh client', async () => {
		const { socket, sign_in, clients } = create_socket({ recheck: () => Promise.resolve('valid') });
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		await socket.recheck_session();
		assert.strictEqual(clients.length, 2);
		assert.strictEqual(clients[1]!.connect_count, 1);
		assert.isFalse(socket.revoked);
	});

	test('a 4001 the server can’t answer for keeps the session and reopens', async () => {
		const { socket, sign_in, clients } = create_socket({
			recheck: () => Promise.resolve('unknown')
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		await socket.recheck_session();
		assert.strictEqual(clients.length, 2);
	});

	test('a recheck that throws keeps the session and reopens', async () => {
		const { socket, sign_in, clients } = create_socket({
			recheck: () => Promise.reject(new Error('boom'))
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		await socket.recheck_session();
		assert.strictEqual(clients.length, 2);
	});

	test('reconnects that keep failing ask, and each further failure asks again', async () => {
		const { socket, sign_in, clients, rechecks } = create_socket({
			recheck: () => Promise.resolve('unknown')
		});
		sign_in(ADA);
		const client = clients[0]!;
		for (let i = 1; i < CORD_SOCKET_RECHECK_RECONNECTS; i++) client.close(1006);
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(rechecks.count, 0);
		client.close(1006);
		socket.recheck_session_if_in_doubt();
		await socket.recheck_session();
		assert.strictEqual(rechecks.count, 1);
		assert.strictEqual(clients.length, 1, 'a socket not revoked keeps its client');
		client.close(1006);
		socket.recheck_session_if_in_doubt();
		await socket.recheck_session();
		assert.strictEqual(rechecks.count, 2);
	});

	test('reconnects refused for a dead session end it', async () => {
		const { socket, sign_in, clients } = create_socket({
			recheck: recheck_invalid
		});
		sign_in(ADA);
		const client = clients[0]!;
		for (let i = 0; i < CORD_SOCKET_RECHECK_RECONNECTS; i++) client.close(1006);
		socket.recheck_session_if_in_doubt();
		await socket.recheck_session();
		assert.strictEqual(client.disconnect_count, 1, 'its reconnects stop');
		assert.strictEqual(clients.length, 1);
	});

	test('rechecks in flight share one request', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients, rechecks } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const first = socket.recheck_session();
		const second = socket.recheck_session();
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(rechecks.count, 1);
		answer('valid');
		await Promise.all([first, second]);
		assert.strictEqual(clients.length, 2, 'one reopen');
	});

	test('an answer that arrives after the account changed is dropped', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const recheck = socket.recheck_session();
		sign_in(BEA);
		answer('invalid');
		await recheck;
		assert.strictEqual(clients.length, 2, 'only the new account’s client');
	});

	test('a recheck for a replaced client never absorbs its successor’s 4001', async () => {
		const answers: Array<(recheck: SessionRecheck) => void> = [];
		const { socket, sign_in, clients, rechecks } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answers.push(resolve);
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const for_ada = socket.recheck_session();
		sign_in(BEA);
		clients[1]!.open();
		clients[1]!.close(4001);
		assert.isTrue(socket.revoked);
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(rechecks.count, 2, 'Bea’s 4001 asks on its own');
		assert.deepEqual(rechecks.account_ids, [ADA, BEA]);
		answers[0]!('valid');
		await for_ada;
		assert.strictEqual(clients.length, 2, 'Ada’s answer opens nothing for Bea');
		answers[1]!('valid');
		await flush();
		assert.strictEqual(clients.length, 3);
		assert.isFalse(socket.revoked);
		assert.strictEqual(clients[2]!.connect_count, 1);
	});

	test('a recheck that ends for a replaced client settles its successor’s 4001 itself', async () => {
		const answers: Array<(recheck: SessionRecheck) => void> = [];
		const { socket, sign_in, clients, rechecks } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answers.push(resolve);
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const for_ada = socket.recheck_session();
		sign_in(BEA);
		clients[1]!.open();
		// no `recheck_session_if_in_doubt`: the recheck settles its
		// successor's doubt itself, without leaning on the layout's effect
		clients[1]!.close(4001);
		assert.deepEqual(rechecks.account_ids, [ADA]);
		answers[0]!('valid');
		await for_ada;
		assert.deepEqual(rechecks.account_ids, [ADA, BEA], 'Bea’s doubt is asked about');
		answers[1]!('valid');
		await flush();
		assert.strictEqual(clients.length, 3);
		assert.isFalse(socket.revoked);
	});

	test('a recheck that never answers gives up after the wait timeout', async () => {
		const signals: Array<AbortSignal> = [];
		const { socket, sign_in, clients, timers } = create_socket({
			recheck: (signal) => {
				signals.push(signal);
				return new Promise(() => {});
			}
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const recheck = socket.recheck_session();
		await flush();
		timers.advance(CORD_SOCKET_WAIT_TIMEOUT - 1);
		await flush();
		assert.strictEqual(clients.length, 1);
		timers.advance(1);
		await recheck;
		assert.isTrue(signals[0]!.aborted, 'the recheck’s request is aborted');
		assert.strictEqual(clients.length, 2, 'the revoked socket reopens');
		assert.strictEqual(timers.pending_count, 0);
	});

	test('a live session for another account moves the auth state, and the socket follows it', async () => {
		const { socket, sign_in, clients, rechecks } = create_socket({
			// what `AuthState.recheck_session` applies when the cookie is now Bea's
			recheck: (_signal, auth) => {
				auth.account_id = BEA;
				return Promise.resolve('changed');
			}
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		await socket.recheck_session();
		assert.deepEqual(rechecks.account_ids, [ADA]);
		assert.strictEqual(clients.length, 2, 'one socket, for Bea, and none reopened for Ada');
		assert.strictEqual(clients[0]!.disconnect_count, 1);
		assert.strictEqual(clients[1]!.connect_count, 1);
		socket.set_account(BEA);
		assert.strictEqual(clients.length, 2, 'the layout’s effect finds the socket already on Bea');
	});

	for (const answer of ['valid', 'unknown'] as const) {
		test(`a socket behind the auth state follows it on a \`${answer}\` recheck`, async () => {
			const { socket, sign_in, auth, clients, rechecks } = create_socket({
				recheck: () => Promise.resolve(answer)
			});
			sign_in(ADA);
			clients[0]!.open();
			// the auth state moved to Bea before the layout's effect told the socket
			auth.account_id = BEA;
			clients[0]!.close(4001);
			await socket.recheck_session();
			assert.deepEqual(rechecks.account_ids, [BEA], 'the recheck asked about Bea');
			assert.strictEqual(clients.length, 2, 'one socket, for Bea, and none reopened for Ada');
			assert.strictEqual(clients[0]!.disconnect_count, 1);
			assert.strictEqual(clients[1]!.connect_count, 1);
			assert.isFalse(socket.revoked);
			socket.set_account(BEA);
			assert.strictEqual(clients.length, 2, 'the layout’s effect finds the socket already on Bea');
		});
	}

	test('a socket whose auth state signed out during the recheck closes on an `unknown` answer', async () => {
		const { socket, sign_in, auth, clients } = create_socket({
			recheck: () => Promise.resolve('unknown')
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		// a login over the tab cleared the account before the layout's effect told the socket
		auth.account_id = null;
		await socket.recheck_session();
		assert.strictEqual(clients.length, 1, 'nothing reopened for Ada');
		assert.strictEqual(clients[0]!.disconnect_count, 1);
	});

	test('a socket revoked again soon after a reopen reopens on a backoff', async () => {
		const { socket, sign_in, clients, timers } = create_socket({
			recheck: () => Promise.resolve('valid')
		});
		sign_in(ADA);
		const revoke_and_recheck = async (): Promise<DrivenSocketClient> => {
			const client = clients.at(-1)!;
			client.open();
			client.close(4001);
			await socket.recheck_session();
			return clients.at(-1)!;
		};

		const first = await revoke_and_recheck();
		assert.strictEqual(first.connect_count, 1, 'the first reopen is at once');

		timers.advance(1_000);
		const second = await revoke_and_recheck();
		assert.strictEqual(second.connect_count, 0, 'a quick second revoke waits');
		assert.strictEqual(socket.status, 'initial');
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(clients.length, 3, 'nothing asks again while it waits');
		timers.advance(DEFAULT_RECONNECT_DELAY - 1);
		assert.strictEqual(second.connect_count, 0);
		timers.advance(1);
		assert.strictEqual(second.connect_count, 1);

		const third = await revoke_and_recheck();
		timers.advance(DEFAULT_RECONNECT_DELAY * DEFAULT_BACKOFF_FACTOR - 1);
		assert.strictEqual(third.connect_count, 0, 'and each further one waits longer');
		timers.advance(1);
		assert.strictEqual(third.connect_count, 1);

		timers.advance(CORD_SOCKET_REOPEN_WINDOW);
		const fourth = await revoke_and_recheck();
		assert.strictEqual(fourth.connect_count, 1, 'a revoke after the window reopens at once');
	});

	test('a reopen held on its backoff is dropped with the account', async () => {
		const { socket, sign_in, clients, timers } = create_socket({
			recheck: () => Promise.resolve('valid')
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		await socket.recheck_session();
		clients[1]!.open();
		clients[1]!.close(4001);
		await socket.recheck_session();
		assert.strictEqual(timers.pending_count, 1);
		sign_in(null);
		assert.strictEqual(timers.pending_count, 0);
		assert.strictEqual(clients[2]!.connect_count, 0);
	});
});

describe('CordSocket superseded', () => {
	test('a 4004 fails what was on the wire as lost and leaves the socket closed, not trying', async () => {
		const { socket, sign_in, clients, rechecks } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		client.close(4004);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
		assert.isTrue(socket.superseded);
		assert.strictEqual(socket.status, 'closed');
		assert.strictEqual(client.connect_count, 1, 'nothing reopens it on its own');
		socket.recheck_session_if_in_doubt();
		assert.strictEqual(rechecks.count, 0, 'the session isn’t in doubt');
	});

	test('the next request after a 4004 reopens the socket and goes over it', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		client.close(4004);
		const listed = socket.request('cord_find', {});
		await flush();
		assert.strictEqual(client.connect_count, 2);
		assert.isFalse(socket.superseded);
		assert.strictEqual(socket.status, 'connecting');
		assert.strictEqual(clients.length, 1, 'the same client, not a fresh one');
		client.open();
		assert.strictEqual(client.requests.at(-1)!.method, 'cord_find');
		client.requests.at(-1)!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});
});

describe('CordSocket reopen', () => {
	test('`reopen` reopens a socket closed as superseded, on the same client', () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		const first_ws = socket.ws;
		assert.ok(first_ws);
		client.close(4004);
		assert.isNull(socket.ws, 'no connection while it’s closed');
		socket.reopen();
		assert.strictEqual(client.connect_count, 2);
		assert.isFalse(socket.superseded);
		assert.strictEqual(clients.length, 1, 'the same client, not a fresh one');
		client.open();
		assert.ok(socket.ws);
		assert.notStrictEqual(socket.ws, first_ws, 'each connection is a new identity');
	});

	test('`reopen` does nothing to a socket that isn’t superseded', () => {
		const { socket, sign_in, clients } = create_socket();
		socket.reopen();
		assert.strictEqual(clients.length, 0, 'signed out, there’s no client');
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		socket.reopen();
		client.close(1006);
		socket.reopen();
		assert.strictEqual(client.connect_count, 1, 'a dropped socket reconnects on its own backoff');
	});
});

describe('CordSocket requests', () => {
	test('signed out, a request fails at once as unauthenticated', async () => {
		const { socket } = create_socket();
		const { error } = await settled(socket.request('cord_find', {}));
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.unauthenticated, undefined]);
	});

	test('a request made before the layout’s `set_account` opens the socket itself', async () => {
		const { socket, auth, clients } = create_socket();
		auth.account_id = ADA;
		assert.isTrue(socket.will_reconnect);
		const listed = socket.request('cord_find', {});
		assert.strictEqual(clients.length, 1);
		clients[0]!.open();
		clients[0]!.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});

	test('a request while the socket connects waits, then goes over it', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const listed = socket.request('cord_find', {});
		await flush();
		const client = clients[0]!;
		assert.strictEqual(client.requests.length, 0);
		client.open();
		assert.strictEqual(client.requests[0]!.method, 'cord_find');
		client.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});

	test('a request during an outage waits and sends after the reconnect', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		client.close(1006);
		const listed = socket.request('cord_find', {});
		await flush();
		assert.strictEqual(client.requests.length, 0);
		client.open();
		client.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
		assert.strictEqual(clients.length, 1);
	});

	test('a request while the socket connects or reconnects never restarts it', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		void settled(socket.request('cord_find', {}));
		await flush();
		assert.strictEqual(client.connect_count, 1, 'a connect under way is left alone');
		client.open();
		client.close(1006);
		void settled(socket.request('cord_find', {}));
		await flush();
		assert.strictEqual(client.connect_count, 1, 'the reconnect stays on its backoff');
	});

	test('a request that waits too long fails as a timeout, unsent', async () => {
		const { socket, sign_in, clients, timers } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		const listed = settled(socket.request('cord_find', {}));
		let done = false;
		void listed.then(() => {
			done = true;
		});
		await flush();
		timers.advance(CORD_SOCKET_WAIT_TIMEOUT - 1);
		await flush();
		assert.ok(!done, 'still waiting a tick short');
		timers.advance(1);
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.timeout,
			CORD_SOCKET_WAIT_TIMEOUT_REASON
		]);
		assert.strictEqual(to_message(error), CORD_SOCKET_WAIT_TIMEOUT_MESSAGE);
		client.open();
		assert.strictEqual(client.requests.length, 0, 'never sent');
	});

	test('the wait timeout spares a request the socket has sent', async () => {
		const { socket, sign_in, clients, timers } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		const listed = socket.request('cord_find', {});
		await flush();
		client.open();
		timers.advance(CORD_SOCKET_WAIT_TIMEOUT);
		assert.deepEqual(client.cancels, [], 'not cancelled on the wire');
		client.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});

	test('a caller’s abort drops a waiting request unsent', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		const controller = new AbortController();
		const listed = settled(socket.request('cord_find', {}, { signal: controller.signal }));
		await flush();
		controller.abort();
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.request_cancelled, undefined]);
		client.open();
		assert.strictEqual(client.requests.length, 0, 'never sent');
		assert.deepEqual(client.cancels, []);
	});

	test('a sign-out rejects the waiting requests, unsent', async () => {
		const { socket, sign_in, clients, timers } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		const listed = settled(socket.request('cord_find', {}));
		await flush();
		sign_in(null);
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.unauthenticated, undefined]);
		assert.strictEqual(to_message(error), CORD_SIGNED_OUT_MESSAGE);
		assert.strictEqual(client.requests.length, 0);
		assert.strictEqual(timers.pending_count, 0, 'its wait timer is cleared');
	});

	test('an account change rejects the waiting requests, and the next account never sends them', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const listed = settled(socket.request('cord_find', {}));
		await flush();
		sign_in(BEA);
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.unauthenticated,
			CORD_SOCKET_ACCOUNT_CHANGED_REASON
		]);
		assert.strictEqual(to_message(error), CORD_SOCKET_ACCOUNT_CHANGED_MESSAGE);
		clients[1]!.open();
		assert.strictEqual(clients[0]!.requests.length, 0);
		assert.strictEqual(clients[1]!.requests.length, 0);
	});

	test('a request on the wire when the connection drops fails as lost', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		assert.strictEqual(client.requests.length, 1);
		client.close(1001);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
		assert.strictEqual(to_message(error), CORD_SOCKET_LOST_MESSAGE);
	});

	test('a request that won’t wait fails while the socket is down as unavailable, not lost', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		const unsent: [unknown, unknown] = [JSONRPC_ERROR_CODES.service_unavailable, undefined];
		const connecting = await settled(socket.request('room_send', {}, { queue: false }));
		assert.deepEqual(to_code_and_reason(connecting.error), unsent);
		client.open();
		const on_the_wire = settled(socket.request('room_send', {}, { queue: false }));
		client.close(1001);
		assert.deepEqual(to_code_and_reason((await on_the_wire).error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
		const reconnecting = await settled(socket.request('room_send', {}, { queue: false }));
		assert.deepEqual(to_code_and_reason(reconnecting.error), unsent);
		assert.strictEqual(client.requests.length, 1, 'only the one made while it was open went out');
	});

	test('a request on the wire at a 4001 for a session still live fails as lost, not signed out', async () => {
		const { socket, sign_in, clients } = create_socket({ recheck: () => Promise.resolve('valid') });
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		client.close(4001);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
		await socket.recheck_session();
		assert.strictEqual(clients.length, 2, 'the session stays and the socket reopens');
	});

	test('a request sent from the queue and then cut off by a 4001 fails as lost', async () => {
		const { socket, sign_in, clients } = create_socket({ recheck: () => Promise.resolve('valid') });
		sign_in(ADA);
		const client = clients[0]!;
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		client.open();
		assert.strictEqual(client.requests.length, 1);
		client.close(4001);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
		await flush();
		assert.strictEqual(clients.length, 1, 'not sent again');
	});

	test('an error the server answers with passes through', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		const client = clients[0]!;
		client.open();
		const listed = settled(socket.request('cord_find', {}));
		await flush();
		client.requests[0]!.reject({
			code: JSONRPC_ERROR_CODES.service_unavailable,
			message: 'database unavailable'
		});
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			undefined
		]);
	});

	test('a request while revoked waits on the recheck, then goes over the fresh client', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		socket.recheck_session_if_in_doubt();
		const listed = socket.request('cord_find', {});
		await flush();
		answer('valid');
		await flush();
		const fresh = clients[1]!;
		fresh.open();
		assert.strictEqual(fresh.requests[0]!.method, 'cord_find');
		fresh.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});

	test('a caller’s abort during the revoke wait drops the request, unsent', async () => {
		const { socket, sign_in, clients } = create_socket({ recheck: () => new Promise(() => {}) });
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const controller = new AbortController();
		const listed = settled(socket.request('cord_find', {}, { signal: controller.signal }));
		await flush();
		controller.abort();
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.request_cancelled, undefined]);
		assert.strictEqual(to_message(error), CORD_SOCKET_CANCELLED_MESSAGE);
		assert.strictEqual(clients.length, 1, 'nothing reopened for it');
		assert.strictEqual(clients[0]!.requests.length, 0, 'never sent');
	});

	test('a request while revoked fails as signed out once the session is found gone', async () => {
		const { socket, sign_in, clients } = create_socket({
			recheck: recheck_invalid
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const { error } = await settled(socket.request('cord_find', {}));
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.unauthenticated, undefined]);
		assert.strictEqual(clients.length, 1);
	});

	test('an account change during the revoke wait drops the request, unsent', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const listed = settled(socket.request('cord_find', {}));
		await flush();
		sign_in(BEA);
		answer('valid');
		const { error } = await listed;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.unauthenticated,
			CORD_SOCKET_ACCOUNT_CHANGED_REASON
		]);
		clients[1]!.open();
		assert.strictEqual(clients[1]!.requests.length, 0, 'never sent as the next account');
	});

	test('a sign-out and back in as the same account during the revoke wait drops the request, unsent', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		sign_in(null);
		sign_in(ADA);
		answer('valid');
		await flush();
		const fresh = clients[1]!;
		fresh.open();
		assert.strictEqual(fresh.requests.length, 0, 'never sent in the new session');
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [JSONRPC_ERROR_CODES.unauthenticated, undefined]);
		assert.strictEqual(to_message(error), CORD_SIGNED_OUT_MESSAGE);
	});

	test('the same account again during the revoke wait keeps the request', async () => {
		let answer!: (recheck: SessionRecheck) => void;
		const { socket, sign_in, clients } = create_socket({
			recheck: () =>
				new Promise((resolve) => {
					answer = resolve;
				})
		});
		sign_in(ADA);
		clients[0]!.open();
		clients[0]!.close(4001);
		const listed = socket.request('cord_find', {});
		await flush();
		sign_in(ADA);
		answer('valid');
		await flush();
		const fresh = clients[1]!;
		fresh.open();
		assert.strictEqual(fresh.requests[0]!.method, 'cord_find');
		fresh.requests[0]!.resolve({ cords: [] });
		assert.deepEqual(await listed, { cords: [] });
	});

	test('a sign-out while a request is on the wire leaves its outcome unknown', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		clients[0]!.open();
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		assert.strictEqual(clients[0]!.requests.length, 1, 'on the wire');
		sign_in(null);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
	});

	test('an account change while a request is on the wire leaves its outcome unknown', async () => {
		const { socket, sign_in, clients } = create_socket();
		sign_in(ADA);
		clients[0]!.open();
		const created = settled(socket.request('cord_create', { name: 'the porch' }));
		await flush();
		assert.strictEqual(clients[0]!.requests.length, 1, 'on the wire');
		sign_in(BEA);
		const { error } = await created;
		assert.deepEqual(to_code_and_reason(error), [
			JSONRPC_ERROR_CODES.service_unavailable,
			CORD_SOCKET_LOST_REASON
		]);
	});
});

describe('CordSocket over CordAuthState', () => {
	/** A `CordAuthState` signed in as Ada, its socket open, and the status route's answer to set. */
	const sign_in_over_auth_state = async () => {
		const status: { account_id: string | null } = { account_id: ADA };
		vi.stubGlobal('fetch', () =>
			Promise.resolve(
				status.account_id !== null
					? json_response(200, {
							account: { id: status.account_id, username: 'someone' },
							actor: { id: status.account_id, name: 'someone' },
							role_grants: []
						})
					: json_response(401, { error: 'authentication_required' })
			)
		);
		const auth_state = new CordAuthState();
		const { clients, create_client } = install();
		// the root layout's wiring, without its account effect: the socket follows on its own
		const socket = new CordSocket({
			recheck_session: (signal) => auth_state.recheck_session(signal),
			get_account_id: () => (auth_state.signed_in ? (auth_state.account?.id ?? null) : null),
			create_client,
			browser: true
		});
		await auth_state.check_session();
		assert.isTrue(auth_state.signed_in);
		socket.set_account(auth_state.account!.id);
		clients[0]!.open();
		return { status, auth_state, socket, clients };
	};

	test('a revoked session falls back to signed out without a reload', async () => {
		const { status, auth_state, socket, clients } = await sign_in_over_auth_state();

		status.account_id = null;
		clients[0]!.close(4001);
		socket.recheck_session_if_in_doubt();
		await socket.recheck_session();

		assert.isFalse(auth_state.signed_in);
		assert.isNull(auth_state.account);
		assert.strictEqual(socket.status, 'initial');
		assert.strictEqual(clients.length, 1, 'no reconnect');
	});

	test('a session now another account’s moves the tab and the socket to it', async () => {
		const { status, auth_state, socket, clients } = await sign_in_over_auth_state();

		status.account_id = BEA;
		clients[0]!.close(4001);
		await socket.recheck_session();

		assert.isTrue(auth_state.signed_in);
		assert.strictEqual(auth_state.account?.id, BEA);
		assert.strictEqual(clients.length, 2, 'one socket, for Bea');
		assert.strictEqual(clients[1]!.connect_count, 1);
		socket.set_account(BEA);
		assert.strictEqual(clients.length, 2, 'the layout’s effect finds the socket already on Bea');
	});
});

describe('the socket’s heartbeat', () => {
	test('keeps an idle socket inside the proxy’s and the server’s timeouts', () => {
		// fuz_app's client sends a heartbeat once either direction has been idle
		// for the interval, checking every half interval, so on an idle socket
		// a frame goes each way at least this often, plus the answer's round trip
		const longest_quiet = DEFAULT_HEARTBEAT_INTERVAL + Math.floor(DEFAULT_HEARTBEAT_INTERVAL / 2);
		// the bound: `/api/ws` rides the zap nginx recipe's `/api` block, whose
		// `proxy_read_timeout` and `proxy_send_timeout` are 60s
		const nginx_api_proxy_timeout = 60_000;
		assert.isBelow(longest_quiet, nginx_api_proxy_timeout);
		// and the server closes a socket silent past its receive timeout
		assert.isBelow(longest_quiet, DEFAULT_WS_RECEIVE_TIMEOUT);
	});
});
