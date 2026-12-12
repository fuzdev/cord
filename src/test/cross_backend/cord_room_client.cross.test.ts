import { assert, describe, test } from 'vitest';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { is_response_for } from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import type { WsTransportClient } from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import type { JsonrpcErrorCode } from '@fuzdev/fuz_app/http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ERROR_ROOM_NOT_FOUND } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import {
	RoomClient,
	create_room_rpc,
	type RoomRpcSocket
} from '@fuzdev/fuz_app/actions/room_client.svelte.ts';

import { CordInviteAcceptOutput, CordSpaceCreateOutput } from '#lib/cord_action_specs.ts';
import { call, create_cord, mint, setup_test, type Fixture } from './cord_cross_helpers.ts';

/**
 * fuz_app's `RoomClient`, the client a call runs over, against a spawned
 * `testing_cordd`'s lines over real `/api/ws` sockets: a join seats the
 * member; a newer tab's join takes the seat over, the old tab told `moved`
 * with the line it went to; a seat lost to a dropped socket is rejoined on
 * the next one under a fresh id, heard as a rejoin; and a rejoin after the
 * member's removal from the cord is refused (`room_not_found`), the client
 * giving the seat up (`rejoin_refused`) rather than trying again. The spine's
 * rooms suite drives the same client against its test authorizer; these
 * hold it to cord's line authorizer. Each test starts from a fresh keeper
 * and no cords (`_testing_reset`, which drops every room too).
 */

const handle = inject_backend_handle();
const target = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** Every wait a broken case could otherwise turn into a hang. */
const WAIT_MS = 5000;

let next_id = 0;

/** Bring `account` into the cord through a fresh link. */
const join_cord = async (
	fixture: Fixture,
	cord_id: string,
	account: TestAccount
): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
};

/** Create a line in `cord_id` as the keeper, returning its id. */
const create_line = async (fixture: Fixture, cord_id: string, name: string): Promise<string> =>
	expect_output(
		await call(fixture, fixture, 'cord_space_create', { cord_id, kind: 'line', name }),
		CordSpaceCreateOutput
	).space.id;

/** Open `account`'s session socket, admitted, so pushes reach it. */
const open = (account: Fixture | TestAccount): Promise<WsTransportClient> =>
	open_session_ws(target, account, { admitted: true, default_timeout_ms: WAIT_MS });

/**
 * One tab's `RoomClient` over the harness's sockets, through
 * `create_room_rpc`, as the browser's socket carries it: the socket it sends
 * on is swapped by hand (`connect`, `drop`), `pump` hands the client the
 * notifications the socket has heard, in order, and an answer hands over
 * every notification ahead of it first, as a socket's frames arrive. Nothing
 * follows the connection on its own off the browser, so `connect` and `drop`
 * call `sync_connection` by hand.
 */
class SocketTab {
	socket: WsTransportClient | null = null;
	readonly client: RoomClient;
	#cursor = 0;

	constructor() {
		this.client = new RoomClient(create_room_rpc(to_room_rpc_socket(this)));
	}

	/** Hand the client every notification the current socket has heard. */
	pump(): void {
		if (this.socket) this.#deliver(this.socket, this.socket.messages.length);
	}

	/** Send on `socket` from now on, and let the client see the new connection. */
	connect(socket: WsTransportClient): void {
		this.socket = socket;
		this.#cursor = 0;
		this.client.sync_connection();
	}

	/** Hand over what the socket heard, close it, and let the client see it gone. */
	async drop(): Promise<void> {
		this.pump();
		await this.socket?.close();
		this.client.sync_connection();
	}

	/** Send a room verb and read its answer; a refusal throws as the browser socket's does. */
	async request(method: string, params: unknown): Promise<unknown> {
		const socket = this.socket;
		if (socket === null || socket.close_code !== null) {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket is down');
		}
		const id = `tab_${++next_id}`;
		await socket.send({ jsonrpc: '2.0', id, method, params });
		const is_answer = is_response_for(id);
		await Promise.race([socket.wait_for(is_answer, WAIT_MS), socket.wait_for_close(WAIT_MS)]);
		const index = socket.messages.findIndex(is_answer);
		if (index === -1) {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket closed');
		}
		if (socket === this.socket) this.#deliver(socket, index + 1);
		const frame = socket.messages[index] as {
			result?: unknown;
			error?: { code: number; message: string; data?: unknown };
		};
		if (frame.error) {
			throw new ThrownJsonrpcError(
				frame.error.code as JsonrpcErrorCode,
				frame.error.message,
				frame.error.data
			);
		}
		return frame.result;
	}

	#deliver(socket: WsTransportClient, end: number): void {
		while (this.#cursor < end) {
			const frame = socket.messages[this.#cursor++] as {
				id?: unknown;
				method?: unknown;
				params?: unknown;
			};
			if (typeof frame.method === 'string' && frame.id === undefined) {
				this.client.receive(frame.method, frame.params);
			}
		}
	}
}

/** The socket `create_room_rpc` reads: `tab`'s current one, open or not. */
const to_room_rpc_socket = (tab: SocketTab): RoomRpcSocket => ({
	get connected() {
		return tab.socket !== null && tab.socket.close_code === null;
	},
	get ws() {
		return tab.socket;
	},
	request: (method, params) => tab.request(method, params)
});

/** Every event a line's listener heard on `tab`, by name, in order. */
const listen = (tab: SocketTab, line_id: string): Array<Array<unknown>> => {
	const heard: Array<Array<unknown>> = [];
	tab.client.room(line_id).add_listener({
		seated: (seat, detail) => heard.push(['seated', seat.member_id, detail]),
		unseated: (seat, reason) => heard.push(['unseated', seat.member_id, reason]),
		rejoin_refused: (error) => heard.push(['rejoin_refused', error.data])
	});
	return heard;
};

/** Wait until `done` holds, pumping `tab`'s socket, failing after `WAIT_MS`. */
const until = async (tab: SocketTab, done: () => boolean, what: string): Promise<void> => {
	const end = Date.now() + WAIT_MS;
	for (;;) {
		tab.pump();
		if (done()) return;
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

/** Close every socket, ignoring the ones already closed. */
const close_all = async (sockets: Array<WsTransportClient>): Promise<void> => {
	await Promise.all(sockets.map((socket) => socket.close()));
};

describe("RoomClient over a cord's lines", () => {
	test('a join seats the member, and a newer tab’s join takes the seat, the old tab told where it went', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_line(fixture, cord.id, 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const first = new SocketTab();
		const second = new SocketTab();
		const sockets = [await open(ada), await open(ada)];
		try {
			first.connect(sockets[0]!);
			second.connect(sockets[1]!);
			const heard = listen(first, line);
			const state = first.client.room(line);
			const joined = await state.join();
			assert.ok(joined.ok, JSON.stringify(joined));
			const m1 = joined.value.member_id;
			assert.deepEqual(
				state.members.map((m) => m.actor_id),
				[ada.actor.id]
			);

			const other = second.client.room(line);
			const moved = await other.join();
			assert.ok(moved.ok, JSON.stringify(moved));
			assert.deepEqual(
				other.members.map((m) => m.member_id),
				[moved.value.member_id],
				'one seat: the newer tab’s'
			);
			await until(first, () => state.seat === null, 'the old tab’s seat to end');
			assert.deepEqual(state.ended, { reason: 'moved', moved_to: line });
			assert.isFalse(state.want_seat, 'a moved seat isn’t taken back');
			assert.deepEqual(heard, [
				['seated', m1, { rejoined: false }],
				['unseated', m1, 'moved']
			]);
		} finally {
			await first.client.dispose();
			await second.client.dispose();
			await close_all(sockets);
		}
	});

	test('a seat lost to a dropped socket is rejoined on the next one, heard as a rejoin', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_line(fixture, cord.id, 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const tab = new SocketTab();
		const sockets = [await open(ada)];
		try {
			tab.connect(sockets[0]!);
			const heard = listen(tab, line);
			const state = tab.client.room(line);
			const joined = await state.join();
			assert.ok(joined.ok, JSON.stringify(joined));
			const m1 = joined.value.member_id;
			await tab.drop();
			assert.strictEqual(state.seat_status, 'rejoining');

			const next = await open(ada);
			sockets.push(next);
			tab.connect(next);
			await until(tab, () => state.seat !== null, 'the rejoin');
			const m2 = state.seat!.member_id;
			assert.notStrictEqual(m2, m1, 'a rejoin seats a fresh id');
			assert.strictEqual(state.seat_status, 'joined');
			assert.isNull(state.join_error);
			assert.deepEqual(heard, [
				['seated', m1, { rejoined: false }],
				['unseated', m1, 'disconnected'],
				['seated', m2, { rejoined: true }]
			]);
		} finally {
			await tab.client.dispose();
			await close_all(sockets);
		}
	});

	test('a rejoin after a removal from the cord is refused, and the client gives the seat up', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_line(fixture, cord.id, 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const tab = new SocketTab();
		const sockets = [await open(ada)];
		try {
			tab.connect(sockets[0]!);
			const heard = listen(tab, line);
			const state = tab.client.room(line);
			const joined = await state.join();
			assert.ok(joined.ok, JSON.stringify(joined));
			const m1 = joined.value.member_id;
			await tab.drop();

			// removed while the socket is down: the line is closed to them now
			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: ada.actor.id
			});
			const next = await open(ada);
			sockets.push(next);
			tab.connect(next);
			await until(tab, () => state.seat_status === 'idle', 'the refused rejoin');
			assert.isNull(state.seat);
			assert.isFalse(state.want_seat);
			assert.deepEqual(state.join_error?.data, { reason: ERROR_ROOM_NOT_FOUND });
			assert.deepEqual(heard, [
				['seated', m1, { rejoined: false }],
				['unseated', m1, 'disconnected'],
				['rejoin_refused', { reason: ERROR_ROOM_NOT_FOUND }]
			]);
		} finally {
			await tab.client.dispose();
			await close_all(sockets);
		}
	});
});
