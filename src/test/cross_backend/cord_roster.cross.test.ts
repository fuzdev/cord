import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { is_notification } from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import type { WsTransportClient } from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import {
	PresenceHoldLostParams,
	PresenceJoinedParams,
	PresenceLeftParams,
	PresenceSetIdsOutput,
	PresenceWatchOutput
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';

import {
	CordInviteAcceptOutput,
	CordPresenceChangedParams,
	CordPresenceGetOutput,
	CordPresenceSetOutput
} from '#lib/cord_action_specs.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import {
	CordSubscriptionsState,
	create_cord_subscription_handlers,
	type CordSubscriptionsRpc
} from '#lib/ui/cord_subscriptions_state.svelte.ts';
import { CordRosterState, create_cord_roster_handlers } from '#lib/ui/cord_roster_state.svelte.ts';
import { CordPresenceState } from '#lib/ui/cord_presence_state.svelte.ts';
import { merge_frontend_action_handlers } from '#lib/ui/rpc.ts';
import {
	assert_refused,
	call,
	create_cord,
	mint,
	setup_test,
	type Fixture
} from './cord_cross_helpers.ts';

/**
 * A cord's online roster end to end against a spawned `testing_cordd`:
 * nobody is shown until they turn it on, so a hold holds nothing and a
 * watch answers an empty snapshot; turning it on tells the member's own
 * subscribed sockets `cord_presence_changed` and no one else's, a hold then
 * shows the member, every socket watching the cord sees them come
 * (`presence_joined`, the actor alone), and a later watch answers them in
 * its snapshot; an override off hides the member in that cord alone,
 * withdrawing the hold (`presence_hold_lost`, `withdrawn`, and to the
 * others `presence_left`, never why) while the socket keeps hearing the
 * cord; a set naming a cord the caller isn't in is masked as missing; a
 * release ends the socket's own hold while another tab keeps the member
 * present; and a removal ends the holds with the subscription. The client's
 * states, driven over real sockets, follow it: a member's tab subscribes,
 * holds once shown, two of ada's tabs are one member present to everyone,
 * a hidden member leaves every roster, and nothing holds again on its own.
 * Each test starts from a fresh keeper and no cords (`_testing_reset`, which
 * drops every hold and watch too).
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

/** Open `account`'s session socket, admitted, so pushes reach it. */
const open = (account: Fixture | TestAccount): Promise<WsTransportClient> =>
	open_session_ws(target, account, { admitted: true, default_timeout_ms: WAIT_MS });

/** Watch `cord_ids`' sets from `socket`, answering the whole output. */
const subscribe = async (
	socket: WsTransportClient,
	cord_ids: Array<string>
): Promise<PresenceWatchOutput> =>
	parse_or_throw(
		PresenceWatchOutput,
		await socket.request(`watch_${++next_id}`, 'presence_watch', { set_ids: cord_ids }, WAIT_MS)
	);

/** Hold `cord_ids`' sets from `socket`, answering the cords held. */
const hold = async (socket: WsTransportClient, cord_ids: Array<string>): Promise<Array<string>> =>
	parse_or_throw(
		PresenceSetIdsOutput,
		await socket.request(`hold_${++next_id}`, 'presence_hold', { set_ids: cord_ids }, WAIT_MS)
	).set_ids;

/** Release `cord_ids`' sets on `socket`, answering the cords released. */
const release = async (
	socket: WsTransportClient,
	cord_ids: Array<string>
): Promise<Array<string>> =>
	parse_or_throw(
		PresenceSetIdsOutput,
		await socket.request(`release_${++next_id}`, 'presence_release', { set_ids: cord_ids }, WAIT_MS)
	).set_ids;

/** Set `caller`'s presence, answering the setting. */
const presence_set = async (
	fixture: Fixture,
	caller: Fixture | TestAccount,
	params: unknown
): Promise<CordPresenceSetOutput> =>
	expect_output(await call(fixture, caller, 'cord_presence_set', params), CordPresenceSetOutput);

/**
 * A round trip on `socket` (a release of a cord it never named), so every
 * frame the server queued for it before is in its `messages` when this
 * returns: a socket's frames arrive in order.
 */
const settle = async (socket: WsTransportClient): Promise<void> => {
	await release(socket, [crypto.randomUUID()]);
};

/** The params of each frame `socket` has heard with `method`. */
const heard = (socket: WsTransportClient, method: string): Array<unknown> =>
	socket.messages
		.filter(is_notification(method))
		.map((frame) => (frame as { params: unknown }).params);

/** Close every socket, ignoring the ones already closed. */
const close_all = async (sockets: Array<WsTransportClient>): Promise<void> => {
	await Promise.all(sockets.map((socket) => socket.close()));
};

/** Wait until `done` holds, polling, failing after `WAIT_MS`. */
const until = async (done: () => boolean, what: string): Promise<void> => {
	const end = Date.now() + WAIT_MS;
	while (!done()) {
		if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

/** One tab's client states over `socket`, with the pushes it has heard handed to them by `pump`. */
const create_tab = (socket: WsTransportClient, cord_ids: Array<string>) => {
	const joins: Array<Array<string>> = [];
	const request = async (method: string, params: unknown): Promise<unknown> =>
		socket.request(`${method}_${++next_id}`, method, params, WAIT_MS);
	const rpc: CordSubscriptionsRpc = {
		connection: socket,
		presence_watch: async (ids) => ({
			ok: true,
			value: parse_or_throw(PresenceWatchOutput, await request('presence_watch', { set_ids: ids }))
		}),
		presence_unwatch: async (ids) => ({
			ok: true,
			value: parse_or_throw(
				PresenceSetIdsOutput,
				await request('presence_unwatch', { set_ids: ids })
			)
		}),
		presence_hold: async (ids) => {
			joins.push(ids);
			return {
				ok: true,
				value: parse_or_throw(
					PresenceSetIdsOutput,
					await request('presence_hold', { set_ids: ids })
				)
			};
		}
	};
	const roster = new CordRosterState();
	const subscriptions = new CordSubscriptionsState({
		rpc,
		get_cord_ids: () => cord_ids as Array<Uuid>,
		on_subscribed: ({ snapshots }) => roster.receive_snapshots(snapshots),
		on_released: (ids) => roster.release(ids),
		on_cleared: () => roster.clear()
	});
	const presence = new CordPresenceState({
		api: {
			cord_presence_get: (input: unknown) => request('cord_presence_get', input),
			cord_presence_set: (input: unknown) => request('cord_presence_set', input)
		} as unknown as ThrowingApi<FrontendActionsApi>
	});
	// the RPC client's routing, as the root layout merges it
	const handlers = merge_frontend_action_handlers(
		create_cord_subscription_handlers(subscriptions),
		create_cord_roster_handlers(roster, (cord_id) => subscriptions.holds(cord_id))
	) as Record<string, { receive?: (event: unknown) => unknown } | undefined>;
	let pumped = 0;
	/** Hand every push heard since the last pump to its handler. */
	const pump = (): void => {
		for (; pumped < socket.messages.length; pumped++) {
			const frame = socket.messages[pumped] as { id?: unknown; method?: string; params?: unknown };
			if (frame.id !== undefined || !frame.method) continue;
			void handlers[frame.method]?.receive?.({ data: { input: frame.params } });
		}
	};
	return { subscriptions, roster, presence, joins, pump };
};

describe("a cord's online roster over the WebSocket", () => {
	test('nobody is shown until they turn it on', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		assert.deepEqual(
			expect_output(await call(fixture, ada, 'cord_presence_get', {}), CordPresenceGetOutput),
			{ visible: false, cords: [] }
		);
		const socket = await open(ada);
		try {
			const subscribed = await subscribe(socket, [cord.id]);
			assert.deepEqual(
				subscribed.snapshots.map((snapshot) => snapshot.set_id),
				[cord.id]
			);
			assert.deepEqual(subscribed.snapshots[0]!.members, []);
			assert.deepEqual(await hold(socket, [cord.id]), []);
		} finally {
			await socket.close();
		}
	});

	test('turning it on tells only the member, whom everyone subscribed then sees come and go', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			await subscribe(ada_socket, [cord.id]);
			await subscribe(bea_socket, [cord.id]);

			assert.deepEqual(await presence_set(fixture, ada, { visible: true }), {
				visible: true,
				cords: []
			});
			await settle(ada_socket);
			await settle(bea_socket);
			assert.deepEqual(
				heard(ada_socket, 'cord_presence_changed').map((p) =>
					parse_or_throw(CordPresenceChangedParams, p)
				),
				[{ cord_id: cord.id }]
			);
			assert.deepEqual(heard(bea_socket, 'cord_presence_changed'), [], 'only the member hears it');

			assert.deepEqual(await hold(ada_socket, [cord.id, crypto.randomUUID()]), [cord.id]);
			await settle(bea_socket);
			const joined = heard(bea_socket, 'presence_joined').map((p) =>
				parse_or_throw(PresenceJoinedParams, p)
			);
			assert.strictEqual(joined.length, 1);
			assert.strictEqual(joined[0]!.set_id, cord.id);
			assert.deepEqual(
				joined[0]!.member,
				{ actor_id: ada.actor.id },
				'the member alone, nothing but online'
			);

			// a socket subscribing later has the roster from the start
			const late = await open(bea);
			sockets.push(late);
			const { snapshots } = await subscribe(late, [cord.id]);
			assert.deepEqual(
				snapshots[0]!.members.map((m) => m.actor_id),
				[ada.actor.id]
			);

			// an override off hides ada here alone: the hold ends, the stream stays
			assert.deepEqual(
				await presence_set(fixture, ada, { cords: [{ cord_id: cord.id, visible: false }] }),
				{ visible: true, cords: [{ cord_id: cord.id, visible: false }] }
			);
			await settle(ada_socket);
			await settle(bea_socket);
			const lost = heard(ada_socket, 'presence_hold_lost').map((p) =>
				parse_or_throw(PresenceHoldLostParams, p)
			);
			assert.deepEqual(lost, [{ set_id: cord.id, actor_id: ada.actor.id, reason: 'withdrawn' }]);
			assert.deepEqual(heard(ada_socket, 'presence_watch_ended'), [], 'the subscription stays');
			const left = heard(bea_socket, 'presence_left');
			assert.deepEqual(
				left.map((p) => parse_or_throw(PresenceLeftParams, p).actor_id),
				[ada.actor.id]
			);
			assert.notProperty(left[0], 'reason', 'the others never learn why');
			assert.deepEqual(await hold(ada_socket, [cord.id]), [], 'hidden now');
			// the cord still reaches ada's socket
			await call(fixture, fixture, 'cord_space_create', {
				cord_id: cord.id,
				kind: 'chat',
				name: 'the table'
			});
			await settle(ada_socket);
			assert.strictEqual(heard(ada_socket, 'cord_spaces_changed').length, 1);
		} finally {
			await close_all(sockets);
		}
	});

	test("a set naming a cord the caller isn't in is masked, writing nothing", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		assert_refused(
			await call(fixture, ada, 'cord_presence_set', {
				visible: true,
				cords: [{ cord_id: cord.id, visible: true }]
			}),
			'cord_not_found'
		);
		assert.deepEqual(
			expect_output(await call(fixture, ada, 'cord_presence_get', {}), CordPresenceGetOutput),
			{ visible: false, cords: [] }
		);
	});

	test("a release ends the socket's own hold, and a removal ends the holds with the subscription", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		await presence_set(fixture, ada, { visible: true });
		const sockets = [await open(ada), await open(ada), await open(fixture)];
		const [first, second, keeper] = sockets as [
			WsTransportClient,
			WsTransportClient,
			WsTransportClient
		];
		try {
			await subscribe(keeper, [cord.id]);
			assert.deepEqual(await hold(first, [cord.id]), [cord.id]);
			assert.deepEqual(await hold(second, [cord.id]), [cord.id]);
			assert.deepEqual(await release(first, [cord.id]), [cord.id]);
			assert.deepEqual(await release(first, [cord.id]), [], 'nothing left to end');
			await settle(keeper);
			assert.strictEqual(heard(keeper, 'presence_joined').length, 1, 'two tabs, one member');
			assert.deepEqual(heard(keeper, 'presence_left'), [], 'the other tab keeps ada present');
			const { snapshots } = await subscribe(keeper, [cord.id]);
			assert.deepEqual(
				snapshots[0]!.members.map((m) => m.actor_id),
				[ada.actor.id],
				"the other tab's hold stays"
			);

			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: ada.actor.id
			});
			await settle(second);
			const lost = heard(second, 'presence_hold_lost').map((p) =>
				parse_or_throw(PresenceHoldLostParams, p)
			);
			assert.deepEqual(
				lost.map((p) => p.reason),
				['removed']
			);
			const after = await subscribe(keeper, [cord.id]);
			assert.deepEqual(after.snapshots[0]!.members, []);
		} finally {
			await close_all(sockets);
		}
	});
	test("the client's states follow a member shown, one person across tabs, and hidden, never holding again", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		const sockets = [await open(ada), await open(ada), await open(bea)];
		const [ada_first, ada_second, bea_socket] = sockets as [
			WsTransportClient,
			WsTransportClient,
			WsTransportClient
		];
		try {
			const ada_tab = create_tab(ada_first, [cord.id]);
			const ada_other_tab = create_tab(ada_second, [cord.id]);
			const bea_tab = create_tab(bea_socket, [cord.id]);
			const tabs = [ada_tab, ada_other_tab, bea_tab];
			const pump_all = (): void => tabs.forEach((tab) => tab.pump());
			for (const tab of tabs) tab.subscriptions.sync();
			await until(() => {
				pump_all();
				return tabs.every((tab) => tab.joins.length === 1);
			}, 'every tab to subscribe and try its hold');
			assert.deepEqual(bea_tab.roster.online(cord.id), [], 'hidden by default');

			await ada_tab.presence.fetch();
			assert.isFalse(ada_tab.presence.visible);
			assert.isTrue(await ada_tab.presence.set_visible(true));
			const cord_uuid = cord.id;
			const ada_id = ada.actor.id;
			// the push reaches both of ada's tabs, each holding once
			await until(() => {
				pump_all();
				return (
					ada_tab.joins.length === 2 &&
					ada_other_tab.joins.length === 2 &&
					bea_tab.roster.online(cord_uuid)?.length === 1
				);
			}, 'both of ada’s tabs to hold, seen from bea’s');
			assert.strictEqual(ada_tab.joins.length, 2);
			assert.strictEqual(ada_other_tab.joins.length, 2);
			await settle(bea_socket);
			assert.strictEqual(heard(bea_socket, 'presence_joined').length, 1, 'two tabs, one member');
			assert.deepEqual(bea_tab.roster.online(cord_uuid), [ada_id], 'two tabs, one person');
			assert.deepEqual(ada_tab.roster.online(cord_uuid), [ada_id], 'ada sees herself');

			// ada hides herself here: both holds end, the cord stays, nothing holds again
			assert.isTrue(await ada_tab.presence.set_cord(cord_uuid, false));
			assert.isFalse(ada_tab.presence.shown_in(cord_uuid));
			await until(() => {
				pump_all();
				return (
					bea_tab.roster.online(cord_uuid)?.length === 0 &&
					ada_tab.roster.online(cord_uuid)?.length === 0
				);
			}, 'ada to leave every roster');
			await settle(ada_first);
			await settle(ada_second);
			pump_all();
			assert.strictEqual(
				heard(ada_first, 'presence_hold_lost').length,
				1,
				'this tab’s hold is lost'
			);
			assert.strictEqual(heard(ada_second, 'presence_hold_lost').length, 1);
			assert.strictEqual(ada_tab.joins.length, 2, 'a lost hold holds nothing again');
			assert.strictEqual(ada_other_tab.joins.length, 2);
			assert.isNotNull(ada_tab.subscriptions.subscribed_since(cord_uuid), 'the cord stays');

			// following the flag again shows her, and the push holds from her tabs again
			assert.isTrue(await ada_tab.presence.set_cord(cord_uuid, null));
			await until(() => {
				pump_all();
				return bea_tab.roster.online(cord_uuid)?.length === 1;
			}, 'ada back on bea’s roster');
		} finally {
			await close_all(sockets);
		}
	});
});
