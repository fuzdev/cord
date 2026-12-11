import { afterEach, assert, describe, test, vi } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ERROR_ROOM_WATCH_LIMIT } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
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
import {
	CordRosterState,
	create_cord_room_routing_handlers
} from '#lib/ui/cord_roster_state.svelte.ts';
import {
	CORD_KIND_MOUNTS_ALL,
	type CordChatEventParams,
	type CordChatReactionEventParams,
	type CordChatMessageJson,
	type CordRosterJoinOutput,
	type CordSubscribeOutput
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

/** A subscription verb the test answers as the server. */
interface SubscriptionCall {
	method: 'cord_subscribe' | 'cord_unsubscribe';
	cord_ids: Array<Uuid>;
	resolve: (result: CordSubscriptionsRpcResult<CordSubscribeOutput>) => void;
	/** Answer with every cord named, as the server does for a member of them all. */
	answer_all: () => void;
}

/** The subscription verbs, answered by the test; `connection` changes as the test opens and drops it. */
class FakeSubscriptionsRpc implements CordSubscriptionsRpc {
	connection: object | null = {};
	readonly calls: Array<SubscriptionCall> = [];

	cord_subscribe = (cord_ids: Array<Uuid>) => this.#call('cord_subscribe', cord_ids);
	cord_unsubscribe = (cord_ids: Array<Uuid>) => this.#call('cord_unsubscribe', cord_ids);
	/** Each roster join sent, in order; answered at once, by `join_answer`. */
	readonly joins: Array<Array<Uuid>> = [];
	/** How the next roster joins answer: every cord named, unless the test says otherwise. */
	join_answer: (cord_ids: Array<Uuid>) => CordSubscriptionsRpcResult<CordRosterJoinOutput> = (
		cord_ids
	) => ({ ok: true, value: { cord_ids } });
	cord_roster_join = (cord_ids: Array<Uuid>) => {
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
	): Promise<CordSubscriptionsRpcResult<CordSubscribeOutput>> {
		return new Promise((resolve) =>
			this.calls.push({
				method,
				cord_ids,
				resolve,
				answer_all: () => resolve({ ok: true, value: { cord_ids, rosters: [] } })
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
		assert.deepEqual(rpc.shapes(), [`cord_subscribe: ${PORCH},${BARN}`]);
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
		assert.deepEqual(rpc.shapes().slice(1), [`cord_unsubscribe: ${BARN}`], 'what it lost first');
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`cord_subscribe: ${MILL}`]);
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
		assert.deepEqual(rpc.shapes().slice(1), [`cord_unsubscribe: ${PORCH}`]);
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`cord_subscribe: ${PORCH}`], 'then back, in order');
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
		assert.deepEqual(rpc.shapes().slice(1), [`cord_subscribe: ${PORCH},${BARN}`]);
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
		rpc.last().resolve({ ok: true, value: { cord_ids: [PORCH], rosters: [] } });
		await settle();
		assert.isNotNull(subscriptions.subscribed_since(PORCH));
		assert.isNull(subscriptions.subscribed_since(BARN));
		subscriptions.sync();
		assert.strictEqual(rpc.calls.length, 1, 'not asked again on this connection');
		assert.deepEqual(ended, [], 'the rail is the cord page’s to correct');
	});

	test('room_watch_ended for a cord ends it and drops it from the rail; a line’s is ignored', async () => {
		const { rpc, rail, ended, subscriptions } = create();
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		subscriptions.receive_watch_ended({ room_id: YARD, reason: 'evicted' } as any);
		assert.deepEqual(ended, []);
		subscriptions.receive_watch_ended({ room_id: BARN, reason: 'evicted' } as any);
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
				data: { reason: ERROR_ROOM_WATCH_LIMIT }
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
		assert.strictEqual(stale.method, 'cord_unsubscribe');
		rpc.connection = {};
		subscriptions.sync();
		assert.isNull(subscriptions.subscribed_since(PORCH), 'gone with the old connection');
		// the runner waits on the request in flight (on a real socket, the close fails it)
		stale.resolve({ ok: false, error: jsonrpc_error_messages.internal_error() });
		await settle();
		assert.deepEqual(rpc.shapes().slice(2), [`cord_subscribe: ${PORCH}`], 'the rail, afresh');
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
		rpc.last().resolve({ ok: true, value: { cord_ids: [PORCH], rosters: [] } });
		await settle();
		subscriptions.receive_watch_ended({ room_id: PORCH, reason: 'evicted' } as any);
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
		assert.deepEqual(rpc.shapes().slice(1), [`cord_subscribe: ${PORCH}`]);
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
		assert.deepEqual(rpc.shapes(), [`cord_subscribe: ${PORCH}`], 'nothing more sent');
	});
});

describe('the roster', () => {
	const create_with_roster = (cord_ids: Array<Uuid> = [PORCH, BARN]) => {
		const rpc = new FakeSubscriptionsRpc();
		const rail = { cord_ids };
		const subscribed: Array<CordSubscribeOutput> = [];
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

	test('each subscribe hands over its rosters, then joins the cords it subscribed, in one call', async () => {
		const { rpc, subscribed, subscriptions } = create_with_roster();
		subscriptions.sync();
		assert.deepEqual(rpc.joins, [], 'nothing joins before the subscription');
		const rosters = [
			{ cord_id: PORCH, seq: 2, members: [] },
			{ cord_id: BARN, seq: 0, members: [] }
		];
		rpc.last().resolve({ ok: true, value: { cord_ids: [PORCH, BARN], rosters } });
		await settle();
		assert.deepEqual(
			subscribed.map((o) => o.rosters),
			[rosters]
		);
		assert.deepEqual(rpc.joins, [[PORCH, BARN]]);
	});

	test('only the cords subscribed are joined, and a cord the join leaves out is left alone', async () => {
		const { rpc, rail, subscriptions } = create_with_roster();
		rpc.join_answer = () => ({ ok: true, value: { cord_ids: [] } });
		subscriptions.sync();
		rpc.last().resolve({ ok: true, value: { cord_ids: [PORCH], rosters: [] } });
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
		const answers: Array<CordSubscriptionsRpcResult<CordRosterJoinOutput>> = [
			{
				ok: false,
				error: {
					code: JSONRPC_ERROR_CODES.rate_limited,
					message: 'rate limited'
				}
			},
			{ ok: true, value: { cord_ids: [PORCH] } }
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
		assert.strictEqual(rpc.last().method, 'cord_subscribe');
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
		rpc.last().resolve({ ok: true, value: { cord_ids: [PORCH], rosters: [] } });
		await settle();
		assert.isFalse(subscriptions.holds(BARN), 'left out of the answer');
		assert.isTrue(subscriptions.holds(PORCH));
		subscriptions.receive_watch_ended({ room_id: PORCH, reason: 'evicted' } as any);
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

	test('a lost seat joins nothing again', async () => {
		const { rpc, subscriptions } = create_with_roster([PORCH]);
		const roster = new CordRosterState();
		const handlers = merge_frontend_action_handlers(
			create_cord_subscription_handlers(subscriptions),
			create_cord_room_routing_handlers({
				is_cord: (room_id) => subscriptions.holds(room_id),
				roster,
				lines: {}
			})
		) as Record<string, { receive: (event: any) => unknown }>;
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		await handlers.room_seat_lost!.receive({
			data: { input: { room_id: PORCH, member_id: ADA, reason: 'access_ended', moved_to: null } }
		});
		subscriptions.sync();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]], 'no rejoin');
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
		rpc.cord_roster_join = (cord_ids) =>
			new Promise((resolve) => {
				rpc.joins.push(cord_ids);
				answer_join = () => resolve({ ok: true, value: { cord_ids } });
			});
		subscriptions.sync();
		rpc.last().answer_all();
		await settle();
		assert.deepEqual(rpc.joins, [[PORCH]]);
		rpc.connection = {};
		subscriptions.sync();
		answer_join!();
		await settle();
		assert.strictEqual(rpc.last().method, 'cord_subscribe', 'the new connection subscribes');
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
		subscriptions.receive_watch_ended({ room_id: BARN, reason: 'evicted' } as any);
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
		const early = await rpc.cord_subscribe([PORCH]);
		assert.isFalse(early.ok, 'a request while down fails at once');
		client.open();
		assert.isNotNull(rpc.connection);
		const subscribed = rpc.cord_subscribe([PORCH, BARN]);
		await settle();
		const request = client.requests.at(-1)!;
		assert.strictEqual(request.method, 'cord_subscribe');
		assert.deepEqual(request.params, { cord_ids: [PORCH, BARN] });
		request.resolve({ cord_ids: [PORCH], rosters: [], added_later: true });
		const answer = await subscribed;
		assert.ok(answer.ok);
		assert.deepEqual(
			answer.value,
			{ cord_ids: [PORCH], rosters: [] },
			'a newer server’s keys are dropped'
		);
	});

	test('a push reaches the subscriptions, and room_watch_ended both them and the room client', async () => {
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
		client.requests.at(-1)!.resolve({ cord_ids: [PORCH], rosters: [] });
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
			method: 'room_watch_ended',
			params: { room_id: PORCH, reason: 'evicted' }
		});
		await settle();
		assert.deepEqual(rail.cord_ids, [], 'dropped from the rail');
		assert.isNull(subscriptions.subscribed_since(PORCH));
		assert.isTrue(
			room_receive.mock.calls.some(([method]) => method === 'room_watch_ended'),
			'the room client heard it too, and holds no such room'
		);
		assert.strictEqual(rooms.rooms.size, 0);
	});
	test("a seat's events go by room, a cord's to the roster and a line's to the room client, and the roster joins over the socket", async () => {
		const { socket, client } = open_socket();
		const rooms = new RoomClient(create_room_rpc(socket));
		const room_receive = vi.spyOn(rooms, 'receive');
		const roster = new CordRosterState();
		const subscriptions = new CordSubscriptionsState({
			rpc: create_cord_subscriptions_rpc(socket),
			get_cord_ids: () => [PORCH],
			on_subscribed: ({ rosters }) => roster.receive_snapshots(rosters),
			on_released: (ids) => roster.release(ids),
			on_cleared: () => roster.clear()
		});
		create_cord_rpc({
			socket,
			mounts: CORD_KIND_MOUNTS_ALL,
			handlers: merge_frontend_action_handlers(
				create_cord_subscription_handlers(subscriptions),
				create_cord_room_routing_handlers({
					is_cord: (room_id) => subscriptions.holds(room_id),
					roster,
					lines: create_cord_room_handlers((method, params) => rooms.receive(method, params))
				})
			)
		});
		client.open();
		subscriptions.sync();
		await settle();
		const ada_seat = { member_id: HEARTH, actor_id: ADA, state: null };
		client.requests.at(-1)!.resolve({
			cord_ids: [PORCH],
			rosters: [{ cord_id: PORCH, seq: 1, members: [ada_seat] }]
		});
		await settle();
		const join = client.requests.at(-1)!;
		assert.strictEqual(join.method, 'cord_roster_join');
		assert.deepEqual(join.params, { cord_ids: [PORCH] });
		join.resolve({ cord_ids: [PORCH] });
		await settle();
		assert.deepEqual(roster.online(PORCH), [ADA]);

		client.push({
			jsonrpc: '2.0',
			method: 'room_member_left',
			params: { room_id: PORCH, seq: 2, member_id: HEARTH, reason: 'left' }
		});
		client.push({
			jsonrpc: '2.0',
			method: 'room_member_joined',
			params: { room_id: YARD, seq: 1, member: { member_id: BARN, actor_id: ADA, state: null } }
		});
		await settle();
		assert.deepEqual(roster.online(PORCH), [], 'the cord’s leave reached the roster');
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
		assert.strictEqual(again.method, 'cord_roster_join', 'the push joins');
		assert.deepEqual(again.params, { cord_ids: [PORCH] });
	});
});
