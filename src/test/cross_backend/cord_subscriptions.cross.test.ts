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
	is_response_for,
	type WsClientRequestParams
} from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import {
	create_admitted_ws_transport,
	type WsTransportClient
} from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import {
	PresenceSetIdsOutput,
	PresenceWatchOutput,
	type PresenceWatchEndedParams
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { create_presence_rpc, type PresenceRpc } from '@fuzdev/fuz_app/actions/presence_rpc.ts';
import { SocketTab } from '@fuzdev/fuz_app/testing/cross_backend/socket_tab.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CordChatEventParams,
	CordChatMessageCreateOutput,
	CordChatMessageDeleteOutput,
	CordChatMessageUpdateOutput,
	CordChatReactionEventParams,
	CordChatReactionOutput,
	CORD_REACTION_EMOJIS,
	CordForumEventParams,
	CordForumPostCreateOutput,
	CordForumPostListOutput,
	CordForumThreadCreateOutput,
	CordInviteAcceptOutput,
	CordSpaceCreateOutput,
	CordSpacesChangedParams,
	CORD_KIND_MOUNTS_ALL
} from '#lib/cord_action_specs.ts';
import {
	call,
	create_cord,
	mint,
	request_rpc,
	setup_test,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { CordChatState } from '#lib/ui/cord_chat_state.svelte.ts';
import { CordChatReadState } from '#lib/ui/cord_chat_read_state.svelte.ts';
import { CordSpacesState } from '#lib/ui/cord_spaces_state.svelte.ts';
import { CordSubscriptionsState } from '#lib/ui/cord_subscriptions_state.svelte.ts';

/**
 * A cord's presence set end to end against a spawned `testing_cordd`: a
 * socket watching a cord (`presence_watch`) hears each chat message written
 * there as `cord_chat_event`, its author's own included, once; a cord the
 * caller isn't in, or named in any but its canonical form, is left out of
 * the answer; an API token can't watch; a member removed from the cord is
 * told `presence_watch_ended` and hears nothing
 * written after; a send repeating its nonce answers the same message and
 * pushes nothing more; an edit and a delete reach every subscriber as the
 * message they left, a higher revision each, and an edit to the body it has
 * pushes nothing; a reaction reaches every subscriber once as
 * `cord_chat_reaction_event`, the message's whole set, and a repeat pushes
 * nothing; a thread started and a reply in a forum reach every subscriber
 * once as `cord_forum_event`, the post with its thread as it then stands, a
 * repeated nonce pushing nothing and a restricted forum's reaching its
 * viewers alone; a restricted space's messages reach its viewers alone, someone
 * taken off its list hearing nothing written there after while keeping the
 * cord, and every change to who sees it tells every subscriber
 * `cord_spaces_changed`; an unwatch stops the stream; and the client's own
 * states over a socket (`CordSubscriptionsState` subscribing, `CordChatState`
 * catching up and taking pushes) show another member's message as it's
 * written, an edit and a delete made while its connection was down, and the
 * latest of an edit and a delete whatever order their pushes
 * are taken in, and the newer of two reactions' pushes taken in reverse,
 * reacting through it too, and `CordChatReadState` counts what's unread
 * over the pushes and clears it once marked read, and a space closed to a
 * member leaves `CordSpacesState` and `CordChatReadState` live, on
 * `cord_spaces_changed`, while the cord's subscription stays and the open
 * space's catch-up, refused, stops. Each test starts from a
 * fresh keeper and no cords (`_testing_reset`, which drops every
 * subscription too).
 */

const handle = inject_backend_handle();
const target = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** Every wait a broken case could otherwise turn into a hang. */
const WAIT_MS = 5000;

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

/** Create a forum space in `cord_id` as the keeper, with `extra` params, returning its id. */
const create_forum = async (
	fixture: Fixture,
	cord_id: string,
	name: string,
	extra: { restricted?: true; actor_ids?: Array<string> } = {}
): Promise<string> =>
	expect_output(
		await call(fixture, fixture, 'cord_space_create', { cord_id, kind: 'forum', name, ...extra }),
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

/** Subscribe `socket` to `cord_ids` (`presence_watch`), answering the cords subscribed. */
const subscribe = async (
	socket: WsTransportClient,
	cord_ids: Array<string>
): Promise<Array<string>> =>
	parse_or_throw(
		PresenceWatchOutput,
		await socket.request('presence_watch', { set_ids: cord_ids }, { timeout_ms: WAIT_MS })
	).snapshots.map((snapshot) => snapshot.set_id);

/**
 * A round trip on `socket` (an unwatch of a cord it never named), so every
 * frame the server queued for it before is in its `messages` when this
 * returns: a socket's frames arrive in order.
 */
const settle = async (socket: WsTransportClient): Promise<void> => {
	await socket.request(
		'presence_unwatch',
		{ set_ids: [crypto.randomUUID()] },
		{ timeout_ms: WAIT_MS }
	);
};

/** The `cord_chat_event` params `socket` has heard so far. */
const chat_events = (socket: WsTransportClient): Array<CordChatEventParams> =>
	socket.messages
		.filter(is_notification('cord_chat_event'))
		.map((frame) => parse_or_throw(CordChatEventParams, (frame as { params: unknown }).params));

/** The `cord_chat_reaction_event` params `socket` has heard so far. */
const reaction_events = (socket: WsTransportClient): Array<CordChatReactionEventParams> =>
	socket.messages
		.filter(is_notification('cord_chat_reaction_event'))
		.map((frame) =>
			parse_or_throw(CordChatReactionEventParams, (frame as { params: unknown }).params)
		);

/** The `cord_forum_event` params `socket` has heard so far. */
const forum_events = (socket: WsTransportClient): Array<CordForumEventParams> =>
	socket.messages
		.filter(is_notification('cord_forum_event'))
		.map((frame) => parse_or_throw(CordForumEventParams, (frame as { params: unknown }).params));

/** Wait until `done` holds, polling, failing after `WAIT_MS`. */
const until = async (done: () => boolean, what: string): Promise<void> => {
	const end = Date.now() + WAIT_MS;
	while (!done()) {
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

/**
 * The presence verbs over `socket`, for `CordSubscriptionsState`, through a
 * `SocketTab` whose connection never changes; the test plays the RPC
 * client's routing of the pushes itself, so the tab hands them nowhere.
 */
const socket_subscriptions_rpc = (socket: WsTransportClient): PresenceRpc => {
	const tab = new SocketTab({ receive: () => {} }, { wait_ms: WAIT_MS });
	tab.connect(socket);
	return create_presence_rpc(tab);
};

/** The chat verbs `CordChatState` calls, over `socket`, as the RPC client sends them. */
const socket_chat_api = (socket: WsTransportClient): ThrowingApi<FrontendActionsApi> =>
	({
		cord_chat_message_list: (input: WsClientRequestParams) =>
			socket.request('cord_chat_message_list', input, { timeout_ms: WAIT_MS }),
		cord_chat_message_create: (input: WsClientRequestParams) =>
			socket.request('cord_chat_message_create', input, { timeout_ms: WAIT_MS }),
		cord_chat_message_update: (input: WsClientRequestParams) =>
			socket.request('cord_chat_message_update', input, { timeout_ms: WAIT_MS }),
		cord_chat_message_delete: (input: WsClientRequestParams) =>
			socket.request('cord_chat_message_delete', input, { timeout_ms: WAIT_MS }),
		cord_chat_unread_list: (input: WsClientRequestParams) =>
			socket.request('cord_chat_unread_list', input, { timeout_ms: WAIT_MS }),
		cord_chat_read_set: (input: WsClientRequestParams) =>
			socket.request('cord_chat_read_set', input, { timeout_ms: WAIT_MS }),
		cord_chat_reaction_add: (input: WsClientRequestParams) =>
			socket.request('cord_chat_reaction_add', input, { timeout_ms: WAIT_MS }),
		cord_chat_reaction_remove: (input: WsClientRequestParams) =>
			socket.request('cord_chat_reaction_remove', input, { timeout_ms: WAIT_MS })
	}) as unknown as ThrowingApi<FrontendActionsApi>;

/** Close every socket, ignoring the ones already closed. */
const close_all = async (sockets: Array<WsTransportClient>): Promise<void> => {
	await Promise.all(sockets.map((socket) => socket.close()));
};

describe("a cord's presence set over the WebSocket", () => {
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

			const message = await send(fixture, ada, cord.id, table, 'hello, table, @bea', 'n-hello');
			// the push carries the message whole, its mentions included
			assert.deepEqual(message.mentions, [bea.actor.id]);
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
				await send(fixture, ada, cord.id, table, 'hello, table, @bea', 'n-hello'),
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

	test("a reaction reaches every subscriber once, the message's whole set, and a repeat none", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(bea)];
		try {
			for (const socket of sockets) {
				assert.deepEqual(await subscribe(socket, [cord.id]), [cord.id]);
			}
			const message = await send(fixture, ada, cord.id, table, 'any takers?');
			const target = { cord_id: cord.id, space_id: table, message_id: message.id };
			const emoji = CORD_REACTION_EMOJIS[0];
			const added = expect_output(
				await call(fixture, bea, 'cord_chat_reaction_add', { ...target, emoji }),
				CordChatReactionOutput
			);
			const expected = { cord_id: cord.id, space_id: table, ...added };
			for (const socket of sockets) {
				const frame = await socket.wait_for(
					is_notification_with<CordChatReactionEventParams>(
						'cord_chat_reaction_event',
						(p) => p.message_id === message.id
					),
					WAIT_MS
				);
				assert.deepEqual(parse_or_throw(CordChatReactionEventParams, frame.params), expected);
			}
			// a repeat changes nothing, so nothing more is pushed
			assert.deepEqual(
				expect_output(
					await call(fixture, bea, 'cord_chat_reaction_add', { ...target, emoji }),
					CordChatReactionOutput
				),
				added
			);
			for (const socket of sockets) {
				await settle(socket);
				assert.deepEqual(reaction_events(socket), [expected]);
				// the message's own push came once, the reaction none
				assert.deepEqual(
					chat_events(socket).map((p) => p.message.id),
					[message.id]
				);
			}
		} finally {
			await close_all(sockets);
		}
	});

	test('an edit and a delete reach every subscriber, each a higher revision', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const sockets = [await open(ada), await open(fixture)];
		try {
			for (const socket of sockets) {
				assert.deepEqual(await subscribe(socket, [cord.id]), [cord.id]);
			}
			const message = await send(fixture, ada, cord.id, table, 'a first try');
			const target = { cord_id: cord.id, space_id: table, message_id: message.id };
			const { message: edited } = expect_output(
				await call(fixture, ada, 'cord_chat_message_update', { ...target, body: 'a second try' }),
				CordChatMessageUpdateOutput
			);
			// the body it has: no change, no push
			expect_output(
				await call(fixture, ada, 'cord_chat_message_update', { ...target, body: 'a second try' }),
				CordChatMessageUpdateOutput
			);
			const { message: deleted } = expect_output(
				await call(fixture, fixture, 'cord_chat_message_delete', target),
				CordChatMessageDeleteOutput
			);
			const expected = [message, edited, deleted].map((m) => ({
				cord_id: cord.id,
				space_id: table,
				message: m
			}));
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordChatEventParams>(
						'cord_chat_event',
						(p) => p.message.revision === deleted.revision
					),
					WAIT_MS
				);
				await settle(socket);
				// pushes may arrive out of order; the revisions say which is newest
				const heard = chat_events(socket).sort((a, b) => a.message.revision - b.message.revision);
				assert.deepEqual(heard, expected);
			}
		} finally {
			await close_all(sockets);
		}
	});

	test('a thread and a reply reach every subscriber once, each with its thread as it then stands', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_forum(fixture, cord.id, 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const sockets = [await open(ada), await open(fixture)];
		try {
			for (const socket of sockets) {
				assert.deepEqual(await subscribe(socket, [cord.id]), [cord.id]);
			}
			const where = { cord_id: cord.id, space_id: board };
			const start = async () =>
				expect_output(
					await call(fixture, ada, 'cord_forum_thread_create', {
						...where,
						title: 'the picnic',
						body: 'who brings what?',
						nonce: 'n-thread'
					}),
					CordForumThreadCreateOutput
				);
			const started = await start();
			const reply = async () =>
				expect_output(
					await call(fixture, fixture, 'cord_forum_post_create', {
						...where,
						parent_id: started.post.id,
						body: 'plates',
						nonce: 'n-reply'
					}),
					CordForumPostCreateOutput
				);
			const { post } = await reply();
			const { thread } = expect_output(
				await call(fixture, ada, 'cord_forum_post_list', {
					...where,
					thread_id: started.thread.id
				}),
				CordForumPostListOutput
			);
			assert.strictEqual(thread.reply_count, 1);
			// a repeated nonce answers what it wrote and pushes nothing more
			assert.deepEqual((await start()).post, started.post);
			assert.deepEqual((await reply()).post, post);
			const expected = [
				{ ...where, thread: started.thread, post: started.post },
				{ ...where, thread, post }
			];
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordForumEventParams>(
						'cord_forum_event',
						(p) => p.post.id === post.id
					),
					WAIT_MS
				);
				await settle(socket);
				// pushes may arrive out of order; the thread's activity says which is newest
				assert.deepEqual(
					forum_events(socket).sort((a, b) => a.thread.activity_seq - b.thread.activity_seq),
					expected
				);
			}
		} finally {
			await close_all(sockets);
		}
	});

	test("a restricted forum's threads reach its viewers alone", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const board = await create_forum(fixture, cord.id, 'the inner board', {
			restricted: true,
			actor_ids: [ada.actor.id]
		});
		const sockets = [await open(ada), await open(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			await subscribe(ada_socket, [cord.id]);
			await subscribe(bea_socket, [cord.id]);
			const started = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_create', {
					cord_id: cord.id,
					space_id: board,
					title: 'inside',
					body: 'for the few',
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateOutput
			);
			await ada_socket.wait_for(
				is_notification_with<CordForumEventParams>(
					'cord_forum_event',
					(p) => p.thread.id === started.thread.id
				),
				WAIT_MS
			);
			await settle(bea_socket);
			assert.deepEqual(forum_events(bea_socket), []);
		} finally {
			await close_all(sockets);
		}
	});

	test("a cord you're not in, that doesn't exist, or named in another form, is left out", async () => {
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
			// a cord is one set: its id in any but the canonical form names none
			assert.deepEqual(
				await subscribe(socket, [ours.id.toUpperCase(), ours.id.replaceAll('-', '')]),
				[]
			);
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
				method: 'presence_watch',
				params: { set_ids: [cord.id] }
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
				is_notification_with<PresenceWatchEndedParams>(
					'presence_watch_ended',
					(p) => p.set_id === cord.id
				),
				WAIT_MS
			);
			assert.strictEqual(ended.params.reason, 'removed');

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

	test("a restricted space's messages reach its viewers alone, and a change to who sees it tells everyone", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		const spaces_changed = (socket: WsTransportClient) =>
			socket.messages
				.filter(is_notification('cord_spaces_changed'))
				.map((frame) => (frame as { params: unknown }).params);
		try {
			await subscribe(ada_socket, [cord.id]);
			await subscribe(bea_socket, [cord.id]);

			const snug = expect_output(
				await call(fixture, fixture, 'cord_space_create', {
					cord_id: cord.id,
					kind: 'chat',
					name: 'the snug',
					restricted: true,
					actor_ids: [ada.actor.id]
				}),
				CordSpaceCreateOutput
			).space.id;
			const message = await send(fixture, ada, cord.id, snug, 'just us, @bea');
			// bea can't see the space, so isn't mentioned
			assert.deepEqual(message.mentions, []);
			await ada_socket.wait_for(
				is_notification_with<CordChatEventParams>(
					'cord_chat_event',
					(p) => p.message.id === message.id
				),
				WAIT_MS
			);
			await settle(bea_socket);
			assert.deepEqual(chat_events(bea_socket), []);
			// the create told both, naming only the cord
			for (const socket of sockets) {
				await settle(socket);
				assert.deepEqual(spaces_changed(socket), [{ cord_id: cord.id }]);
			}

			// taken off the list, ada hears nothing written there after, and
			// keeps the cord
			await call(fixture, fixture, 'cord_space_member_remove', {
				cord_id: cord.id,
				space_id: snug,
				actor_ids: [ada.actor.id]
			});
			const after = await send(fixture, fixture, cord.id, snug, 'keeper alone');
			await settle(ada_socket);
			assert.deepEqual(
				chat_events(ada_socket).map((e) => e.message.id),
				[message.id]
			);
			assert.isFalse(ada_socket.messages.some(is_notification('presence_watch_ended')));
			assert.strictEqual(spaces_changed(ada_socket).length, 2);
			assert.notStrictEqual(after.id, message.id);
		} finally {
			await close_all(sockets);
		}
	});

	test('an unwatch stops the stream', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const socket = await open(fixture);
		try {
			await subscribe(socket, [cord.id]);
			const stopped = parse_or_throw(
				PresenceSetIdsOutput,
				await socket.request('presence_unwatch', { set_ids: [cord.id] }, { timeout_ms: WAIT_MS })
			);
			assert.deepEqual(stopped.set_ids, [cord.id]);
			await send(fixture, fixture, cord.id, table, 'anyone?');
			await settle(socket);
			assert.deepEqual(chat_events(socket), []);
		} finally {
			await socket.close();
		}
	});

	test("an open chat space catches up on what it missed, then shows another member's message as it's written", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const socket = await open(bea);
		try {
			await send(fixture, ada, cord.id, table, 'before');
			const chat = new CordChatState({
				api: socket_chat_api(socket),
				cord_id: cord.id,
				space_id: table as Uuid
			});
			const bodies = (): Array<string> =>
				chat.entries.map((e) => (e.kind === 'message' ? e.body : e.kind));
			// the page is read before the cord is subscribed, so what's written
			// in between reaches neither: the catch-up after the subscribe reads it
			await chat.fetch();
			await send(fixture, ada, cord.id, table, 'between');

			const subscriptions = new CordSubscriptionsState({
				rpc: socket_subscriptions_rpc(socket),
				get_cord_ids: () => [cord.id]
			});
			subscriptions.listen('cord_chat_event', table as Uuid, (params) => chat.receive(params));
			subscriptions.sync();
			await until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscribe');
			chat.set_subscribed(subscriptions.subscribed_since(cord.id));
			await until(() => bodies().includes('between'), 'the catch-up');

			const live = await send(fixture, ada, cord.id, table, 'live');
			// the test plays the RPC client's routing: the frame to the subscriptions
			const frame = await socket.wait_for(
				is_notification_with<CordChatEventParams>(
					'cord_chat_event',
					(p) => p.message.id === live.id
				),
				WAIT_MS
			);
			subscriptions.receive_space_event(
				'cord_chat_event',
				parse_or_throw(CordChatEventParams, frame.params)
			);
			assert.deepEqual(bodies(), ['before', 'between', 'live']);
			assert.deepEqual(
				chat.messages.map((e) => e.message.seq),
				[1, 2, 3]
			);
		} finally {
			await socket.close();
		}
	});

	test('an edit and a delete made while the socket was down reach an open chat space once it reconnects', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = (await create_chat(fixture, cord.id, 'the table')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const tab = new SocketTab(
			{ receive: () => {}, sync_connection: () => follow_connection() },
			{ wait_ms: WAIT_MS }
		);
		const subscriptions = new CordSubscriptionsState({
			rpc: create_presence_rpc(tab),
			get_cord_ids: () => [cord.id]
		});
		const follow_connection = (): void => subscriptions.client.sync_connection();
		const chat = new CordChatState({
			api: {
				cord_chat_message_list: (input: unknown) => tab.request('cord_chat_message_list', input)
			} as unknown as ThrowingApi<FrontendActionsApi>,
			cord_id: cord.id,
			space_id: table
		});
		const sockets = [await open(bea)];
		try {
			const slip = await send(fixture, ada, cord.id, table, 'a slip');
			const plan = await send(fixture, ada, cord.id, table, 'at noon');
			tab.connect(sockets[0]!);
			subscriptions.sync();
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscribe');
			chat.set_subscribed(subscriptions.subscribed_since(cord.id));
			await chat.fetch();
			const bodies = (): Array<string> => chat.messages.map((e) => e.body);
			assert.deepEqual(bodies(), ['a slip', 'at noon']);

			await tab.drop();
			chat.set_subscribed(subscriptions.subscribed_since(cord.id));
			const target_ids = { cord_id: cord.id, space_id: table };
			expect_output(
				await call(fixture, ada, 'cord_chat_message_delete', {
					...target_ids,
					message_id: slip.id
				}),
				CordChatMessageDeleteOutput
			);
			expect_output(
				await call(fixture, ada, 'cord_chat_message_update', {
					...target_ids,
					message_id: plan.id,
					body: 'at one'
				}),
				CordChatMessageUpdateOutput
			);
			sockets.push(await open(bea));
			tab.connect(sockets[1]!);
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the resubscribe');
			chat.set_subscribed(subscriptions.subscribed_since(cord.id));
			await tab.until(() => bodies()[1] === 'at one', 'the catch-up');
			assert.deepEqual(bodies(), ['', 'at one']);
			assert.isNotNull(chat.messages[0]!.message.deleted_at);
		} finally {
			chat.dispose();
			await close_all(sockets);
		}
	});

	test('an open chat space shows the latest of an edit and a delete, whatever order their pushes come in', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const socket = await open(bea);
		try {
			assert.deepEqual(await subscribe(socket, [cord.id]), [cord.id]);
			const first = await send(fixture, ada, cord.id, table, 'a first try');
			const own = await send(fixture, bea, cord.id, table, 'mine');
			const bea_actor = own.author_id;
			const chat = new CordChatState({
				api: socket_chat_api(socket),
				cord_id: cord.id,
				space_id: table as Uuid,
				get_self_actor_id: () => bea_actor
			});
			await chat.fetch();
			const entry = (id: string) => chat.messages.find((e) => e.message.id === id);

			// another's edit, then the keeper's delete of it, over HTTP
			const target = { cord_id: cord.id, space_id: table, message_id: first.id };
			expect_output(
				await call(fixture, ada, 'cord_chat_message_update', { ...target, body: 'a second try' }),
				CordChatMessageUpdateOutput
			);
			const { message: removed } = expect_output(
				await call(fixture, fixture, 'cord_chat_message_delete', target),
				CordChatMessageDeleteOutput
			);
			await socket.wait_for(
				is_notification_with<CordChatEventParams>(
					'cord_chat_event',
					(p) => p.message.id === first.id && p.message.revision === removed.revision
				),
				WAIT_MS
			);
			await settle(socket);
			// the newest first, as a race could bring them: the older never undoes it
			const heard = chat_events(socket)
				.filter((p) => p.message.id === first.id)
				.sort((a, b) => b.message.revision - a.message.revision);
			assert.deepEqual(
				heard.map((p) => p.message.revision),
				[2, 1, 0]
			);
			for (const params of heard) chat.receive(params);
			assert.deepEqual(
				[entry(first.id)?.body, entry(first.id)?.message.deleted_by_author],
				['', false]
			);

			// your own, edited through the state over the socket, then deleted
			assert.isTrue(chat.start_edit(entry(own.id)!.key));
			const saved = chat.save_edit('mine, better');
			assert.ok(saved.ok);
			assert.deepEqual(await saved.settled, { ok: true });
			assert.strictEqual(entry(own.id)?.body, 'mine, better');
			assert.isNotNull(entry(own.id)?.message.edited_at);
			assert.isNull(chat.editing);
			assert.isTrue(await chat.delete_message(entry(own.id)!.key));
			assert.deepEqual([entry(own.id)?.body, entry(own.id)?.message.deleted_by_author], ['', true]);
			// the pushes of your own changes, taken late, leave the newest
			await settle(socket);
			for (const params of chat_events(socket).filter((p) => p.message.id === own.id)) {
				chat.receive(params);
			}
			assert.isNotNull(entry(own.id)?.message.deleted_at);
			assert.deepEqual(
				chat.messages.map((e) => e.message.seq),
				[1, 2]
			);
		} finally {
			await socket.close();
		}
	});

	test("an open chat space shows the newer of two reactions' pushes taken in reverse, and reacts", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_chat(fixture, cord.id, 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const socket = await open(bea);
		try {
			assert.deepEqual(await subscribe(socket, [cord.id]), [cord.id]);
			const message = await send(fixture, ada, cord.id, table, 'any takers?');
			const own = await send(fixture, bea, cord.id, table, 'me');
			const bea_actor = own.author_id!;
			const chat = new CordChatState({
				api: socket_chat_api(socket),
				cord_id: cord.id,
				space_id: table as Uuid,
				get_self_actor_id: () => bea_actor
			});
			await chat.fetch();
			const entry = () => chat.messages.find((e) => e.message.id === message.id);

			// ada reacts twice over HTTP; the pushes are taken newest first
			const target = { cord_id: cord.id, space_id: table, message_id: message.id };
			const [thumbs, heart] = CORD_REACTION_EMOJIS;
			expect_output(
				await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji: thumbs }),
				CordChatReactionOutput
			);
			const second = expect_output(
				await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji: heart }),
				CordChatReactionOutput
			);
			await socket.wait_for(
				is_notification_with<CordChatReactionEventParams>(
					'cord_chat_reaction_event',
					(p) => p.reaction_revision === second.reaction_revision
				),
				WAIT_MS
			);
			await settle(socket);
			const heard = reaction_events(socket)
				.filter((p) => p.message_id === message.id)
				.sort((a, b) => b.reaction_revision - a.reaction_revision);
			assert.strictEqual(heard.length, 2);
			for (const params of heard) chat.receive_reactions(params);
			assert.deepEqual(entry()?.message.reactions, second.reactions);
			assert.deepEqual(
				entry()?.message.reactions.map((r) => r.emoji),
				[thumbs, heart]
			);

			// bea reacts through the state over the socket, then takes it back
			assert.isTrue(await chat.react(entry()!.key, thumbs));
			assert.deepEqual(entry()?.message.reactions[0]?.actor_ids.length, 2);
			assert.isTrue(await chat.react(entry()!.key, thumbs));
			assert.deepEqual(entry()?.message.reactions, second.reactions);
			// the pushes of bea's own, taken late, leave the newest
			await settle(socket);
			for (const params of reaction_events(socket)) chat.receive_reactions(params);
			assert.deepEqual(entry()?.message.reactions, second.reactions);
			assert.strictEqual(entry()?.message.reaction_revision, second.reaction_revision + 2);
		} finally {
			await socket.close();
		}
	});

	test("the counts follow another member's messages as they're pushed, and clear once marked read", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = (await create_chat(fixture, cord.id, 'the table')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const socket = await open(bea);
		try {
			await send(fixture, ada, cord.id, table, 'before');
			const subscriptions = new CordSubscriptionsState({
				rpc: socket_subscriptions_rpc(socket),
				get_cord_ids: () => [cord.id]
			});
			const read = new CordChatReadState({
				api: socket_chat_api(socket),
				get_cord_ids: () => [cord.id],
				get_subscribed: () => subscriptions.subscribed,
				visibility: { visible: true },
				get_self_actor_id: () => bea.actor.id
			});
			subscriptions.listen_all_spaces('cord_chat_event', (p) => read.receive_chat_event(p));
			subscriptions.sync();
			await until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscribe');
			read.sync();
			await until(() => read.unread(table) === 1, 'the counts');

			// pushed: ada's counts, naming bea a mention too; bea's own doesn't
			for (const [caller, body] of [
				[ada, '@bea one'],
				[bea, 'mine']
			] as const) {
				const written = await send(fixture, caller, cord.id, table, body);
				const frame = await socket.wait_for(
					is_notification_with<CordChatEventParams>(
						'cord_chat_event',
						(p) => p.message.id === written.id
					),
					WAIT_MS
				);
				subscriptions.receive_space_event(
					'cord_chat_event',
					parse_or_throw(CordChatEventParams, frame.params)
				);
			}
			assert.deepEqual(read.get(table), {
				cord_id: cord.id,
				space_id: table,
				last_seq: 3,
				read_seq: 0,
				unread: 2,
				mentions: 1
			});
			assert.ok(read.cord_has_unread(cord.id));
			assert.ok(read.cord_has_mention(cord.id));

			read.mark_read(cord.id, table, 3);
			await until(() => read.read_seq(table) === 3, 'the mark');
			assert.strictEqual(read.unread(table), 0);
			assert.strictEqual(read.mentions(table), 0);
			assert.ok(!read.cord_has_unread(cord.id));
		} finally {
			await socket.close();
		}
	});
	test("a space closed to a member leaves their spaces and counts live, their open space's catch-up stops, and the cord stays", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, bea);
		const snug = expect_output(
			await call(fixture, fixture, 'cord_space_create', {
				cord_id: cord.id,
				kind: 'chat',
				name: 'the snug',
				restricted: true,
				actor_ids: [bea.actor.id]
			}),
			CordSpaceCreateOutput
		).space.id;
		const table = (await create_chat(fixture, cord.id, 'the table')) as Uuid;
		await send(fixture, fixture, cord.id, snug, 'in the snug');
		const socket = await open(bea);
		try {
			let list_reads = 0;
			const api = {
				...socket_chat_api(socket),
				// a refusal thrown as the RPC client throws it, its `data.reason` kept
				cord_chat_message_list: (input: unknown) => {
					list_reads++;
					return request_rpc(socket, 'cord_chat_message_list', input);
				},
				cord_space_list: (input: unknown) => request_rpc(socket, 'cord_space_list', input)
			} as unknown as ThrowingApi<FrontendActionsApi>;
			const spaces = new CordSpacesState({ api, mounts: CORD_KIND_MOUNTS_ALL });
			const subscriptions = new CordSubscriptionsState({
				rpc: socket_subscriptions_rpc(socket),
				get_cord_ids: () => [cord.id],
				on_spaces_changed: ({ cord_id }) => {
					void spaces.reload(cord_id);
					read.reload(cord_id);
				}
			});
			const read = new CordChatReadState({
				api,
				get_cord_ids: () => [cord.id],
				get_subscribed: () => subscriptions.subscribed,
				visibility: { visible: true },
				get_self_actor_id: () => bea.actor.id
			});
			subscriptions.listen_all_spaces('cord_chat_event', (p) => read.receive_chat_event(p));
			const gone = { count: 0 };
			const chat = new CordChatState({
				api,
				cord_id: cord.id,
				space_id: snug,
				on_space_gone: () => gone.count++
			});
			await spaces.fetch(cord.id);
			assert.deepEqual(
				spaces.spaces.map((s) => [s.name, s.restricted]),
				[
					['the snug', true],
					['the table', false]
				]
			);
			subscriptions.sync();
			await until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscribe');
			const since = subscriptions.subscribed_since(cord.id);
			read.sync();
			await until(() => read.get(snug) !== undefined, 'the counts');
			await chat.fetch();
			chat.set_subscribed(since);
			assert.deepEqual(
				chat.messages.map((e) => e.body),
				['in the snug']
			);

			// the keeper takes bea off the snug's list: the push names only the
			// cord, and the test plays the RPC client's routing
			await call(fixture, fixture, 'cord_space_member_remove', {
				cord_id: cord.id,
				space_id: snug,
				actor_ids: [bea.actor.id]
			});
			const frame = await socket.wait_for(
				is_notification_with<CordSpacesChangedParams>('cord_spaces_changed', () => true),
				WAIT_MS
			);
			subscriptions.receive_spaces_changed(parse_or_throw(CordSpacesChangedParams, frame.params));
			await until(() => !spaces.get_space(cord.id, snug), 'the spaces reload');
			assert.deepEqual(
				spaces.spaces.map((s) => s.id),
				[table]
			);
			await until(() => read.get(snug) === undefined, 'the counts reload');
			assert.isDefined(read.get(table));
			assert.strictEqual(subscriptions.subscribed_since(cord.id), since, 'the cord stays');
			assert.isFalse(socket.messages.some(is_notification('presence_watch_ended')));

			// a reconnect's catch-up for the open snug is refused, and stops
			chat.set_subscribed((since ?? 0) + 1);
			await until(() => gone.count > 0, 'the catch-up to stop');
			assert.strictEqual(gone.count, 1);
			const before = list_reads;
			chat.set_subscribed((since ?? 0) + 2);
			await settle(socket);
			assert.strictEqual(list_reads, before, 'nothing more read');
		} finally {
			await socket.close();
		}
	});
});
