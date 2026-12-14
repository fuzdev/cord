import { createHmac } from 'node:crypto';
import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import {
	is_notification_with,
	is_response_for
} from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import {
	create_admitted_ws_transport,
	type WsTransportClient
} from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_NOT_FOUND,
	RoomJoinOutput,
	RoomOccupancy,
	type RoomMemberJoinedParams,
	type RoomMemberLeftParams,
	type RoomSeatLostParams,
	type RoomWatchEndedParams
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { PresenceWatchEndedParams } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';

import { CORD_LINE_MEMBER_MAX } from '#lib/cord_action_specs.ts';
import { parse_cord_ice_servers } from '#lib/ui/cord_line_wire.ts';
import {
	call,
	close_all,
	create_cord,
	create_space,
	join_cord,
	open_socket,
	setup_test,
	WAIT_MS,
	ws_target
} from './cord_cross_helpers.ts';
import {
	CORD_TEST_ICE_URLS,
	CORD_TEST_TURN_SECRET,
	CORD_TEST_TURN_TTL_SECONDS
} from './cord_backend_config.ts';

/**
 * A cord's lines over `/api/ws` against a spawned `testing_cordd`: the
 * spine's room verbs, mounted over cord's line authorizer. A member joins a
 * line and meets the others on it; anyone outside the cord, or naming the
 * line by anything but its space id, is refused `room_not_found`, as for a
 * room that doesn't exist; a line seats `CORD_LINE_MEMBER_MAX`; and a
 * member's removal, the line closed to them, or the line's delete ends
 * their seats and watches, each told why, and a line closed to a member
 * leaves them their cord's subscription. Joining and watching take a cookie
 * session: a member's API token opens a socket but is refused both. A
 * join answers the instance's ICE servers (`cord_backend_config.ts`'s) in
 * its `extra`, with a TURN credential minted for the seat.
 * The verbs themselves (relay, state, exclusivity, the limiter) are the
 * spine's rooms suite's, run against its own test authorizer. Each test
 * starts from a fresh keeper and no cords (`_testing_reset`, which drops
 * every room too).
 */

let next_id = 0;

/** A JSON-RPC error frame, as the socket answers a refused request. */
interface ErrorFrame {
	error?: { code: number; data?: { reason?: string } };
}

/**
 * Open a socket on `account`'s API token, outside a browser context (no
 * `Origin`, no cookie), as a CLI client's would.
 */
const open_bearer = (account: TestAccount): Promise<WsTransportClient> =>
	create_admitted_ws_transport({
		...ws_target,
		cookies: [],
		origin: null,
		headers: { Authorization: `Bearer ${account.api_token}` },
		default_timeout_ms: WAIT_MS
	});

/** Join `room_id` over `socket`, failing on a refusal. */
const join = async (socket: WsTransportClient, room_id: string): Promise<RoomJoinOutput> =>
	parse_or_throw(
		RoomJoinOutput,
		await socket.request('room_join', { room_id }, { timeout_ms: WAIT_MS })
	);

/** Send `method` over `socket` and read the answer's frame, a refusal or not. */
const request_frame = async (
	socket: WsTransportClient,
	method: string,
	params: unknown
): Promise<ErrorFrame> => {
	const id = `frame_${++next_id}`;
	const response = socket.wait_for<ErrorFrame>(is_response_for(id), WAIT_MS);
	await socket.send({ jsonrpc: '2.0', id, method, params });
	return response;
};

/** Assert `socket`'s `method` with `params` is refused with `reason`. */
const assert_room_refused = async (
	socket: WsTransportClient,
	method: string,
	params: unknown,
	reason: string
): Promise<void> => {
	const frame = await request_frame(socket, method, params);
	assert.strictEqual(frame.error?.data?.reason, reason, `${method} ${JSON.stringify(params)}`);
};

describe('a cord line over the WebSocket', () => {
	test('a member joins a line and meets the members on it', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		const sockets = [await open_socket(ada), await open_socket(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			// bea watches before anyone joins, as the rail will
			const watched = parse_or_throw(
				RoomOccupancy,
				await bea_socket.request('room_watch', { room_id: line }, { timeout_ms: WAIT_MS })
			);
			assert.deepEqual(watched.members, []);

			const first = await join(ada_socket, line);
			assert.deepEqual(
				first.members.map((m) => m.actor_id),
				[ada.actor.id]
			);
			const seen = await bea_socket.wait_for(
				is_notification_with<RoomMemberJoinedParams>(
					'room_member_joined',
					(p) => p.room_id === line && p.member.actor_id === ada.actor.id
				),
				WAIT_MS
			);
			assert.strictEqual(seen.params.member.member_id, first.member_id);

			const second = await join(bea_socket, line);
			assert.deepEqual(
				second.members.map((m) => m.actor_id),
				[ada.actor.id, bea.actor.id]
			);
			await ada_socket.wait_for(
				is_notification_with<RoomMemberJoinedParams>(
					'room_member_joined',
					(p) => p.room_id === line && p.member.actor_id === bea.actor.id
				),
				WAIT_MS
			);
		} finally {
			await close_all(sockets);
		}
	});

	test('a join answers the ICE servers, with a TURN credential for the seat', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const socket = await open_socket(ada);
		try {
			const before = Math.floor(Date.now() / 1000);
			const joined = await join(socket, line);
			const after = Math.ceil(Date.now() / 1000);
			const servers = parse_cord_ice_servers(joined.extra);
			assert.strictEqual(servers.length, 2, 'the STUN entry, then the relay');
			const [stun, turn] = servers as [RTCIceServer, RTCIceServer];
			assert.deepEqual(stun, { urls: CORD_TEST_ICE_URLS.filter((u) => u.startsWith('stun:')) });
			assert.deepEqual(
				turn.urls,
				CORD_TEST_ICE_URLS.filter((u) => !u.startsWith('stun:'))
			);
			// the TURN REST username, `<expiry>:<member_id>`, the expiry one TTL out
			const [expiry, user, ...rest] = (turn.username ?? '').split(':');
			assert.deepEqual(rest, []);
			assert.strictEqual(user, joined.member_id, "the seat's member id, naming no account");
			const expires_at = Number(expiry);
			assert.isAtLeast(expires_at, before + CORD_TEST_TURN_TTL_SECONDS);
			assert.isAtMost(expires_at, after + CORD_TEST_TURN_TTL_SECONDS);
			// coturn's `use-auth-secret` check, on `node:crypto`: the installed
			// fuz_app has no `turn_credential` twin yet
			assert.strictEqual(
				turn.credential,
				createHmac('sha1', CORD_TEST_TURN_SECRET).update(turn.username!).digest('base64')
			);
		} finally {
			await socket.close();
		}
	});

	test('anyone outside the cord, or any other key, finds no line', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const other = await create_cord(fixture, 'next door');
		const other_line = await create_space(fixture, other.id, 'line', 'their den');
		const ada = await fixture.create_account({ username: 'ada' });
		const outsider = await fixture.create_account({ username: 'outsider' });
		await join_cord(fixture, cord.id, ada);
		const sockets = [await open_socket(ada), await open_socket(outsider)];
		const [ada_socket, outsider_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			for (const method of ['room_join', 'room_watch']) {
				// someone outside the cord, as for a line that doesn't exist
				await assert_room_refused(outsider_socket, method, { room_id: line }, ERROR_ROOM_NOT_FOUND);
				await assert_room_refused(
					outsider_socket,
					method,
					{ room_id: crypto.randomUUID() },
					ERROR_ROOM_NOT_FOUND
				);
				// a member, on another cord's line, or naming their own line by
				// anything but its space id as the server writes it
				for (const room_id of [other_line, line.toUpperCase(), cord.id, 'the-den']) {
					await assert_room_refused(ada_socket, method, { room_id }, ERROR_ROOM_NOT_FOUND);
				}
			}
			// and the line itself answers the member
			await join(ada_socket, line);
		} finally {
			await close_all(sockets);
		}
	});

	test("a member's API token can't join or watch a line; their session can", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const sockets = [await open_bearer(ada), await open_socket(ada)];
		const [token_socket, session_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			for (const method of ['room_join', 'room_watch']) {
				await assert_room_refused(
					token_socket,
					method,
					{ room_id: line },
					ERROR_CREDENTIAL_TYPE_REQUIRED
				);
			}
			parse_or_throw(
				RoomOccupancy,
				await session_socket.request('room_watch', { room_id: line }, { timeout_ms: WAIT_MS })
			);
			const joined = await join(session_socket, line);
			assert.deepEqual(
				joined.members.map((m) => m.actor_id),
				[ada.actor.id]
			);
		} finally {
			await close_all(sockets);
		}
	});

	test(`a line seats ${CORD_LINE_MEMBER_MAX}`, async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const sockets: Array<WsTransportClient> = [];
		try {
			for (let i = 0; i <= CORD_LINE_MEMBER_MAX; i++) {
				const account = await fixture.create_account({ username: `member_${i}` });
				await join_cord(fixture, cord.id, account);
				const socket = await open_socket(account);
				sockets.push(socket);
				if (i < CORD_LINE_MEMBER_MAX) {
					await join(socket, line);
				} else {
					await assert_room_refused(socket, 'room_join', { room_id: line }, ERROR_ROOM_FULL);
				}
			}
		} finally {
			await close_all(sockets);
		}
	});

	test("a member's removal ends their seat and watch", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const other_line = await create_space(fixture, cord.id, 'line', 'the porch');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const sockets = [await open_socket(ada), await open_socket(ada), await open_socket(fixture)];
		const [ada_seat, ada_watch, owner_socket] = sockets as [
			WsTransportClient,
			WsTransportClient,
			WsTransportClient
		];
		try {
			const seat = await join(ada_seat, line);
			await ada_watch.request('room_watch', { room_id: other_line }, { timeout_ms: WAIT_MS });
			await join(owner_socket, line);

			const removed = await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: ada.actor.id
			});
			assert.ok(removed.ok, JSON.stringify(removed.error));

			const lost = await ada_seat.wait_for(
				is_notification_with<RoomSeatLostParams>('room_seat_lost', (p) => p.room_id === line),
				WAIT_MS
			);
			assert.strictEqual(lost.params.reason, 'removed');
			assert.strictEqual(lost.params.member_id, seat.member_id);
			const ended = await ada_watch.wait_for(
				is_notification_with<RoomWatchEndedParams>(
					'room_watch_ended',
					(p) => p.room_id === other_line
				),
				WAIT_MS
			);
			assert.strictEqual(ended.params.reason, 'removed');
			const left = await owner_socket.wait_for(
				is_notification_with<RoomMemberLeftParams>(
					'room_member_left',
					(p) => p.room_id === line && p.member_id === seat.member_id
				),
				WAIT_MS
			);
			assert.notProperty(left.params, 'reason', 'the room hears who left, never why');
			// and the line is closed to them now
			await assert_room_refused(ada_seat, 'room_join', { room_id: line }, ERROR_ROOM_NOT_FOUND);
		} finally {
			await close_all(sockets);
		}
	});

	test('a line closed to a member ends their seat and watch, and the cord stays theirs', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const line = await create_space(fixture, cord.id, 'line', 'the nook', {
			restricted: true,
			actor_ids: [ada.actor.id]
		});
		const sockets = [await open_socket(ada), await open_socket(ada), await open_socket(fixture)];
		const [ada_seat, ada_watch, owner_socket] = sockets as [
			WsTransportClient,
			WsTransportClient,
			WsTransportClient
		];
		const spaces_changed = (socket: WsTransportClient): number =>
			socket.messages.filter(
				is_notification_with<{ cord_id: string }>(
					'cord_spaces_changed',
					(p) => p.cord_id === cord.id
				)
			).length;
		// a round trip, so every frame queued for `socket` before it has arrived
		const settle = (socket: WsTransportClient) =>
			socket.request(
				'presence_unwatch',
				{ set_ids: [crypto.randomUUID()] },
				{ timeout_ms: WAIT_MS }
			);
		try {
			const subscribed = await ada_seat.request(
				'presence_watch',
				{ set_ids: [cord.id] },
				{ timeout_ms: WAIT_MS }
			);
			assert.deepEqual(
				(subscribed as { snapshots: Array<{ set_id: string }> }).snapshots.map((s) => s.set_id),
				[cord.id]
			);
			const seat = await join(ada_seat, line);
			await ada_watch.request('room_watch', { room_id: line }, { timeout_ms: WAIT_MS });
			await join(owner_socket, line);

			const removed = await call(fixture, fixture, 'cord_space_member_remove', {
				cord_id: cord.id,
				space_id: line,
				actor_ids: [ada.actor.id]
			});
			assert.ok(removed.ok, JSON.stringify(removed.error));

			const lost = await ada_seat.wait_for(
				is_notification_with<RoomSeatLostParams>('room_seat_lost', (p) => p.room_id === line),
				WAIT_MS
			);
			assert.strictEqual(lost.params.reason, 'access_ended');
			assert.strictEqual(lost.params.member_id, seat.member_id);
			const ended = await ada_watch.wait_for(
				is_notification_with<RoomWatchEndedParams>('room_watch_ended', (p) => p.room_id === line),
				WAIT_MS
			);
			assert.strictEqual(ended.params.reason, 'access_ended');
			// the others see them leave, and never why
			const left = await owner_socket.wait_for(
				is_notification_with<RoomMemberLeftParams>(
					'room_member_left',
					(p) => p.room_id === line && p.member_id === seat.member_id
				),
				WAIT_MS
			);
			assert.notProperty(left.params, 'reason');
			// the line is closed to them now
			await assert_room_refused(ada_seat, 'room_join', { room_id: line }, ERROR_ROOM_NOT_FOUND);

			// the cord's subscription stays: no end of it, and the next change reaches them
			await settle(ada_seat);
			const heard = spaces_changed(ada_seat);
			assert.isAtLeast(heard, 1, 'the change to who sees the line');
			await create_space(fixture, cord.id, 'line', 'the den');
			await settle(ada_seat);
			assert.strictEqual(spaces_changed(ada_seat), heard + 1, 'the next change');
			assert.isFalse(
				ada_seat.messages.some(
					is_notification_with<PresenceWatchEndedParams>(
						'presence_watch_ended',
						(p) => p.set_id === cord.id
					)
				)
			);
		} finally {
			await close_all(sockets);
		}
	});

	test("a line's delete closes it for everyone on it", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const line = await create_space(fixture, cord.id, 'line', 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const sockets = [await open_socket(ada)];
		const [ada_socket] = sockets as [WsTransportClient];
		try {
			await join(ada_socket, line);
			const deleted = await call(fixture, fixture, 'cord_space_delete', {
				cord_id: cord.id,
				space_id: line
			});
			assert.ok(deleted.ok, JSON.stringify(deleted.error));
			const lost = await ada_socket.wait_for(
				is_notification_with<RoomSeatLostParams>('room_seat_lost', (p) => p.room_id === line),
				WAIT_MS
			);
			assert.strictEqual(lost.params.reason, 'room_closed');
			await assert_room_refused(ada_socket, 'room_join', { room_id: line }, ERROR_ROOM_NOT_FOUND);
		} finally {
			await close_all(sockets);
		}
	});
});
