import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_CHAT_UNREAD_COUNT_MAX,
	ERROR_CORD_NOT_FOUND,
	type CordChatMessageJson,
	type CordChatReadSetOutput,
	type CordChatUnreadJson,
	type CordChatUnreadListOutput
} from '#lib/cord_action_specs.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import { CordChatReadState, format_cord_chat_unread } from '#lib/ui/cord_chat_read_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { FakeTimers } from './fake_timers.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const HEARTH = '10000000-0000-4000-8000-000000000001' as Uuid;
const TABLE = '10000000-0000-4000-8000-000000000002' as Uuid;
const LOFT = '10000000-0000-4000-8000-000000000003' as Uuid;
/** The signed-in actor. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;
/** Someone else in the cord. */
const MAL = '55555555-5555-4555-8555-555555555555' as Uuid;

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_chat_unread_list']>[0];
type SetInput = Parameters<Api['cord_chat_read_set']>[0];

/** A read API whose answers the test gives by hand, in call order. */
const create_held_api = () => {
	const lists: Array<{
		input: ListInput;
		answer: (spaces: Array<CordChatUnreadJson>) => void;
		fail: (error: unknown) => void;
	}> = [];
	const sets: Array<{
		input: SetInput;
		answer: (read_seq: number) => void;
		fail: (error: unknown) => void;
	}> = [];
	const api = create_stub_api<Api>({
		cord_chat_unread_list: (input: ListInput) =>
			new Promise<CordChatUnreadListOutput>((resolve, reject) => {
				lists.push({ input, answer: (spaces) => resolve({ spaces }), fail: reject });
			}),
		cord_chat_read_set: (input: SetInput) =>
			new Promise<CordChatReadSetOutput>((resolve, reject) => {
				sets.push({ input, answer: (read_seq) => resolve({ read_seq }), fail: reject });
			})
	});
	return { api, lists, sets };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const unread_json = (
	space_id: Uuid,
	last_seq: number,
	read_seq: number,
	unread: number,
	mentions = 0
): CordChatUnreadJson => ({ space_id, last_seq, read_seq, unread, mentions });

/** A message of `space_id` numbered `seq`, by `author_id`. */
const message = (
	seq: number,
	space_id: Uuid = HEARTH,
	author_id: Uuid | null = MAL
): CordChatMessageJson => ({
	id: `00000000-0000-4000-8000-${space_id.slice(0, 4)}${String(seq).padStart(8, '0')}` as Uuid,
	space_id,
	seq,
	author_id,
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

/** `m` edited, as its push carries it. */
const edited = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	body: `${m.body} again`,
	edited_at: '2026-01-01T00:00:02Z',
	revision: m.revision + 1
});

/** `m` deleted by its author, as its push carries it. */
const deleted = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	body: '',
	deleted_at: '2026-01-01T00:00:03Z',
	deleted_by_author: true,
	revision: m.revision + 1
});

/** The rail's cords, their subscriptions, and the page's visibility, as the test sets them. */
const create_read_state = (cord_ids: Array<Uuid> = [PORCH]) => {
	const held = create_held_api();
	const timers = new FakeTimers();
	const inputs = {
		cord_ids,
		subscribed: new Map<Uuid, number>(),
		visibility: { visible: true }
	};
	const read = new CordChatReadState({
		api: held.api,
		get_cord_ids: () => inputs.cord_ids,
		get_subscribed: () => inputs.subscribed,
		visibility: inputs.visibility,
		get_self_actor_id: () => ME,
		timers
	});
	return { ...held, read, inputs, timers };
};

/** A read state with `PORCH` subscribed and its counts answered with `spaces`. */
const loaded = async (spaces: Array<CordChatUnreadJson>) => {
	const state = create_read_state();
	state.inputs.subscribed = new Map([[PORCH, 1]]);
	state.read.sync();
	state.lists[0]!.answer(spaces);
	await settle();
	return state;
};

const push = (read: CordChatReadState, m: CordChatMessageJson, cord_id: Uuid = PORCH): void =>
	read.receive_chat_event({ cord_id, space_id: m.space_id, message: m });

describe('CordChatReadState loading', () => {
	test("loads a cord's counts once its subscription is answered", async () => {
		const { read, lists, inputs } = create_read_state();
		read.sync();
		assert.strictEqual(lists.length, 0, 'nothing before the subscription');
		inputs.subscribed = new Map([[PORCH, 1]]);
		read.sync();
		assert.deepEqual(
			lists.map((l) => l.input),
			[{ cord_id: PORCH }]
		);
		assert.strictEqual(read.read_seq(HEARTH), null);
		lists[0]!.answer([unread_json(HEARTH, 5, 2, 3), unread_json(TABLE, 0, 0, 0)]);
		await settle();
		assert.deepEqual(read.get(HEARTH), {
			cord_id: PORCH,
			space_id: HEARTH,
			last_seq: 5,
			read_seq: 2,
			unread: 3,
			mentions: 0
		});
		assert.strictEqual(read.unread(TABLE), 0);
		assert.strictEqual(read.read_seq(TABLE), 0);
		assert.ok(read.cord_has_unread(PORCH));
	});

	test('the same subscription loads nothing more; a new one (a reconnect) loads again', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		read.sync();
		assert.strictEqual(lists.length, 1);
		inputs.subscribed = new Map();
		read.sync();
		assert.strictEqual(lists.length, 1, 'the connection dropped: nothing to load yet');
		assert.strictEqual(read.unread(HEARTH), 3, 'the counts stay meanwhile');
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([unread_json(HEARTH, 9, 2, 7)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 7);
	});

	test('coming back into view loads every loaded cord again; going out of view loads nothing', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.visibility.visible = false;
		read.sync();
		assert.strictEqual(lists.length, 1);
		inputs.visibility.visible = true;
		read.sync();
		assert.strictEqual(lists.length, 2);
		// another tab read meanwhile
		lists[1]!.answer([unread_json(HEARTH, 5, 5, 0)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 0);
		assert.ok(!read.cord_has_unread(PORCH));
	});

	test('a load asked while one is on its way runs once after it', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		inputs.subscribed = new Map([[PORCH, 3]]);
		read.sync();
		assert.strictEqual(lists.length, 2, 'one at a time');
		lists[1]!.answer([unread_json(HEARTH, 6, 2, 4)]);
		await settle();
		assert.strictEqual(lists.length, 3, 'then once more');
		lists[2]!.answer([unread_json(HEARTH, 7, 2, 5)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 5);
		assert.strictEqual(lists.length, 3);
	});

	test('a cord that leaves the rail is forgotten', async () => {
		const { read, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.cord_ids = [BARN];
		read.sync();
		assert.strictEqual(read.get(HEARTH), undefined);
		assert.ok(!read.cord_has_unread(PORCH));
	});

	test('a reset forgets every count and drops an answer on its way', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		inputs.subscribed = new Map();
		read.reset();
		assert.strictEqual(read.get(HEARTH), undefined);
		lists[1]!.answer([unread_json(HEARTH, 9, 2, 7)]);
		await settle();
		assert.strictEqual(read.get(HEARTH), undefined, 'the earlier account’s answer is dropped');
	});

	test('a failed load keeps the counts held', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		lists[1]!.fail(rpc_error('internal_error'));
		await settle();
		assert.strictEqual(read.unread(HEARTH), 3);
	});

	test('a failed load is tried again on a backoff, so a count missed at a reconnect arrives', async () => {
		const { read, lists, inputs, timers } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		lists[1]!.fail(rpc_error('internal_error'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists.length, 3);
		lists[2]!.fail(rpc_error('internal_error'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists.length, 3, 'the wait doubled');
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists.length, 4);
		lists[3]!.answer([unread_json(HEARTH, 9, 2, 7)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 7);
		assert.strictEqual(timers.pending_count, 0);
		// and starts over
		read.reload(PORCH);
		lists[4]!.fail(rpc_error('internal_error'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists.length, 6);
	});

	test('a push waits out the backoff; a new subscription, the page coming back, and a space opening do not', async () => {
		const { read, lists, inputs, timers } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		const fail_last = async (): Promise<void> => {
			lists.at(-1)!.fail(rpc_error('internal_error'));
			await settle();
		};
		read.reload(PORCH);
		// asked again by a push while it's on its way, it still waits once failed
		push(read, message(1, LOFT));
		await fail_last();
		assert.strictEqual(lists.length, 2);
		push(read, message(1, TABLE));
		push(read, deleted(message(4)));
		read.reload(PORCH);
		assert.strictEqual(lists.length, 2, 'nothing pushed loads');
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		assert.strictEqual(lists.length, 3);
		// one subscribed again as a load is on its way reads at once too
		inputs.subscribed = new Map([[PORCH, 3]]);
		read.sync();
		await fail_last();
		assert.strictEqual(lists.length, 4);
		await fail_last();
		assert.strictEqual(lists.length, 4);
		inputs.visibility.visible = false;
		read.sync();
		inputs.visibility.visible = true;
		read.sync();
		assert.strictEqual(lists.length, 5);
		await fail_last();
		read.ensure_space(PORCH, LOFT);
		assert.strictEqual(lists.length, 6);
		assert.strictEqual(timers.pending_count, 0, 'a load takes the retry’s place');
	});

	test('a retry is dropped on a reset, as its cord leaves the rail, and when refused as out of the cord', async () => {
		const failed = async (error: unknown) => {
			const state = await loaded([unread_json(HEARTH, 5, 2, 3)]);
			state.read.reload(PORCH);
			state.lists[1]!.fail(error);
			await settle();
			return state;
		};
		const reset = await failed(rpc_error('internal_error'));
		assert.strictEqual(reset.timers.pending_count, 1);
		reset.inputs.subscribed = new Map();
		reset.read.reset();
		assert.strictEqual(reset.timers.pending_count, 0);
		const left = await failed(rpc_error('internal_error'));
		left.inputs.cord_ids = [BARN];
		left.read.sync();
		assert.strictEqual(left.timers.pending_count, 0);
		const out = await failed(rpc_error(ERROR_CORD_NOT_FOUND));
		assert.strictEqual(out.timers.pending_count, 0);
		assert.strictEqual(out.lists.length, 2);
	});

	test('a load that fails once its cord has left the rail starts no retry', async () => {
		const { read, lists, inputs, timers } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		read.reload(PORCH);
		inputs.cord_ids = [];
		read.sync();
		lists[1]!.fail(rpc_error('internal_error'));
		await settle();
		assert.strictEqual(timers.pending_count, 0);
	});
});

describe('CordChatReadState pushes', () => {
	test("another's message past the newest counts one more; the same one again counts nothing", async () => {
		const { read } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, message(6));
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [6, 4]);
		push(read, message(6));
		push(read, message(4));
		assert.deepEqual(
			[read.get(HEARTH)?.last_seq, read.unread(HEARTH)],
			[6, 4],
			'at or below the newest is already counted'
		);
	});

	test("the reader's own message and a deleted one move the newest but count nothing", async () => {
		const { read } = await loaded([unread_json(HEARTH, 5, 5, 0)]);
		push(read, message(6, HEARTH, ME));
		push(read, { ...message(7), deleted_at: '2026-01-01T00:00:01Z', body: '' });
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [7, 0]);
		assert.ok(!read.cord_has_unread(PORCH));
		push(read, message(8, HEARTH, null));
		assert.strictEqual(read.unread(HEARTH), 1, "a purged author's message is someone else's");
	});

	test('the count stops at the cap', async () => {
		const max = CORD_CHAT_UNREAD_COUNT_MAX;
		const { read } = await loaded([unread_json(HEARTH, max + 10, 0, max)]);
		push(read, message(max + 11));
		assert.strictEqual(read.unread(HEARTH), max);
		assert.strictEqual(read.get(HEARTH)?.last_seq, max + 11);
	});

	test('a delete heard while a load that counted its message is on its way loads once more', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		// written while the socket was down, so only the load on its way counts it
		push(read, deleted(message(6)));
		lists[1]!.answer([unread_json(HEARTH, 6, 2, 4)]);
		await settle();
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([unread_json(HEARTH, 6, 2, 3)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 3);
		assert.strictEqual(lists.length, 3);
	});

	test('a push heard while a load is on its way counts over its older answer, once', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		push(read, message(6));
		push(read, message(7));
		assert.strictEqual(read.unread(HEARTH), 5);
		// the server read before 7 committed, after 6
		lists[1]!.answer([unread_json(HEARTH, 6, 2, 4)]);
		await settle();
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [7, 5]);
	});

	test('pushes out of order each count once', async () => {
		const { read } = await loaded([unread_json(HEARTH, 4, 4, 0)]);
		push(read, message(6));
		push(read, message(5));
		push(read, message(5));
		push(read, message(4));
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [6, 2]);
	});

	test('a push for a chat space the counts lack, during a load, loads once more after it', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		push(read, message(1, LOFT));
		// the server read before the space was made
		lists[1]!.answer([unread_json(HEARTH, 5, 2, 3)]);
		await settle();
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([unread_json(HEARTH, 5, 2, 3), unread_json(LOFT, 1, 0, 1)]);
		await settle();
		assert.strictEqual(read.unread(LOFT), 1);
	});

	test('ensure_space during a load loads once more after it', async () => {
		const { read, lists, inputs } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		read.ensure_space(PORCH, HEARTH);
		assert.strictEqual(lists.length, 1, 'a space held loads nothing');
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		read.ensure_space(PORCH, LOFT);
		lists[1]!.answer([unread_json(HEARTH, 5, 2, 3)]);
		await settle();
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([unread_json(HEARTH, 5, 2, 3), unread_json(LOFT, 0, 0, 0)]);
		await settle();
		assert.strictEqual(read.read_seq(LOFT), 0);
	});

	test('a push for a chat space the counts lack loads them again', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, message(1, LOFT));
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([unread_json(HEARTH, 5, 2, 3), unread_json(LOFT, 1, 0, 1)]);
		await settle();
		assert.strictEqual(read.unread(LOFT), 1);
	});

	test('an edit pushed as its message again counts nothing new and loads nothing', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, message(6));
		assert.strictEqual(read.unread(HEARTH), 4);
		push(read, edited(message(6)));
		push(read, edited(message(4)));
		push(read, edited(message(1)));
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [6, 4]);
		assert.strictEqual(lists.length, 1);
	});

	test('a delete of a message counted unread loads the counts again', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, deleted(message(4)));
		assert.strictEqual(lists.length, 2, 'counted by the load');
		lists[1]!.answer([unread_json(HEARTH, 5, 2, 2)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 2);
		push(read, message(6));
		push(read, deleted(message(6)));
		assert.strictEqual(lists.length, 3, 'counted by a push');
	});

	test('a delete of a message not counted unread loads nothing', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, deleted(message(2)));
		push(read, deleted(message(1)));
		assert.strictEqual(lists.length, 1, 'at or below the marker');
		push(read, deleted(message(5, HEARTH, ME)));
		assert.strictEqual(lists.length, 1, "the reader's own");
		push(read, deleted(message(7)));
		assert.strictEqual(lists.length, 1, 'never counted: its delete is the first heard of it');
		assert.deepEqual([read.get(HEARTH)?.last_seq, read.unread(HEARTH)], [7, 3]);
	});

	test('reload loads the counts again, dropping a space closed to the reader; another cord is left alone', async () => {
		const { read, lists } = await loaded([
			unread_json(HEARTH, 3, 1, 2),
			unread_json(TABLE, 4, 0, 4)
		]);
		read.reload(BARN);
		assert.strictEqual(lists.length, 1, 'a cord the state doesn’t count loads nothing');
		read.reload(PORCH);
		assert.strictEqual(lists.length, 2);
		assert.deepEqual(lists[1]!.input, { cord_id: PORCH });
		lists[1]!.answer([unread_json(HEARTH, 3, 1, 2)]);
		await settle();
		assert.isUndefined(read.get(TABLE), 'closed to the reader, so gone');
		assert.strictEqual(read.unread(HEARTH), 2);
		assert.isFalse(read.cord_has_unread(BARN));
	});

	test('reload during a load loads once more after it', async () => {
		const { read, lists, inputs } = create_read_state();
		inputs.subscribed = new Map([[PORCH, 1]]);
		read.sync();
		read.reload(PORCH);
		assert.strictEqual(lists.length, 1);
		lists[0]!.answer([unread_json(HEARTH, 1, 0, 1)]);
		await settle();
		assert.strictEqual(lists.length, 2, 'the load on its way may predate the change');
		lists[1]!.answer([]);
		await settle();
		assert.isUndefined(read.get(HEARTH));
	});

	test('a push for a cord not in the rail is ignored', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		push(read, message(1, LOFT), BARN);
		assert.strictEqual(lists.length, 1);
		assert.strictEqual(read.get(LOFT), undefined);
	});
});

describe('CordChatReadState marking read', () => {
	test('marks only past the marker, one at a time, the furthest asked winning', async () => {
		const { read, sets } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 2);
		assert.strictEqual(sets.length, 0, 'not past the marker');
		read.mark_read(PORCH, HEARTH, 4);
		read.mark_read(PORCH, HEARTH, 6);
		read.mark_read(PORCH, HEARTH, 5);
		assert.deepEqual(
			sets.map((s) => s.input),
			[{ cord_id: PORCH, space_id: HEARTH, seq: 4 }]
		);
		sets[0]!.answer(4);
		await settle();
		assert.deepEqual(
			sets.map((s) => s.input.seq),
			[4, 6]
		);
		assert.strictEqual(read.read_seq(HEARTH), 4);
		sets[1]!.answer(6);
		await settle();
		assert.strictEqual(sets.length, 2);
		assert.strictEqual(read.read_seq(HEARTH), 6);
	});

	test('a mark reaching the newest leaves nothing unread', async () => {
		const { read, sets, lists } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 9);
		sets[0]!.answer(9);
		await settle();
		assert.deepEqual(read.get(HEARTH), {
			cord_id: PORCH,
			space_id: HEARTH,
			last_seq: 9,
			read_seq: 9,
			unread: 0,
			mentions: 0
		});
		assert.ok(!read.cord_has_unread(PORCH));
		assert.strictEqual(lists.length, 1, 'nothing to load');
	});

	test('a mark short of the newest loads the counts again', async () => {
		const { read, sets, lists } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 5);
		sets[0]!.answer(5);
		await settle();
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([unread_json(HEARTH, 9, 5, 4)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 4);
	});

	test("a load's older answer doesn't move the marker back", async () => {
		const { read, sets, lists, inputs } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		inputs.subscribed = new Map([[PORCH, 2]]);
		read.sync();
		read.mark_read(PORCH, HEARTH, 9);
		sets[0]!.answer(9);
		await settle();
		// read before the mark landed; a load once more follows it
		lists[1]!.answer([unread_json(HEARTH, 9, 2, 7)]);
		await settle();
		assert.deepEqual([read.read_seq(HEARTH), read.unread(HEARTH)], [9, 0]);
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([unread_json(HEARTH, 9, 9, 0)]);
		await settle();
		assert.strictEqual(read.unread(HEARTH), 0);
	});

	test('a failed mark is dropped quietly, and the next one asked sends', async () => {
		const { read, sets } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 5);
		sets[0]!.fail(rpc_error('rate_limited'));
		await settle();
		assert.strictEqual(sets.length, 1, 'not retried on its own');
		assert.strictEqual(read.read_seq(HEARTH), 2);
		read.mark_read(PORCH, HEARTH, 5);
		assert.deepEqual(
			sets.map((s) => s.input.seq),
			[5, 5],
			'asked again, it sends again'
		);
	});

	test('a further mark asked during a failed one still sends', async () => {
		const { read, sets } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 5);
		read.mark_read(PORCH, HEARTH, 7);
		sets[0]!.fail(rpc_error('rate_limited'));
		await settle();
		assert.deepEqual(
			sets.map((s) => s.input.seq),
			[5, 7]
		);
		sets[1]!.answer(7);
		await settle();
		assert.strictEqual(read.read_seq(HEARTH), 7);
	});

	test('a further mark asked during a short answer still sends', async () => {
		const { read, sets } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 12);
		read.mark_read(PORCH, HEARTH, 15);
		// the server's newest is 9: short of the 12 asked, but 15 was asked since
		sets[0]!.answer(9);
		await settle();
		assert.deepEqual(
			sets.map((s) => s.input.seq),
			[12, 15]
		);
	});

	test("a push during a mark's round trip loads nothing when a mark already asked covers it", async () => {
		const { read, sets, lists } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 9);
		push(read, message(10));
		read.mark_read(PORCH, HEARTH, 10);
		sets[0]!.answer(9);
		await settle();
		assert.strictEqual(lists.length, 1, 'the mark through 10 answers for it');
		sets[1]!.answer(10);
		await settle();
		assert.deepEqual([read.read_seq(HEARTH), read.unread(HEARTH)], [10, 0]);
		assert.strictEqual(lists.length, 1);
	});

	test('a mark for a space whose cord left the rail sends nothing, and one in flight no more', async () => {
		const { read, sets, inputs } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 9);
		assert.strictEqual(sets.length, 1);
		inputs.cord_ids = [BARN];
		read.sync();
		sets[0]!.answer(9);
		await settle();
		assert.strictEqual(sets.length, 1, 'no marker held, so nothing more is sent');
		read.mark_read(PORCH, HEARTH, 10);
		read.mark_read(PORCH, LOFT, 1);
		assert.strictEqual(sets.length, 1);
	});

	test('a queued mark that fails after an answer skipped its reload loads the counts', async () => {
		const { read, sets, lists } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 5);
		read.mark_read(PORCH, HEARTH, 9);
		sets[0]!.answer(5);
		await settle();
		assert.strictEqual(lists.length, 1, 'the mark through 9 would answer for it');
		sets[1]!.fail(rpc_error('rate_limited'));
		await settle();
		assert.strictEqual(lists.length, 2, 'it won’t, so the counts load');
		lists[1]!.answer([unread_json(HEARTH, 9, 5, 4)]);
		await settle();
		assert.deepEqual([read.read_seq(HEARTH), read.unread(HEARTH)], [5, 4]);
	});

	test('a marker the server stops short of the asked is not asked again', async () => {
		const { read, sets, lists } = await loaded([unread_json(HEARTH, 9, 2, 7)]);
		read.mark_read(PORCH, HEARTH, 12);
		sets[0]!.answer(9);
		await settle();
		assert.strictEqual(sets.length, 1);
		assert.strictEqual(read.unread(HEARTH), 0);
		assert.strictEqual(lists.length, 1);
	});
});

describe('CordChatReadState mentions', () => {
	/** `m`, mentioning `actor_ids`. */
	const naming = (m: CordChatMessageJson, ...actor_ids: Array<Uuid>): CordChatMessageJson => ({
		...m,
		mentions: actor_ids
	});

	test("a load answers each space's mentions, and a cord with any is marked", async () => {
		const { read } = await loaded([unread_json(HEARTH, 9, 2, 7, 2), unread_json(TABLE, 3, 0, 3)]);
		assert.strictEqual(read.mentions(HEARTH), 2);
		assert.strictEqual(read.mentions(TABLE), 0);
		assert.strictEqual(read.mentions(LOFT), 0, 'unknown');
		assert.ok(read.cord_has_mention(PORCH));
		assert.ok(!read.cord_has_mention(BARN));
	});

	test('a push from someone else naming the reader counts one mention, once per seq', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 5, 0)]);
		push(read, naming(message(6), ME));
		push(read, naming(message(6), ME));
		push(read, naming(message(7), MAL));
		push(read, message(8));
		assert.strictEqual(read.unread(HEARTH), 3);
		assert.strictEqual(read.mentions(HEARTH), 1);
		// the reader's own naming themself counts nothing, nor one already read
		push(read, naming(message(9, HEARTH, ME), ME));
		push(read, naming(message(4), ME));
		assert.strictEqual(read.mentions(HEARTH), 1);
		assert.ok(read.cord_has_mention(PORCH));
		assert.strictEqual(lists.length, 1, 'nothing to load');
	});

	test('an edit that may change a mention loads the counts again; one that cannot, nothing', async () => {
		const { read, lists } = await loaded([unread_json(HEARTH, 5, 2, 3)]);
		// no mention counted and none now: nothing can have changed
		push(read, edited(message(4)));
		assert.strictEqual(lists.length, 1);
		// an edit naming the reader now
		push(read, naming(edited(message(4)), ME));
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([unread_json(HEARTH, 5, 2, 3, 1)]);
		await settle();
		assert.strictEqual(read.mentions(HEARTH), 1);
		// an edit dropping the name: the space counts a mention, maybe this one
		push(read, edited(edited(message(4))));
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([unread_json(HEARTH, 5, 2, 3, 0)]);
		await settle();
		assert.strictEqual(read.mentions(HEARTH), 0);
		// read already, or the reader's own: nothing
		push(read, naming(edited(message(2)), ME));
		push(read, naming(edited(message(5, HEARTH, ME)), ME));
		assert.strictEqual(lists.length, 3);
	});

	test('a mark reaching the newest leaves no mention', async () => {
		const { read, sets } = await loaded([unread_json(HEARTH, 9, 2, 7, 3)]);
		read.mark_read(PORCH, HEARTH, 9);
		sets[0]!.answer(9);
		await settle();
		assert.strictEqual(read.mentions(HEARTH), 0);
		assert.ok(!read.cord_has_mention(PORCH));
	});
});

describe('format_cord_chat_unread', () => {
	test('counts up to the cap less one, then says more', () => {
		assert.strictEqual(format_cord_chat_unread(1), '1');
		assert.strictEqual(format_cord_chat_unread(CORD_CHAT_UNREAD_COUNT_MAX - 1), '99');
		assert.strictEqual(format_cord_chat_unread(CORD_CHAT_UNREAD_COUNT_MAX), '99+');
	});
});
