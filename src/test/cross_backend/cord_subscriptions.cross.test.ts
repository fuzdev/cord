import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import {
	is_notification,
	is_notification_with,
	is_response_for
} from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import {
	create_admitted_ws_transport,
	type WsTransportClient
} from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import type { RoomWatchEndedParams } from '@fuzdev/fuz_app/actions/room_action_specs.ts';

import {
	CordChatEventParams,
	CordChatMessageCreateOutput,
	CordInviteAcceptOutput,
	CordSpaceCreateOutput,
	CordSubscribeOutput,
	CordUnsubscribeOutput
} from '#lib/cord_action_specs.ts';
import {
	call,
	create_cord,
	mint,
	setup_test,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';

/**
 * A cord's push room end to end against a spawned `testing_cordd`: a socket
 * subscribed to a cord (`cord_subscribe`) hears each chat message written
 * there as `cord_chat_event`, its author's own included, once; a cord the
 * caller isn't in is left out of the answer; an API token can't subscribe;
 * a member removed from the cord is told `room_watch_ended` and hears
 * nothing written after; a send repeating its nonce answers the same message
 * and pushes nothing more; and an unsubscribe stops the stream. Each test
 * starts from a fresh keeper and no cords (`_testing_reset`, which drops
 * every subscription too).
 */

const handle = inject_backend_handle();
const target = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** Every wait a broken case could otherwise turn into a hang. */
const WAIT_MS = 5000;

let next_id = 0;

/** Bring `account` into the cord through a fresh link. */
const join = async (fixture: Fixture, cord_id: string, account: TestAccount): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
};

/** Create a chat space in `cord_id` as the keeper, returning its id. */
const create_chat = async (fixture: Fixture, cord_id: string, name: string): Promise<string> =>
	expect_output(
		await call(fixture, fixture, 'cord_space_create', { cord_id, kind: 'chat', name }),
		CordSpaceCreateOutput
	).space.id;

/** Write `body` to `space_id` as `caller` under `nonce`. */
const send = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	body: string,
	nonce: string = crypto.randomUUID()
): Promise<CordChatMessageCreateOutput['message']> =>
	expect_output(
		await call(fixture, caller, 'cord_chat_message_create', { cord_id, space_id, body, nonce }),
		CordChatMessageCreateOutput
	).message;

/** Open `account`'s session socket, admitted, so pushes reach it. */
const open = (account: Fixture | TestAccount): Promise<WsTransportClient> =>
	open_session_ws(target, account, { admitted: true, default_timeout_ms: WAIT_MS });

/** Subscribe `socket` to `cord_ids`, answering the cords subscribed. */
const subscribe = async (
	socket: WsTransportClient,
	cord_ids: Array<string>
): Promise<Array<string>> =>
	parse_or_throw(
		CordSubscribeOutput,
		await socket.request(`subscribe_${++next_id}`, 'cord_subscribe', { cord_ids }, WAIT_MS)
	).cord_ids;

/**
 * A round trip on `socket` (an unsubscribe of a cord it never named), so
 * every frame the server queued for it before is in its `messages` when
 * this returns: a socket's frames arrive in order.
 */
const settle = async (socket: WsTransportClient): Promise<void> => {
	await socket.request(
		`settle_${++next_id}`,
		'cord_unsubscribe',
		{ cord_ids: [crypto.randomUUID()] },
		WAIT_MS
	);
};

/** The `cord_chat_event` params `socket` has heard so far. */
const chat_events = (socket: WsTransportClient): Array<CordChatEventParams> =>
	socket.messages
		.filter(is_notification('cord_chat_event'))
		.map((frame) => parse_or_throw(CordChatEventParams, (frame as { params: unknown }).params));

/** Close every socket, ignoring the ones already closed. */
const close_all = async (sockets: Array<WsTransportClient>): Promise<void> => {
	await Promise.all(sockets.map((socket) => socket.close()));
};

describe("a cord's push room over the WebSocket", () => {
	test("a message reaches every subscribed member's socket, its author's included, once", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			assert.deepEqual(await subscribe(ada_socket, [cord.id]), [cord.id]);
			assert.deepEqual(await subscribe(bea_socket, [cord.id, cord.id]), [cord.id]);

			const message = await send(fixture, ada, cord.id, table, 'hello, table', 'n-hello');
			const expected = { cord_id: cord.id, space_id: table, message };
			for (const socket of sockets) {
				const frame = await socket.wait_for(
					is_notification_with<CordChatEventParams>(
						'cord_chat_event',
						(p) => p.message.id === message.id
					),
					WAIT_MS
				);
				assert.deepEqual(parse_or_throw(CordChatEventParams, frame.params), expected);
			}

			// the retry answers the same message and pushes nothing more
			assert.deepEqual(
				await send(fixture, ada, cord.id, table, 'hello, table', 'n-hello'),
				message
			);
			for (const socket of sockets) {
				await settle(socket);
				assert.deepEqual(chat_events(socket), [expected]);
			}
		} finally {
			await close_all(sockets);
		}
	});

	test("a cord you're not in, or that doesn't exist, is left out", async () => {
		const fixture = await setup_test();
		const ours = await create_cord(fixture, 'ours');
		const theirs = await create_cord(fixture, 'theirs');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, ours.id, ada);
		const socket = await open(ada);
		try {
			assert.deepEqual(await subscribe(socket, [theirs.id, ours.id, crypto.randomUUID()]), [
				ours.id
			]);
			// nobody hears what's written in the cord left out
			const den = await create_chat(fixture, theirs.id, 'the den');
			await send(fixture, fixture, theirs.id, den, 'in here');
			await settle(socket);
			assert.deepEqual(chat_events(socket), []);
		} finally {
			await socket.close();
		}
	});

	test('an API token opens a socket but is refused a subscription', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const socket = await create_admitted_ws_transport({
			...target,
			cookies: [],
			origin: null,
			headers: { Authorization: `Bearer ${ada.api_token}` },
			default_timeout_ms: WAIT_MS
		});
		try {
			const response = socket.wait_for<{ error?: { data?: { reason?: string } } }>(
				is_response_for('token'),
				WAIT_MS
			);
			await socket.send({
				jsonrpc: '2.0',
				id: 'token',
				method: 'cord_subscribe',
				params: { cord_ids: [cord.id] }
			});
			assert.strictEqual((await response).error?.data?.reason, ERROR_CREDENTIAL_TYPE_REQUIRED);
		} finally {
			await socket.close();
		}
	});

	test('a removed member is told, and hears nothing written after', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			await subscribe(ada_socket, [cord.id]);
			await subscribe(bea_socket, [cord.id]);

			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: bea.actor.id
			});
			const ended = await bea_socket.wait_for(
				is_notification_with<RoomWatchEndedParams>(
					'room_watch_ended',
					(p) => p.room_id === cord.id
				),
				WAIT_MS
			);
			assert.strictEqual(ended.params.reason, 'evicted');

			const after = await send(fixture, ada, cord.id, table, 'after bea left');
			await ada_socket.wait_for(
				is_notification_with<CordChatEventParams>(
					'cord_chat_event',
					(p) => p.message.id === after.id
				),
				WAIT_MS
			);
			await settle(bea_socket);
			assert.deepEqual(chat_events(bea_socket), []);
			// and can't come back in
			assert.deepEqual(await subscribe(bea_socket, [cord.id]), []);
		} finally {
			await close_all(sockets);
		}
	});

	test('an unsubscribe stops the stream', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const socket = await open(fixture);
		try {
			await subscribe(socket, [cord.id]);
			const stopped = parse_or_throw(
				CordUnsubscribeOutput,
				await socket.request('stop', 'cord_unsubscribe', { cord_ids: [cord.id] }, WAIT_MS)
			);
			assert.deepEqual(stopped.cord_ids, [cord.id]);
			await send(fixture, fixture, cord.id, table, 'anyone?');
			await settle(socket);
			assert.deepEqual(chat_events(socket), []);
		} finally {
			await socket.close();
		}
	});
});
