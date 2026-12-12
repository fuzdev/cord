import { afterEach, assert, describe, test, vi } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import {
	ERROR_PRESENCE_WATCH_LIMIT,
	type PresenceSetIdsOutput,
	type PresenceSnapshot,
	type PresenceWatchOutput
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { RoomClient, create_room_rpc } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';

import {
	CORD_SUBSCRIBE_RETRY_DELAY,
	CORD_SUBSCRIBE_RETRY_DELAY_MAX,
	CordSubscriptionsState,
	create_cord_subscription_handlers,
	create_cord_subscriptions_rpc,
	type CordSubscriptionsRpc,
	type CordSubscriptionsRpcResult
} from '#lib/ui/cord_subscriptions_state.svelte.ts';
import { CordSocket } from '#lib/ui/cord_socket.svelte.ts';
import { create_cord_rpc, merge_frontend_action_handlers } from '#lib/ui/rpc.ts';
import { create_cord_room_handlers } from '#lib/ui/cord_call_state.svelte.ts';
import { CordRosterState, create_cord_roster_handlers } from '#lib/ui/cord_roster_state.svelte.ts';
import {
	CORD_KIND_MOUNTS_ALL,
	type CordChatEventParams,
	type CordChatReactionEventParams,
	type CordChatMessageJson
} from '#lib/cord_action_specs.ts';

import { FakeTimers } from './fake_timers.ts';
import { install_socket_clients, type SocketClients } from './socket_clients.ts';

// fuz_app's client opens no socket off the browser (`esm-env`'s `BROWSER`, no seam)
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const MILL = 'c0000000-0000-4000-8000-000000000003' as Uuid;
const HEARTH = '10000000-0000-4000-8000-000000000001' as Uuid;
const YARD = '10000000-0000-4000-8000-000000000002' as Uuid;

/** A watch's answer for `cord_ids`, each cord's snapshot empty unless `snapshots` names it. */
const watched = (
	cord_ids: Array<Uuid>,
	snapshots: Array<PresenceSnapshot> = []
): PresenceWatchOutput => ({
	snapshots: cord_ids.map(
		(set_id) =>
			snapshots.find((snapshot) => snapshot.set_id === set_id) ?? { set_id, seq: 0, members: [] }
	)
});

/** A watch or unwatch the test answers as the server. */
interface SubscriptionCall {
	method: 'presence_watch' | 'presence_unwatch';
	cord_ids: Array<Uuid>;
	resolve: (result: CordSubscriptionsRpcResult<any>) => void;
	/** Answer with every cord named, as the server does for a member of them all. */
	answer_all: () => void;
}

/** The subscription verbs, answered by the test; `connection` changes as the test opens and drops it. */
class FakeSubscriptionsRpc implements CordSubscriptionsRpc {
	connection: object | null = {};
	readonly calls: Array<SubscriptionCall> = [];

	presence_watch = (cord_ids: Array<Uuid>) => this.#call('presence_watch', cord_ids);
	presence_unwatch = (cord_ids: Array<Uuid>) => this.#call('presence_unwatch', cord_ids);
	/** Each hold sent, in order; answered at once, by `join_answer`. */
	readonly joins: Array<Array<Uuid>> = [];
	/** How the next holds answer: every cord named, unless the test says otherwise. */
	join_answer: (cord_ids: Array<Uuid>) => CordSubscriptionsRpcResult<PresenceSetIdsOutput> = (
		cord_ids
	) => ({ ok: true, value: { set_ids: cord_ids } });
	presence_hold = (cord_ids: Array<Uuid>) => {
		this.joins.push(cord_ids);
		return Promise.resolve(this.join_answer(cord_ids));
	};

	/** The calls as `method: ids`. */
	shapes(): Array<string> {
		return this.calls.map((c) => `${c.method}: ${c.cord_ids.join(',')}`);
	}

	last(): SubscriptionCall {
		const call = this.calls.at(-1);
		assert.ok(call, 'nothing sent');
		return call;
	}

	#call(
		method: SubscriptionCall['method'],
		cord_ids: Array<Uuid>
	): Promise<CordSubscriptionsRpcResult<any>> {
		return new Promise((resolve) =>
			this.calls.push({
				method,
				cord_ids,
				resolve,
				answer_all: () =>
					resolve({
						ok: true,
						value: method === 'presence_watch' ? watched(cord_ids) : { set_ids: cord_ids }
					})
			})
		);
	}
}

/** Lets an answer's continuation run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Short names for the cords, for readable shapes. */
const create = (cord_ids: Array<Uuid> = [PORCH, BARN]) => {
	const rpc = new FakeSubscriptionsRpc();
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
	return { rpc, timers, rail, ended, subscriptions };
};

const message = (seq: number, space_id: Uuid = HEARTH): CordChatMessageJson => ({
	id: `00000000-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}` as Uuid,
	space_id,
	seq,
	author_id: ADA,
	body: `m${seq}`,
	created_at: '2026-01-01T00:00:00Z',
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`,
	revision: 0,
	deleted_by_author: null,
	mentions: [],
	reaction_revision: 0,
	reactions: [],
	attachments: []
});

describe('CordSubscriptionsState', () => {
	test('a connection subscribes the whole rail in one call', async () => {
		const { rpc, subscriptions } = create();
		subscriptions.sync();
		assert.deepEqual(rpc.shapes(), [`presence_watch: ${PORCH},${BARN}`]);
		assert.isNull(subscriptions.subscribed_since(PORCH), 'not until it answers');
		rpc.last().answer_all();
		await settle();
		const since = subscriptions.subscribed_since(PORCH);
		assert.isNotNull(since);
		assert.strictEqual(subscriptions.subscribed_since(BARN), since, 'one answer, one token');
		subscriptions.sync();
		assert.strictEqual(rpc.calls.length, 1, 'nothing more to send');
	});

	test('nothing goes out while the socket is down', async () => {
		const { rpc, subscriptions } = create();
		rpc.connection = null;
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.calls, []);
		rpc.connection = {};
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 1);
	});

	test('the rail’s changes send only the difference, one request at a time', async () => {
		const { rpc, rail, subscriptions } = create();
		subscriptions.sync();
		rail.cord_ids = [PORCH, MILL];
		subscriptions.sync();
		assert.strictEqual(rpc.calls.length, 1, 'waits for the first answer');
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.shapes().slice(1), [`presence_unwatch: ${BARN}`], 'what it lost first');
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`presence_watch: ${MILL}`]);
		rpc.last().answer_all();
		await settle();
		assert.deepEqual([...subscriptions.subscribed.keys()], [PORCH, MILL]);
		assert.isTrue(
			subscriptions.subscribed_since(MILL)! > subscriptions.subscribed_since(PORCH)!,
			'a later subscription, a later token'
		);
	});

	test('a cord left and back while its subscribe is in flight ends subscribed, in order', async () => {
		const { rpc, rail, subscriptions } = create([PORCH]);
		subscriptions.sync();
		rail.cord_ids = [];
		subscriptions.sync();
		rail.cord_ids = [PORCH];
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.strictEqual(rpc.calls.length, 1, 'the rail wants what the answer gave');
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		rail.cord_ids = [];
		subscriptions.sync();
		rail.cord_ids = [PORCH];
		subscriptions.sync();
		assert.deepEqual(rpc.shapes().slice(1), [`presence_unwatch: ${PORCH}`]);
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`presence_watch: ${PORCH}`], 'then back, in order');
	});

	test('a new connection subscribes the rail again, with a new token', async () => {
		const { rpc, subscriptions } = create();
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		const first = subscriptions.subscribed_since(PORCH)!;
		rpc.connection = null;
		subscriptions.sync();
		assert.isNull(subscriptions.subscribed_since(PORCH), 'gone with the connection');
		await settle();
		rpc.connection = {};
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.shapes().slice(1), [`presence_watch: ${PORCH},${BARN}`]);
		rpc.last().answer_all();
		await settle();
		assert.isTrue(subscriptions.subscribed_since(PORCH)! > first);
	});

	test('an answer for a connection since replaced is dropped', async () => {
		const { rpc, subscriptions } = create();
		subscriptions.sync();
		const stale = rpc.last();
		rpc.connection = {};
		subscriptions.sync();
		stale.answer_all();
		await settle();
		assert.isNull(subscriptions.subscribed_since(PORCH));
		assert.strictEqual(rpc.calls.length, 2, 'the new connection asks again');
		rpc.last().answer_all();
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
	});

	test('a cord the answer leaves out isn’t subscribed or asked again, and stays in the rail', async () => {
		const { rpc, ended, subscriptions } = create();
		subscriptions.sync();
		rpc.last().resolve({ ok: true, value: watched([PORCH]) });
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		assert.isNull(subscriptions.subscribed_since(BARN));
		subscriptions.sync();
		assert.strictEqual(rpc.calls.length, 1, 'not asked again on this connection');
		assert.deepEqual(ended, [], 'the rail is the cord page’s to correct');
	});

	test('presence_watch_ended for a cord ends it and drops it from the rail; another set’s is ignored', async () => {
		const { rpc, rail, ended, subscriptions } = create();
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		subscriptions.receive_watch_ended({ set_id: YARD, reason: 'removed' });
		assert.deepEqual(ended, []);
		subscriptions.receive_watch_ended({ set_id: BARN, reason: 'removed' });
		assert.deepEqual(ended, [BARN]);
		assert.isNull(subscriptions.subscribed_since(BARN));
		subscriptions.sync();
		assert.deepEqual(rail.cord_ids, [PORCH]);
		assert.strictEqual(rpc.calls.length, 1, 'no unsubscribe for a watch the server ended');
	});

	test('a refused subscribe is retried on a growing backoff; the cap isn’t', async () => {
		const { rpc, timers, subscriptions } = create([PORCH]);
		subscriptions.sync();
		rpc.last().resolve({ ok: false, error: jsonrpc_error_messages.rate_limited() });
		await settle();
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 1, 'waits out the delay');
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.strictEqual(rpc.calls.length, 2);
		rpc.last().resolve({ ok: false, error: jsonrpc_error_messages.rate_limited() });
		await settle();
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.strictEqual(rpc.calls.length, 2, 'the second wait is longer');
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.strictEqual(rpc.calls.length, 3);
		assert.isAtLeast(CORD_SUBSCRIBE_RETRY_DELAY_MAX, CORD_SUBSCRIBE_RETRY_DELAY * 2);

		rpc.last().resolve({
			ok: false,
			error: {
				code: JSONRPC_ERROR_CODES.conflict,
				message: 'too many watches',
				data: { reason: ERROR_PRESENCE_WATCH_LIMIT }
			}
		});
		await settle();
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY_MAX);
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 3, 'at the cap, not asked again on this connection');
	});

	test('a refused subscribe’s backoff doesn’t hold up the next connection', async () => {
		const { rpc, timers, subscriptions } = create([PORCH]);
		subscriptions.sync();
		rpc.last().resolve({ ok: false, error: jsonrpc_error_messages.rate_limited() });
		await settle();
		assert.strictEqual(timers.pending_count, 1, 'waiting to retry');
		rpc.connection = {};
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 2, 'the new connection subscribes at once');
		assert.strictEqual(timers.pending_count, 0, 'the old retry is gone');
	});

	test('a connection replaced mid-unsubscribe subscribes the rail afresh once the old request settles', async () => {
		const { rpc, rail, subscriptions } = create([PORCH, BARN]);
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		rail.cord_ids = [PORCH];
		subscriptions.sync();
		const stale = rpc.last();
		assert.strictEqual(stale.method, 'presence_unwatch');
		rpc.connection = {};
		subscriptions.sync();
		assert.isNull(subscriptions.subscribed_since(PORCH), 'gone with the old connection');
		// the runner waits on the request in flight (on a real socket, the close fails it)
		stale.resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`presence_watch: ${PORCH}`], 'the rail, afresh');
		rpc.last().answer_all();
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		assert.strictEqual(rpc.calls.length, 3);
	});

	test('a watch ended mid-run isn’t subscribed again before the rail lets go of it', async () => {
		const rpc = new FakeSubscriptionsRpc();
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => [PORCH, BARN],
			// the rail drops it later, as a page's effect would
			on_ended: () => {}
		});
		subscriptions.sync();
		rpc.last().resolve({ ok: true, value: watched([PORCH]) });
		await settle();
		subscriptions.receive_watch_ended({ set_id: PORCH, reason: 'removed' });
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.calls.length, 1, 'neither asked again');
		assert.isNull(subscriptions.subscribed_since(PORCH));
	});

	test('an unsubscribe refused is forgotten', async () => {
		const { rpc, rail, subscriptions } = create([PORCH]);
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		rail.cord_ids = [];
		subscriptions.sync();
		rpc.last().resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
		await settle();
		assert.isNull(subscriptions.subscribed_since(PORCH));
		assert.strictEqual(rpc.calls.length, 2);
	});

	test('reset forgets the subscriptions and subscribes the rail afresh', async () => {
		const { rpc, subscriptions } = create([PORCH]);
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		subscriptions.reset();
		assert.isNull(subscriptions.subscribed_since(PORCH));
		await settle();
		assert.deepEqual(rpc.shapes().slice(1), [`presence_watch: ${PORCH}`]);
	});

	test('a chat event goes to the listeners on its space only', () => {
		const { subscriptions } = create();
		const heard: Array<[string, number]> = [];
		const stop = subscriptions.listen_chat(HEARTH, (p) => heard.push(['a', p.message.seq]));
		subscriptions.listen_chat(HEARTH, (p) => heard.push(['b', p.message.seq]));
		subscriptions.listen_chat(YARD, (p) => heard.push(['yard', p.message.seq]));
		const event = (seq: number): CordChatEventParams => ({
			cord_id: PORCH,
			space_id: HEARTH,
			message: message(seq)
		});
		subscriptions.receive_chat_event(event(1));
		stop();
		subscriptions.receive_chat_event(event(2));
		assert.deepEqual(heard, [
			['a', 1],
			['b', 1],
			['b', 2]
		]);
	});

	test('every chat event reaches `on_chat_event` first, listened to or not', () => {
		const heard: Array<string> = [];
		const subscriptions = new CordSubscriptionsState({
			rpc: new FakeSubscriptionsRpc(),
			get_cord_ids: () => [PORCH],
			on_chat_event: (p) => heard.push(`counted ${p.message.seq}`),
			timers: new FakeTimers()
		});
		subscriptions.listen_chat(HEARTH, (p) => heard.push(`shown ${p.message.seq}`));
		subscriptions.receive_chat_event({ cord_id: PORCH, space_id: HEARTH, message: message(1) });
		subscriptions.receive_chat_event({
			cord_id: PORCH,
			space_id: YARD,
			message: message(2, YARD)
		});
		assert.deepEqual(heard, ['counted 1', 'shown 1', 'counted 2']);
	});

	test("a reaction event goes to its space's reaction listeners only, never `on_chat_event`", () => {
		const heard: Array<string> = [];
		const subscriptions = new CordSubscriptionsState({
			rpc: new FakeSubscriptionsRpc(),
			get_cord_ids: () => [PORCH],
			on_chat_event: (p) => heard.push(`counted ${p.message.seq}`),
			timers: new FakeTimers()
		});
		subscriptions.listen_chat(HEARTH, (p) => heard.push(`message ${p.message.seq}`));
		const stop = subscriptions.listen_chat_reactions(HEARTH, (p) =>
			heard.push(`reactions ${p.seq}@${p.reaction_revision}`)
		);
		subscriptions.listen_chat_reactions(YARD, (p) => heard.push(`yard ${p.seq}`));
		const event = (seq: number, reaction_revision: number): CordChatReactionEventParams => ({
			cord_id: PORCH,
			space_id: HEARTH,
			message_id: message(seq).id,
			seq,
			reaction_revision,
			reactions: []
		});
		subscriptions.receive_chat_reaction_event(event(1, 1));
		stop();
		subscriptions.receive_chat_reaction_event(event(1, 2));
		assert.deepEqual(heard, ['reactions 1@1']);
	});

	test('cord_spaces_changed reaches `on_spaces_changed` for a cord the rail holds, and never ends its subscription', async () => {
		const changed: Array<Uuid> = [];
		const rpc = new FakeSubscriptionsRpc();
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
		rpc.last().answer_all();
		await settle();
		const since = subscriptions.subscribed_since(PORCH);
		assert.isNotNull(since);
		subscriptions.receive_spaces_changed({ cord_id: PORCH });
		subscriptions.receive_spaces_changed({ cord_id: MILL });
		assert.deepEqual(changed, [PORCH], 'a cord the rail doesn’t hold is ignored');
		assert.strictEqual(subscriptions.subscribed_since(PORCH), since, 'still subscribed');
		assert.deepEqual(ended, []);
		assert.deepEqual(rail.cord_ids, [PORCH]);
		assert.deepEqual(rpc.shapes(), [`presence_watch: ${PORCH}`], 'nothing more sent');
	});
});

describe('the roster', () => {
	const create_with_roster = (cord_ids: Array<Uuid> = [PORCH, BARN]) => {
		const rpc = new FakeSubscriptionsRpc();
		const rail = { cord_ids };
		const subscribed: Array<PresenceWatchOutput> = [];
		const released: Array<Array<Uuid>> = [];
		let cleared = 0;
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail.cord_ids,
			on_ended: (cord_id) => (rail.cord_ids = rail.cord_ids.filter((id) => id !== cord_id)),
			on_subscribed: (output) => subscribed.push(output),
			on_released: (ids) => released.push([...ids]),
			on_cleared: () => cleared++,
			timers: new FakeTimers()
		});
		return {
			rpc,
			rail,
			subscribed,
			released,
			cleared: () => cleared,
			subscriptions
		};
	};

	test('each watch hands over its snapshots, then holds the cords it subscribed, in one call', async () => {
		const { rpc, subscribed, subscriptions } = create_with_roster();
		subscriptions.sync();
		assert.deepEqual(rpc.joins, [], 'nothing holds before the subscription');
		const snapshots = [
			{ set_id: PORCH, seq: 2, members: [{ actor_id: ADA }] },
			{ set_id: BARN, seq: 0, members: [] }
		];
		rpc.last().resolve({ ok: true, value: { snapshots } });
		await settle();
		assert.deepEqual(
			subscribed.map((o) => o.snapshots),
			[snapshots]
		);
		assert.deepEqual(rpc.joins, [[PORCH, BARN]]);
	});

	test('only the cords subscribed are joined, and a cord the join leaves out is left alone', async () => {
		const { rpc, rail, subscriptions } = create_with_roster();
		rpc.join_answer = () => ({ ok: true, value: { set_ids: [] } });
		subscriptions.sync();
		rpc.last().resolve({ ok: true, value: watched([PORCH]) });
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]], 'not asked again');

		// a cord the rail gains joins with its own subscribe
		rail.cord_ids = [PORCH, BARN, MILL];
		subscriptions.sync();
		await settle();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH], [MILL]]);
	});

	test('a refused join is quiet and not retried', async () => {
		const { rpc, subscriptions } = create_with_roster();
		rpc.join_answer = () => ({
			ok: false,
			error: jsonrpc_error_messages.internal_error('nope')
		});
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH, BARN]]);
		assert.isNotNull(subscriptions.subscribed_since(PORCH), 'the subscription stands');
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.joins.length, 1);
	});

	test('a rate-limited join goes again after the backoff; nothing else is retried', async () => {
		const rpc = new FakeSubscriptionsRpc();
		const timers = new FakeTimers();
		const rail = { cord_ids: [PORCH] };
		const subscriptions = new CordSubscriptionsState({
			rpc,
			get_cord_ids: () => rail.cord_ids,
			timers
		});
		const answers: Array<CordSubscriptionsRpcResult<PresenceSetIdsOutput>> = [
			{
				ok: false,
				error: {
					code: JSONRPC_ERROR_CODES.rate_limited,
					message: 'rate limited'
				}
			},
			{ ok: true, value: { set_ids: [PORCH] } }
		];
		rpc.join_answer = () => answers.shift()!;
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.joins.length, 1, 'it waits out the backoff');
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH], [PORCH]]);
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY_MAX);
		await settle();
		assert.strictEqual(rpc.joins.length, 2, 'joined, nothing more');

		// a join that succeeds leaves the backoff grown: the next refused
		// subscribe waits twice the first delay
		rail.cord_ids = [PORCH, BARN];
		subscriptions.sync();
		await settle();
		assert.strictEqual(rpc.last().method, 'presence_watch');
		const subscribes = rpc.calls.length;
		rpc.last().resolve({ ok: false, error: jsonrpc_error_messages.internal_error('nope') });
		await settle();
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.strictEqual(rpc.calls.length, subscribes, 'not after one delay');
		timers.advance(CORD_SUBSCRIBE_RETRY_DELAY);
		await settle();
		assert.strictEqual(rpc.calls.length, subscribes + 1, 'again after two');
		assert.deepEqual(rpc.last().cord_ids, [BARN]);
	});

	test('a cord given up on is no longer held, so its late events aren’t a cord’s', async () => {
		const { rpc, subscriptions } = create_with_roster([PORCH, BARN]);
		subscriptions.sync();
		assert.isTrue(subscriptions.holds(PORCH), 'wanted, its subscribe on its way');
		rpc.last().resolve({ ok: true, value: watched([PORCH]) });
		await settle();
		assert.isFalse(subscriptions.holds(BARN), 'left out of the answer');
		assert.isTrue(subscriptions.holds(PORCH));
		subscriptions.receive_watch_ended({ set_id: PORCH, reason: 'removed' });
		assert.isFalse(subscriptions.holds(PORCH), 'its watch ended');
	});

	test('a presence push joins its cord, and only a subscribed one', async () => {
		const { rpc, subscriptions } = create_with_roster([PORCH]);
		subscriptions.receive_presence_changed({ cord_id: PORCH });
		await settle();
		assert.deepEqual(rpc.joins, [], 'not subscribed yet: its answer will join');
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		subscriptions.receive_presence_changed({ cord_id: PORCH });
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH], [PORCH]]);
		subscriptions.receive_presence_changed({ cord_id: MILL });
		await settle();
		assert.strictEqual(rpc.joins.length, 2, 'a cord the tab doesn’t hear is ignored');
	});

	test('a lost hold holds nothing again', async () => {
		const { rpc, subscriptions } = create_with_roster([PORCH]);
		const roster = new CordRosterState();
		const handlers = merge_frontend_action_handlers(
			create_cord_subscription_handlers(subscriptions),
			create_cord_roster_handlers(roster, (cord_id) => subscriptions.holds(cord_id))
		) as Record<string, { receive: (event: any) => unknown }>;
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		assert.isUndefined(handlers.presence_hold_lost, 'nothing hears a lost hold');
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]], 'not held again');
		assert.isNotNull(subscriptions.subscribed_since(PORCH), 'and the cord stays');
	});

	test('a new connection clears, subscribes, and joins again', async () => {
		const { rpc, cleared, subscriptions } = create_with_roster([PORCH]);
		subscriptions.sync();
		assert.strictEqual(cleared(), 1, 'the first connection starts clear');
		rpc.last().answer_all();
		await settle();
		rpc.connection = {};
		subscriptions.sync();
		assert.strictEqual(cleared(), 2);
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH], [PORCH]]);
	});

	test('a join answered on a connection since gone is dropped', async () => {
		const { rpc, subscriptions } = create_with_roster([PORCH]);
		let answer_join: (() => void) | null = null;
		rpc.presence_hold = (cord_ids) =>
			new Promise((resolve) => {
				rpc.joins.push(cord_ids);
				answer_join = () => resolve({ ok: true, value: { set_ids: cord_ids } });
			});
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		rpc.connection = {};
		subscriptions.sync();
		answer_join!();
		await settle();
		assert.strictEqual(rpc.last().method, 'presence_watch', 'the new connection subscribes');
	});

	test('an unsubscribe and a watch ending release their cords', async () => {
		const { rpc, rail, released, subscriptions } = create_with_roster();
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		rail.cord_ids = [BARN];
		subscriptions.sync();
		await settle();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(released, [[PORCH]]);
		subscriptions.receive_watch_ended({ set_id: BARN, reason: 'removed' });
		assert.deepEqual(released, [[PORCH], [BARN]]);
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
			probe_session: () => Promise.resolve('valid'),
			end_session: () => Promise.resolve(),
			create_client: installed.create_client,
			browser: true,
			timers: new FakeTimers()
		});
		socket.set_account(ADA);
		return { socket, client: installed.clients[0]! };
	};

	test('the verbs go straight over the open socket, never queued for the next', async () => {
		const { socket, client } = open_socket();
		const rpc = create_cord_subscriptions_rpc(socket);
		assert.isNull(rpc.connection, 'down until it opens');
		const early = await rpc.presence_watch([PORCH]);
		assert.isFalse(early.ok, 'a request while down fails at once');
		client.open();
		assert.isNotNull(rpc.connection);
		const subscribed = rpc.presence_watch([PORCH, BARN]);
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
			rpc: create_cord_subscriptions_rpc(socket),
			get_cord_ids: () => rail.cord_ids,
			on_ended: (cord_id) => (rail.cord_ids = rail.cord_ids.filter((id) => id !== cord_id)),
			on_spaces_changed: ({ cord_id }) => spaces_changed.push(cord_id)
		});
		create_cord_rpc({
			socket,
			mounts: CORD_KIND_MOUNTS_ALL,
			handlers: merge_frontend_action_handlers(
				create_cord_subscription_handlers(subscriptions),
				create_cord_room_handlers((method, params) => rooms.receive(method, params))
			)
		});
		client.open();
		subscriptions.sync();
		await settle();
		client.requests.at(-1)!.resolve(watched([PORCH]));
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));

		const heard: Array<number> = [];
		subscriptions.listen_chat(HEARTH, (p) => heard.push(p.message.seq));
		client.push({
			jsonrpc: '2.0',
			method: 'cord_chat_event',
			params: { cord_id: PORCH, space_id: HEARTH, message: message(7) }
		});
		await settle();
		assert.deepEqual(heard, [7]);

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
	test("a cord's presence events reach the roster and a line's room events the room client, and the tab holds over the socket", async () => {
		const { socket, client } = open_socket();
		const rooms = new RoomClient(create_room_rpc(socket));
		const room_receive = vi.spyOn(rooms, 'receive');
		const roster = new CordRosterState();
		const subscriptions = new CordSubscriptionsState({
			rpc: create_cord_subscriptions_rpc(socket),
			get_cord_ids: () => [PORCH],
			on_subscribed: ({ snapshots }) => roster.receive_snapshots(snapshots),
			on_released: (ids) => roster.release(ids),
			on_cleared: () => roster.clear()
		});
		create_cord_rpc({
			socket,
			mounts: CORD_KIND_MOUNTS_ALL,
			handlers: merge_frontend_action_handlers(
				create_cord_subscription_handlers(subscriptions),
				create_cord_roster_handlers(roster, (cord_id) => subscriptions.holds(cord_id)),
				create_cord_room_handlers((method, params) => rooms.receive(method, params))
			)
		});
		client.open();
		subscriptions.sync();
		await settle();
		client.requests.at(-1)!.resolve({
			snapshots: [{ set_id: PORCH, seq: 1, members: [{ actor_id: ADA }] }]
		});
		await settle();
		const join = client.requests.at(-1)!;
		assert.strictEqual(join.method, 'presence_hold');
		assert.deepEqual(join.params, { set_ids: [PORCH] });
		join.resolve({ set_ids: [PORCH] });
		await settle();
		assert.deepEqual(roster.online(PORCH), [ADA]);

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
		assert.deepEqual(roster.online(PORCH), [], 'the cord’s leave reached the roster');
		client.push({
			jsonrpc: '2.0',
			method: 'presence_hold_lost',
			params: { set_id: PORCH, actor_id: ADA, reason: 'withdrawn' }
		});
		await settle();
		assert.isTrue(roster.has_roster(PORCH), 'a lost hold leaves the roster as the set says');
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
		assert.strictEqual(again.method, 'presence_hold', 'the push holds');
		assert.deepEqual(again.params, { set_ids: [PORCH] });
	});
});
