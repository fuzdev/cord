import { afterEach, assert, describe, test, vi } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { jsonrpc_error_messages } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import {
	ERROR_PRESENCE_HOLD_LIMIT,
	ERROR_PRESENCE_WATCH_LIMIT,
	type PresenceAdmitInput,
	type PresenceEndInput,
	type PresenceSetIdsOutput,
	type PresenceSnapshot,
	type PresenceWatchOutput
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { create_presence_rpc, type PresenceRpc } from '@fuzdev/fuz_app/actions/presence_rpc.ts';
import { merge_frontend_action_handlers } from '@fuzdev/fuz_app/actions/frontend_rpc_client.ts';
import { RoomClient } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import {
	create_room_rpc,
	to_room_notification_handlers
} from '@fuzdev/fuz_app/actions/room_rpc.ts';
import type { WsRpcResult } from '@fuzdev/fuz_app/actions/ws_request_rpc.ts';

import {
	CordSubscriptionsState,
	create_cord_subscription_handlers
} from '#lib/ui/cord_subscriptions_state.svelte.ts';
import { CordSocket } from '#lib/ui/cord_socket.svelte.ts';
import { create_cord_rpc } from '#lib/ui/rpc.ts';
import {
	CORD_KIND_MOUNTS_ALL,
	CORD_SUBSCRIPTION_MAX,
	type CordChatEventParams,
	type CordChatReactionEventParams,
	type CordForumEventParams,
	type CordChatMessageJson
} from '#lib/cord_action_specs.ts';

import { create_chat_message, create_forum_thread, create_opening_post } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';
import { install_socket_clients, type SocketClients } from './socket_clients.ts';

// fuz_app's client opens no socket off the browser (`esm-env`'s `BROWSER`, no seam)
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const MILL = 'c0000000-0000-4000-8000-000000000003' as Uuid;
const HEARTH = '10000000-0000-4000-8000-000000000001' as Uuid;
const YARD = '10000000-0000-4000-8000-000000000002' as Uuid;

/** A watch's answer for `cord_ids`, each cord's snapshot empty unless `snapshots` names it. */
const watched = (
	cord_ids: ReadonlyArray<string>,
	snapshots: Array<PresenceSnapshot> = []
): PresenceWatchOutput => ({
	snapshots: cord_ids.map(
		(set_id) =>
			snapshots.find((snapshot) => snapshot.set_id === set_id) ?? { set_id, seq: 0, members: [] }
	)
});

/**
 * The presence verbs, each answered at once as the server answers a member
 * of every cord named, unless the test says otherwise; every call recorded
 * as `method: ids`.
 */
class FakePresenceRpc implements PresenceRpc {
	connection: object | null = {};
	readonly calls: Array<string> = [];
	/** How the next watch answers. */
	watch_answer: (set_ids: ReadonlyArray<string>) => WsRpcResult<PresenceWatchOutput> = (
		set_ids
	) => ({ ok: true, value: watched(set_ids) });
	/** How the next hold answers. */
	hold_answer: (set_ids: ReadonlyArray<string>) => WsRpcResult<PresenceSetIdsOutput> = (
		set_ids
	) => ({ ok: true, value: { set_ids: [...set_ids] } });

	presence_watch = (input: PresenceAdmitInput) => {
		this.#record('presence_watch', input.set_ids);
		return Promise.resolve(this.watch_answer(input.set_ids));
	};
	presence_hold = (input: PresenceAdmitInput) => {
		this.#record('presence_hold', input.set_ids);
		return Promise.resolve(this.hold_answer(input.set_ids));
	};
	presence_unwatch = (input: PresenceEndInput) => this.#end('presence_unwatch', input.set_ids);
	presence_release = (input: PresenceEndInput) => this.#end('presence_release', input.set_ids);

	#end(method: string, set_ids: ReadonlyArray<string>) {
		this.#record(method, set_ids);
		return Promise.resolve({ ok: true as const, value: { set_ids: [...set_ids] } });
	}

	#record(method: string, set_ids: ReadonlyArray<string>): void {
		this.calls.push(`${method}: ${set_ids.join(',')}`);
	}
}

/**
 * A `FakePresenceRpc` holding the connection's watches and holds and
 * refusing a batch whole past `CORD_SUBSCRIPTION_MAX`, as the server does;
 * a new connection starts empty.
 */
class CappedPresenceRpc extends FakePresenceRpc {
	readonly watches: Set<string> = new Set();
	readonly holds: Set<string> = new Set();

	constructor() {
		super();
		this.watch_answer = (set_ids) => {
			if (!this.#admit(this.watches, set_ids)) {
				return {
					ok: false,
					error: jsonrpc_error_messages.conflict('too many watches', {
						reason: ERROR_PRESENCE_WATCH_LIMIT
					})
				};
			}
			return { ok: true, value: watched(set_ids) };
		};
		this.hold_answer = (set_ids) => {
			if (!this.#admit(this.holds, set_ids)) {
				return {
					ok: false,
					error: jsonrpc_error_messages.conflict('too many holds', {
						reason: ERROR_PRESENCE_HOLD_LIMIT
					})
				};
			}
			return { ok: true, value: { set_ids: [...set_ids] } };
		};
	}

	/** Open a new connection, which holds nothing yet. */
	reconnect(): void {
		this.connection = {};
		this.watches.clear();
		this.holds.clear();
	}

	#admit(taken: Set<string>, set_ids: ReadonlyArray<string>): boolean {
		const fresh = new Set(set_ids.filter((id) => !taken.has(id)));
		if (taken.size + fresh.size > CORD_SUBSCRIPTION_MAX) return false;
		for (const id of fresh) taken.add(id);
		return true;
	}
}

/** Lets the client's runner and its answers' continuations run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A state over a fake rpc and a rail the test changes; a cord ended leaves
 * the rail. The socket is down until `connect`, so the first connection takes
 * the whole rail at once.
 */
const create = (cord_ids: Array<Uuid> = [PORCH, BARN]) => {
	const rpc = new FakePresenceRpc();
	rpc.connection = null;
	const timers = new FakeTimers();
	const rail = { cord_ids };
	const ended: Array<Uuid> = [];
	const subscriptions = new CordSubscriptionsState({
		rpc,
		get_cord_ids: () => rail.cord_ids,
		on_ended: (cord_id) => {
			ended.push(cord_id);
			rail.cord_ids = rail.cord_ids.filter((id) => id !== cord_id);
		},
		timers
	});
	/** Open a new connection, which the client follows. */
	const connect = async (): Promise<void> => {
		rpc.connection = {};
		subscriptions.client.sync_connection();
		await settle();
	};
	return { rpc, timers, rail, ended, subscriptions, connect };
};

const message = (seq: number, space_id: Uuid = HEARTH): CordChatMessageJson =>
	create_chat_message(seq, { space_id, author_id: ADA });

/** A push of the message at `seq` of `space_id`. */
const chat_event = (seq: number, space_id: Uuid = HEARTH): CordChatEventParams => ({
	cord_id: PORCH,
	space_id,
	message: message(seq, space_id)
});

/** A push of the reactions on HEARTH's message at `seq`, as of `reaction_revision`. */
const reaction_event = (seq: number, reaction_revision: number): CordChatReactionEventParams => ({
	cord_id: PORCH,
	space_id: HEARTH,
	message_id: message(seq).id,
	seq,
	reaction_revision,
	reactions: []
});

/** A push of the post at `seq`, the opening post of a thread of its own, in `space_id`. */
const forum_event = (seq: number, space_id: Uuid = HEARTH): CordForumEventParams => {
	const thread = create_forum_thread(seq, { space_id, author_id: ADA });
	return { cord_id: PORCH, space_id, thread, post: create_opening_post(thread) };
};

describe('CordSubscriptionsState', () => {
	test('a connection holds and watches the whole rail, each in one call', async () => {
		const { rpc, subscriptions, connect } = create();
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.calls, [], 'nothing goes out while the socket is down');
		await connect();
		assert.deepEqual(rpc.calls, [
			`presence_hold: ${PORCH},${BARN}`,
			`presence_watch: ${PORCH},${BARN}`
		]);
		const since = subscriptions.subscribed_since(PORCH);
		assert.isNotNull(since);
		assert.strictEqual(subscriptions.subscribed_since(BARN), since, 'one answer, one token');
		assert.deepEqual([...subscriptions.subscribed.keys()], [PORCH, BARN]);
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 2, 'nothing more to send');
	});

	test('a cord the rail loses is unwatched, released, and forgotten; one it gains is watched and held', async () => {
		const { rpc, rail, subscriptions, connect } = create();
		subscriptions.sync();
		await connect();
		rail.cord_ids = [PORCH, MILL];
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.calls.slice(2), [
			`presence_unwatch: ${BARN}`,
			`presence_release: ${BARN}`,
			`presence_hold: ${MILL}`,
			`presence_watch: ${MILL}`
		]);
		assert.isFalse(subscriptions.client.sets.has(BARN), 'forgotten');
		assert.deepEqual([...subscriptions.subscribed.keys()], [PORCH, MILL]);
		assert.isTrue(
			subscriptions.subscribed_since(MILL)! > subscriptions.subscribed_since(PORCH)!,
			'a later subscription, a later token'
		);
	});

	test('a cord the answer leaves out isn’t heard or asked again, and stays in the rail', async () => {
		const { rpc, ended, subscriptions, connect } = create();
		rpc.watch_answer = () => ({ ok: true, value: watched([PORCH]) });
		subscriptions.sync();
		await connect();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		assert.isNull(subscriptions.subscribed_since(BARN));
		assert.isFalse(subscriptions.hears(BARN));
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 2, 'not asked again on this connection');
		assert.deepEqual(ended, [], 'the rail is the cord page’s to correct');
	});

	test('presence_watch_ended ends a cord, lets its hold go, and drops it from the rail; another set’s is ignored', async () => {
		const { rpc, rail, ended, subscriptions, connect } = create();
		subscriptions.sync();
		await connect();
		subscriptions.client.receive('presence_watch_ended', { set_id: YARD, reason: 'removed' });
		assert.deepEqual(ended, []);
		subscriptions.client.receive('presence_watch_ended', { set_id: BARN, reason: 'removed' });
		assert.deepEqual(ended, [BARN]);
		assert.deepEqual(rail.cord_ids, [PORCH]);
		assert.isNull(subscriptions.subscribed_since(BARN));
		assert.isFalse(subscriptions.hears(BARN));
		subscriptions.sync();
		await settle();
		assert.deepEqual(
			rpc.calls.slice(2),
			[`presence_release: ${BARN}`],
			'no unwatch for a watch the server ended'
		);
		assert.isFalse(subscriptions.client.sets.has(BARN), 'forgotten');
	});

	test('a cord whose watch ended isn’t watched again until the rail lets go of it and gains it back', async () => {
		const rpc = new FakePresenceRpc();
		const rail = { cord_ids: [PORCH] };
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail.cord_ids,
			timers: new FakeTimers()
		});
		subscriptions.sync();
		await settle();
		subscriptions.client.receive('presence_watch_ended', { set_id: PORCH, reason: 'removed' });
		rpc.connection = {};
		subscriptions.client.sync_connection();
		subscriptions.sync();
		await settle();
		assert.deepEqual(
			rpc.calls.slice(2),
			[`presence_release: ${PORCH}`],
			'not on a new connection either'
		);
		rail.cord_ids = [];
		subscriptions.sync();
		rail.cord_ids = [PORCH];
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.calls.slice(3), [`presence_watch: ${PORCH}`, `presence_hold: ${PORCH}`]);
	});

	test('cord_presence_changed holds a heard cord again, and only a heard one', async () => {
		const { rpc, subscriptions, connect } = create([PORCH]);
		rpc.hold_answer = () => ({ ok: true, value: { set_ids: [] } });
		subscriptions.sync();
		await connect();
		assert.deepEqual(rpc.calls, [`presence_hold: ${PORCH}`, `presence_watch: ${PORCH}`]);
		assert.isTrue(subscriptions.client.set(PORCH).hold_denied, 'hidden: the server held nothing');
		rpc.hold_answer = (set_ids) => ({ ok: true, value: { set_ids: [...set_ids] } });
		subscriptions.receive_presence_changed({ cord_id: PORCH });
		await settle();
		assert.deepEqual(rpc.calls.slice(2), [`presence_hold: ${PORCH}`]);
		assert.isTrue(subscriptions.client.set(PORCH).held);
		subscriptions.receive_presence_changed({ cord_id: MILL });
		await settle();
		assert.strictEqual(rpc.calls.length, 3, 'a cord the tab doesn’t hear is ignored');
		assert.isFalse(subscriptions.client.sets.has(MILL), 'and makes no set');
	});

	test('a lost hold holds nothing again on its connection; the push or the next connection does', async () => {
		const { rpc, subscriptions, connect } = create([PORCH]);
		subscriptions.sync();
		await connect();
		subscriptions.client.receive('presence_hold_lost', {
			set_id: PORCH,
			actor_id: ADA,
			reason: 'withdrawn'
		});
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 2, 'not held again');
		assert.isNotNull(subscriptions.subscribed_since(PORCH), 'and the cord stays');
		subscriptions.receive_presence_changed({ cord_id: PORCH });
		await settle();
		assert.deepEqual(rpc.calls.slice(2), [`presence_hold: ${PORCH}`], 'the push holds');
		subscriptions.client.receive('presence_hold_lost', {
			set_id: PORCH,
			actor_id: ADA,
			reason: 'withdrawn'
		});
		rpc.connection = {};
		subscriptions.client.sync_connection();
		await settle();
		assert.deepEqual(
			rpc.calls.slice(3),
			[`presence_hold: ${PORCH}`, `presence_watch: ${PORCH}`],
			'the next connection holds, and the server decides'
		);
	});

	test('online and is_online read the cord’s set, from its snapshot and the events after it', async () => {
		const { rpc, subscriptions, connect } = create([PORCH]);
		assert.isNull(subscriptions.online(PORCH), 'no roster before the watch answers');
		rpc.watch_answer = (set_ids) => ({
			ok: true,
			value: watched(set_ids, [{ set_id: PORCH, seq: 3, members: [{ actor_id: ADA }] }])
		});
		subscriptions.sync();
		await connect();
		assert.deepEqual(subscriptions.online(PORCH), [ADA]);
		subscriptions.client.receive('presence_joined', {
			set_id: PORCH,
			seq: 4,
			member: { actor_id: BEA }
		});
		subscriptions.client.receive('presence_left', { set_id: PORCH, seq: 3, actor_id: ADA });
		assert.deepEqual(subscriptions.online(PORCH), [ADA, BEA], 'a stale event is dropped');
		subscriptions.client.receive('presence_left', { set_id: PORCH, seq: 5, actor_id: ADA });
		assert.deepEqual(subscriptions.online(PORCH), [BEA]);
		assert.isTrue(subscriptions.is_online(PORCH, BEA));
		assert.isFalse(subscriptions.is_online(PORCH, ADA));
		assert.isFalse(subscriptions.is_online(MILL, BEA));
		assert.isNull(subscriptions.online(MILL));
	});

	test('a rail past the socket’s cap hears its first cords, on an open socket and after a reconnect', async () => {
		const rpc = new CappedPresenceRpc();
		const rail = Array.from(
			{ length: CORD_SUBSCRIPTION_MAX + 1 },
			(_, i) => `c0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` as Uuid
		);
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail,
			timers: new FakeTimers()
		});
		const first = rail.slice(0, CORD_SUBSCRIPTION_MAX);
		const heard = (): Array<Uuid> =>
			rail.filter((id) => subscriptions.subscribed_since(id) !== null);
		subscriptions.sync();
		await settle();
		assert.deepEqual(heard(), first, 'the first cords, watched');
		assert.deepEqual([...rpc.holds], first, 'and held');
		assert.isFalse(
			subscriptions.client.sets.has(rail.at(-1)!),
			'the one past the cap is not wanted'
		);

		rpc.reconnect();
		subscriptions.client.sync_connection();
		await settle();
		assert.deepEqual(heard(), first, 'the same cords again on the next connection');
		assert.deepEqual([...rpc.holds], first);
	});

	test('reset lets every cord go and hears the rail afresh', async () => {
		const { rpc, rail, subscriptions, connect } = create([PORCH]);
		subscriptions.sync();
		await connect();
		rail.cord_ids = [BARN];
		subscriptions.reset();
		await settle();
		assert.deepEqual(rpc.calls.slice(2), [
			`presence_unwatch: ${PORCH}`,
			`presence_release: ${PORCH}`,
			`presence_hold: ${BARN}`,
			`presence_watch: ${BARN}`
		]);
		assert.deepEqual([...subscriptions.subscribed.keys()], [BARN]);
	});

	test('a listener hears its method and its space only, until it stops', () => {
		const { subscriptions } = create();
		subscriptions.sync();
		const heard: Array<string> = [];
		const stop = subscriptions.listen('cord_chat_event', HEARTH, (p) =>
			heard.push(`a ${p.message.seq}`)
		);
		subscriptions.listen('cord_chat_event', HEARTH, (p) => heard.push(`b ${p.message.seq}`));
		subscriptions.listen('cord_chat_event', YARD, (p) => heard.push(`yard ${p.message.seq}`));
		subscriptions.listen('cord_chat_reaction_event', HEARTH, (p) =>
			heard.push(`reactions ${p.seq}@${p.reaction_revision}`)
		);
		subscriptions.listen('cord_forum_event', HEARTH, (p) => heard.push(`post ${p.post?.seq}`));

		subscriptions.receive_space_event('cord_chat_event', chat_event(1));
		assert.deepEqual(heard.splice(0), ['a 1', 'b 1']);
		subscriptions.receive_space_event('cord_chat_reaction_event', reaction_event(1, 4));
		assert.deepEqual(heard.splice(0), ['reactions 1@4']);
		subscriptions.receive_space_event('cord_forum_event', forum_event(2));
		assert.deepEqual(heard.splice(0), ['post 2']);

		stop();
		stop();
		subscriptions.receive_space_event('cord_chat_event', chat_event(3));
		subscriptions.receive_space_event('cord_chat_event', chat_event(4, YARD));
		assert.deepEqual(heard, ['b 3', 'yard 4']);
	});

	test('a listener on every space hears each before the space’s own, whenever it began', () => {
		const { subscriptions } = create();
		subscriptions.sync();
		const heard: Array<string> = [];
		subscriptions.listen('cord_chat_event', HEARTH, (p) => heard.push(`shown ${p.message.seq}`));
		const stop = subscriptions.listen_all_spaces('cord_chat_event', (p) =>
			heard.push(`counted ${p.message.seq}`)
		);
		subscriptions.receive_space_event('cord_chat_event', chat_event(1));
		subscriptions.receive_space_event('cord_chat_event', chat_event(2, YARD));
		assert.deepEqual(heard.splice(0), ['counted 1', 'shown 1', 'counted 2']);
		// its method alone: a reaction is never unread
		subscriptions.receive_space_event('cord_chat_reaction_event', reaction_event(1, 1));
		subscriptions.receive_space_event('cord_forum_event', forum_event(1));
		assert.deepEqual(heard, []);
		stop();
		subscriptions.receive_space_event('cord_chat_event', chat_event(3));
		assert.deepEqual(heard, ['shown 3']);
	});

	test('a listener that throws keeps no other from hearing', () => {
		const { subscriptions } = create();
		subscriptions.sync();
		const heard: Array<string> = [];
		const fail = (who: string) => (): void => {
			heard.push(who);
			throw new Error('a listener fails');
		};
		subscriptions.listen_all_spaces('cord_forum_event', fail('all'));
		subscriptions.listen('cord_forum_event', HEARTH, fail('space'));
		subscriptions.listen('cord_forum_event', HEARTH, (p) => heard.push(`post ${p.post?.seq}`));
		subscriptions.receive_space_event('cord_forum_event', forum_event(1));
		assert.deepEqual(heard, ['all', 'space', 'post 1']);
	});

	test('an event for a cord the tab no longer hears is dropped', async () => {
		const { subscriptions, rail, connect } = create([PORCH]);
		const heard: Array<number> = [];
		subscriptions.listen_all_spaces('cord_chat_event', (p) => heard.push(p.message.seq));
		subscriptions.listen('cord_chat_event', HEARTH, (p) => heard.push(p.message.seq));
		subscriptions.sync();
		await connect();
		subscriptions.receive_space_event('cord_chat_event', chat_event(1));
		assert.deepEqual(heard.splice(0), [1, 1]);
		// let go of by the rail, the server's unwatch still on its way
		rail.cord_ids = [];
		subscriptions.sync();
		subscriptions.receive_space_event('cord_chat_event', chat_event(2));
		assert.deepEqual(heard, []);
	});

	test('cord_spaces_changed reaches `on_spaces_changed` for a cord the tab hears, and never ends its subscription', async () => {
		const changed: Array<Uuid> = [];
		const rpc = new FakePresenceRpc();
		const rail = { cord_ids: [PORCH] };
		const ended: Array<Uuid> = [];
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail.cord_ids,
			on_ended: (cord_id) => ended.push(cord_id),
			on_spaces_changed: ({ cord_id }) => changed.push(cord_id),
			timers: new FakeTimers()
		});
		subscriptions.sync();
		await settle();
		const since = subscriptions.subscribed_since(PORCH);
		assert.isNotNull(since);
		const sent = rpc.calls.length;
		subscriptions.receive_spaces_changed({ cord_id: PORCH });
		subscriptions.receive_spaces_changed({ cord_id: MILL });
		await settle();
		assert.deepEqual(changed, [PORCH], 'a cord the tab doesn’t hear is ignored');
		assert.strictEqual(subscriptions.subscribed_since(PORCH), since, 'still subscribed');
		assert.deepEqual(ended, []);
		assert.deepEqual(rail.cord_ids, [PORCH]);
		assert.strictEqual(rpc.calls.length, sent, 'nothing more sent');
	});

	test('cord_spaces_changed reaches its listeners after `on_spaces_changed`, one throwing or not', async () => {
		const heard: Array<string> = [];
		const subscriptions = new CordSubscriptionsState({
			rpc: new FakePresenceRpc(),
			get_cord_ids: () => [PORCH],
			on_spaces_changed: () => {
				heard.push('root');
				throw Error('the root failed');
			},
			timers: new FakeTimers()
		});
		subscriptions.sync();
		await settle();
		const stop_first = subscriptions.listen_spaces_changed(({ cord_id }) =>
			heard.push(`first ${cord_id}`)
		);
		subscriptions.listen_spaces_changed(() => heard.push('second'));
		subscriptions.receive_spaces_changed({ cord_id: MILL });
		assert.deepEqual(heard, [], 'a cord the tab doesn’t hear is ignored');
		subscriptions.receive_spaces_changed({ cord_id: PORCH });
		assert.deepEqual(heard.splice(0), ['root', `first ${PORCH}`, 'second']);
		stop_first();
		subscriptions.receive_spaces_changed({ cord_id: PORCH });
		assert.deepEqual(heard, ['root', 'second']);
	});

	test('a new subscription after a cord’s first reaches the listeners as what it may have missed, never `on_spaces_changed`', async () => {
		const heard: Array<string> = [];
		const rpc = new FakePresenceRpc();
		rpc.connection = null;
		const rail = { cord_ids: [PORCH, BARN] };
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail.cord_ids,
			on_spaces_changed: ({ cord_id }) => heard.push(`root ${cord_id}`),
			timers: new FakeTimers()
		});
		subscriptions.listen_spaces_changed(({ cord_id }) => heard.push(cord_id));
		const connect = async (): Promise<void> => {
			rpc.connection = {};
			subscriptions.client.sync_connection();
			await settle();
		};
		subscriptions.sync();
		await connect();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		assert.deepEqual(heard, [], 'a first subscription tells no one');

		// the socket drops and comes back: each cord's new subscription is told
		rpc.connection = null;
		subscriptions.client.sync_connection();
		await settle();
		assert.isNull(subscriptions.subscribed_since(PORCH));
		assert.deepEqual(heard, [], 'nor does losing one');
		await connect();
		assert.deepEqual(heard.splice(0).sort(), [BARN, PORCH].sort());

		// a cord the rail lets go of and gains again starts over
		rail.cord_ids = [PORCH];
		subscriptions.sync();
		await settle();
		rail.cord_ids = [PORCH, BARN];
		subscriptions.sync();
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(BARN));
		assert.deepEqual(heard, [], 'watched again, but its first since the rail gained it');
	});
});

describe('over the socket', () => {
	let installed: SocketClients | null = null;
	afterEach(() => {
		installed?.restore();
		installed = null;
	});

	const open_socket = () => {
		installed = install_socket_clients();
		const socket = new CordSocket({
			recheck_session: () => Promise.resolve('valid'),
			get_account_id: () => ADA,
			create_client: installed.create_client,
			browser: true,
			timers: new FakeTimers()
		});
		socket.set_account(ADA);
		return { socket, client: installed.clients[0]! };
	};

	/** Answer the socket's requests as they come, each with `answer(method, params)`, until `count`. */
	const answer_requests = async (
		client: SocketClients['clients'][number],
		answer: (method: string, params: any) => unknown,
		count: number
	): Promise<Array<string>> => {
		const methods: Array<string> = [];
		for (let i = 0; i < count; i++) {
			await settle();
			const request = client.requests[i];
			assert.ok(request, `request ${i} sent`);
			methods.push(request.method);
			request.resolve(answer(request.method, request.params));
		}
		await settle();
		return methods;
	};

	test('the presence verbs go straight over the open socket, never queued for the next', async () => {
		const { socket, client } = open_socket();
		const rpc = create_presence_rpc(socket);
		assert.isNull(rpc.connection, 'down until it opens');
		const early = await rpc.presence_watch({ set_ids: [PORCH] });
		assert.isFalse(early.ok, 'a request while down fails at once');
		client.open();
		assert.isNotNull(rpc.connection);
		const subscribed = rpc.presence_watch({ set_ids: [PORCH, BARN] });
		await settle();
		const request = client.requests.at(-1)!;
		assert.strictEqual(request.method, 'presence_watch');
		assert.deepEqual(request.params, { set_ids: [PORCH, BARN] }, 'a cord’s set is its id');
		request.resolve({ ...watched([PORCH]), added_later: true });
		const answer = await subscribed;
		assert.ok(answer.ok);
		assert.deepEqual(answer.value, watched([PORCH]), 'a newer server’s keys are dropped');
	});

	test('a push reaches the subscriptions, and presence_watch_ended ends a cord, not the room client’s', async () => {
		const { socket, client } = open_socket();
		const rooms = new RoomClient(create_room_rpc(socket));
		const room_receive = vi.spyOn(rooms, 'receive');
		const rail = { cord_ids: [PORCH] };
		const spaces_changed: Array<Uuid> = [];
		const subscriptions = new CordSubscriptionsState({
			rpc: create_presence_rpc(socket),
			get_cord_ids: () => rail.cord_ids,
			on_ended: (cord_id) => (rail.cord_ids = rail.cord_ids.filter((id) => id !== cord_id)),
			on_spaces_changed: ({ cord_id }) => spaces_changed.push(cord_id)
		});
		create_cord_rpc({
			socket,
			mounts: CORD_KIND_MOUNTS_ALL,
			handlers: merge_frontend_action_handlers(
				create_cord_subscription_handlers(subscriptions),
				to_room_notification_handlers((method, params) => rooms.receive(method, params))
			)
		});
		client.open();
		subscriptions.sync();
		assert.deepEqual(
			await answer_requests(
				client,
				(method, params) =>
					method === 'presence_watch' ? watched(params.set_ids) : { set_ids: params.set_ids },
				2
			),
			['presence_watch', 'presence_hold']
		);
		assert.isNotNull(subscriptions.subscribed_since(PORCH));

		const heard: Array<number> = [];
		subscriptions.listen('cord_chat_event', HEARTH, (p) => heard.push(p.message.seq));
		client.push({
			jsonrpc: '2.0',
			method: 'cord_chat_event',
			params: { cord_id: PORCH, space_id: HEARTH, message: message(7) }
		});
		await settle();
		assert.deepEqual(heard, [7]);

		const heard_posts: Array<CordForumEventParams> = [];
		subscriptions.listen('cord_forum_event', YARD, (p) => heard_posts.push(p));
		client.push({ jsonrpc: '2.0', method: 'cord_forum_event', params: forum_event(8, YARD) });
		await settle();
		assert.deepEqual(heard_posts, [forum_event(8, YARD)]);

		client.push({
			jsonrpc: '2.0',
			method: 'cord_spaces_changed',
			params: { cord_id: PORCH }
		});
		await settle();
		assert.deepEqual(spaces_changed, [PORCH]);
		assert.isNotNull(subscriptions.subscribed_since(PORCH), 'a spaces change keeps the cord');

		client.push({
			jsonrpc: '2.0',
			method: 'presence_watch_ended',
			params: { set_id: PORCH, reason: 'removed' }
		});
		await settle();
		assert.deepEqual(rail.cord_ids, [], 'dropped from the rail');
		assert.isNull(subscriptions.subscribed_since(PORCH));
		assert.strictEqual(room_receive.mock.calls.length, 0, 'the room client heard nothing');
		assert.strictEqual(rooms.rooms.size, 0);
	});

	test("a cord's presence events reach its set and a line's room events the room client, and the push holds over the socket", async () => {
		const { socket, client } = open_socket();
		const rooms = new RoomClient(create_room_rpc(socket));
		const room_receive = vi.spyOn(rooms, 'receive');
		const subscriptions = new CordSubscriptionsState({
			rpc: create_presence_rpc(socket),
			get_cord_ids: () => [PORCH]
		});
		create_cord_rpc({
			socket,
			mounts: CORD_KIND_MOUNTS_ALL,
			handlers: merge_frontend_action_handlers(
				create_cord_subscription_handlers(subscriptions),
				to_room_notification_handlers((method, params) => rooms.receive(method, params))
			)
		});
		client.open();
		subscriptions.sync();
		await answer_requests(
			client,
			(method, params) =>
				method === 'presence_watch'
					? { snapshots: [{ set_id: PORCH, seq: 1, members: [{ actor_id: ADA }] }] }
					: { set_ids: params.set_ids },
			2
		);
		assert.deepEqual(client.requests[0]!.params, { set_ids: [PORCH] });
		assert.deepEqual(subscriptions.online(PORCH), [ADA]);

		client.push({
			jsonrpc: '2.0',
			method: 'presence_left',
			params: { set_id: PORCH, seq: 2, actor_id: ADA }
		});
		client.push({
			jsonrpc: '2.0',
			method: 'room_member_joined',
			params: { room_id: YARD, seq: 1, member: { member_id: BARN, actor_id: ADA, state: null } }
		});
		await settle();
		assert.deepEqual(subscriptions.online(PORCH), [], 'the cord’s leave reached its set');
		client.push({
			jsonrpc: '2.0',
			method: 'presence_hold_lost',
			params: { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' }
		});
		await settle();
		assert.deepEqual(
			subscriptions.online(PORCH),
			[],
			'a lost hold leaves the roster as the set says'
		);
		assert.deepEqual(
			room_receive.mock.calls.map(([method, params]) => [
				method,
				(params as { room_id: string }).room_id
			]),
			[['room_member_joined', YARD]],
			'the room client heard only the line’s'
		);

		client.push({
			jsonrpc: '2.0',
			method: 'cord_presence_changed',
			params: { cord_id: PORCH }
		});
		await settle();
		const again = client.requests.at(-1)!;
		assert.strictEqual(client.requests.length, 3);
		assert.strictEqual(again.method, 'presence_hold', 'the push holds');
		assert.deepEqual(again.params, { set_ids: [PORCH] });
	});
});
