import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_NOT_FOUND,
	type CordForumPostJson,
	type CordForumPostListOutput,
	type CordForumReadThroughOutput,
	type CordForumThreadJson,
	type CordForumThreadUnreadJson,
	type CordForumUnreadJson,
	type CordForumUnreadListOutput
} from '#lib/cord_action_specs.ts';
import { CORD_FORUM_MARK_INTERVAL } from '#lib/ui/cord_forum_mark_sender.ts';
import { CORD_FORUM_UNREAD_LOW, CordForumReadState } from '#lib/ui/cord_forum_read_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_forum_post, create_forum_thread, to_row_id } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const BOARD = '10000000-0000-4000-8000-000000000001' as Uuid;
const SHED = '10000000-0000-4000-8000-000000000002' as Uuid;
/** The signed-in actor. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;
/** Someone else in the cord. */
const MAL = '55555555-5555-4555-8555-555555555555' as Uuid;
/** The thread numbered `n`. */
const thread_id = (n: number): Uuid => to_row_id(n, 'aaaa');
const [T1, T2, T3] = [thread_id(1), thread_id(2), thread_id(3)];

type Api = ThrowingApi<FrontendActionsApi>;
type Method =
	| 'cord_forum_unread_list'
	| 'cord_forum_read_set'
	| 'cord_forum_read_through'
	| 'cord_forum_thread_read_through';

/** A call the test answers. */
interface Call {
	method: Method;
	input: any;
	answer: (output: any) => void;
	fail: (error: unknown) => void;
}

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A read state over an API the test answers by hand, and what it follows. */
const create_read_state = () => {
	const calls: Array<Call> = [];
	const hold = (method: Method) => (input: unknown) =>
		new Promise<any>((answer, fail) => {
			calls.push({ method, input, answer, fail });
		});
	const timers = new FakeTimers();
	const inputs = {
		cord_ids: [PORCH],
		subscribed: new Map<Uuid, number>(),
		visibility: { visible: true }
	};
	const read = new CordForumReadState({
		api: create_stub_api<Api>({
			cord_forum_unread_list: hold('cord_forum_unread_list'),
			cord_forum_read_set: hold('cord_forum_read_set'),
			cord_forum_read_through: hold('cord_forum_read_through'),
			cord_forum_thread_read_through: hold('cord_forum_thread_read_through')
		}),
		get_cord_ids: () => inputs.cord_ids,
		get_subscribed: () => inputs.subscribed,
		visibility: inputs.visibility,
		get_self_actor_id: () => ME,
		timers
	});
	const of = (method: Method) => calls.filter((c) => c.method === method);
	return { read, inputs, timers, calls, of };
};

const thread_json = (
	id: Uuid,
	seqs: Array<number>,
	has_more = false
): CordForumThreadUnreadJson => ({ thread_id: id, seqs, has_more, mentions: [] });

const space_json = (
	last_seq: number,
	threads: Array<CordForumThreadUnreadJson>,
	has_more = false,
	space_id = BOARD
): CordForumUnreadJson => ({ space_id, last_seq, threads, has_more });

/** A read state with `PORCH` subscribed and its unread list answered with `spaces`. */
const loaded = async (spaces: Array<CordForumUnreadJson>) => {
	const state = create_read_state();
	state.inputs.subscribed = new Map([[PORCH, 1]]);
	state.read.sync();
	const answer = async (next: Array<CordForumUnreadJson>): Promise<void> => {
		state.of('cord_forum_unread_list').at(-1)!.answer({ spaces: next });
		await settle();
	};
	await answer(spaces);
	return { ...state, answer };
};

/** Push the post numbered `seq` of thread `id`, with the thread as `thread` has it. */
const push = (
	read: CordForumReadState,
	seq: number,
	id: Uuid,
	overrides: Partial<CordForumPostJson> = {},
	space_id = BOARD,
	thread: Partial<CordForumThreadJson> = {}
): void =>
	read.receive_forum_event({
		cord_id: PORCH,
		space_id,
		thread: create_forum_thread(seq, { id, space_id, ...thread }),
		post: create_forum_post(seq, 1, 1, { thread_id: id, space_id, author_id: MAL, ...overrides })
	});

const DELETED = { deleted_at: '2026-01-01T00:00:00.000Z', body: '' } as Partial<CordForumPostJson>;

const post_page = (
	id: Uuid,
	seqs: Array<number>,
	unread: Array<number>,
	activity_seq: number,
	has_more = false
): CordForumPostListOutput => ({
	thread: create_forum_thread(1, { id, space_id: BOARD, activity_seq }),
	posts: seqs.map((seq) => create_forum_post(seq, 1, 1, { thread_id: id, space_id: BOARD })),
	has_more,
	unread,
	last_change: activity_seq
});

describe('CordForumReadState, what the rail shows', () => {
	test('a forum counts its threads with something unread, a thread its posts', async () => {
		const { read } = await loaded([
			space_json(9, [thread_json(T1, [2, 3]), thread_json(T2, [9])]),
			space_json(4, [], false, SHED)
		]);
		assert.deepEqual(read.space_unread(BOARD), {
			count: '2',
			mentions: false,
			words: '2 unread threads'
		});
		assert.isNull(read.space_unread(SHED));
		assert.strictEqual(read.thread_unread(BOARD, T1), '2');
		assert.isNull(read.thread_unread(BOARD, T3));
		assert.isTrue(read.cord_has_unread(PORCH));
		assert.isFalse(read.cord_has_unread(BARN));
		assert.isFalse(read.cord_has_mention(PORCH));
		read.mark_seen(BOARD, T2, [9]);
		assert.strictEqual(read.space_unread(BOARD)?.words, '1 unread thread');
	});

	test('a capped answer reads as the cap and more', async () => {
		const { read } = await loaded([space_json(9, [thread_json(T1, [2, 3], true)], true)]);
		assert.strictEqual(read.space_unread(BOARD)?.words, '100+ unread threads');
		assert.strictEqual(read.thread_unread(BOARD, T1), '100+');
	});

	test('nothing shows for a forum only its page has told of', async () => {
		const { read, answer } = await loaded([]);
		read.learn_posts(PORCH, BOARD, 0, post_page(T1, [1, 2], [2], 2));
		assert.strictEqual(read.thread_unread(BOARD, T1), '1');
		assert.isNull(read.space_unread(BOARD));
		read.reload(PORCH);
		await answer([space_json(2, [thread_json(T1, [2])])]);
		assert.strictEqual(read.space_unread(BOARD)?.count, '1');
	});
});

describe('CordForumReadState, what is pushed', () => {
	test("another's post is unread, once; the reader's own and a deleted one never are", async () => {
		const { read } = await loaded([space_json(5, [])]);
		push(read, 6, T1);
		push(read, 6, T1);
		push(read, 7, T1, { author_id: ME });
		push(read, 8, T1, DELETED);
		push(read, 8, T1);
		push(read, 9, T2, { author_id: null });
		assert.strictEqual(read.thread_unread(BOARD, T1), '1');
		assert.strictEqual(read.thread_unread(BOARD, T2), '1', "a purged author's is another's");
		push(read, 6, T1, DELETED);
		assert.isNull(read.thread_unread(BOARD, T1));
	});

	test('an edit makes nothing unread, whichever load is under way', async () => {
		const { read, answer } = await loaded([space_json(5, [thread_json(T1, [5])])]);
		const edited = { revision: 1, changed_seq: 9 };
		push(read, 3, T1, edited);
		push(read, 4, T2, edited);
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [5]);
		assert.isNull(read.thread_unread(BOARD, T2));
		// one unread stays so, once
		push(read, 5, T1, edited);
		assert.strictEqual(read.thread_unread(BOARD, T1), '1');
		// the edit of a post whose own push is late, or lost, says it's there
		push(read, 6, T2, edited);
		push(read, 6, T2);
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
		read.mark_seen(BOARD, T2, [6]);
		push(read, 6, T2, edited);
		assert.isNull(read.thread_unread(BOARD, T2));
		read.reload(PORCH);
		push(read, 2, T3, edited);
		await answer([space_json(6, [thread_json(T1, [5])])]);
		assert.isNull(read.thread_unread(BOARD, T3));
	});

	test('an edit in a thread a capped answer left out makes nothing unread', async () => {
		const { read } = await loaded([space_json(5, [thread_json(T1, [5])], true)]);
		push(read, 2, T2, { revision: 1, changed_seq: 9 });
		assert.isNull(read.thread_unread(BOARD, T2));
	});

	test('in a forum not loaded yet, a new post counts and an edit waits for the load', async () => {
		const { read } = await loaded([]);
		read.learn_posts(PORCH, BOARD, 0, post_page(T1, [1], [], 1));
		push(read, 4, T2, { revision: 1 });
		assert.isNull(read.thread_unread(BOARD, T2));
		push(read, 5, T2);
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
	});

	test('a lock or a pin leaves what is unread, and the last delete leaves nothing', async () => {
		const { read } = await loaded([space_json(6, [thread_json(T1, [5, 6]), thread_json(T2, [4])])]);
		const change = (overrides: Partial<CordForumThreadJson>): void =>
			read.receive_forum_event({
				cord_id: PORCH,
				space_id: BOARD,
				thread: create_forum_thread(3, {
					id: T1,
					space_id: BOARD,
					reply_count: 2,
					activity_seq: 6,
					...overrides
				}),
				post: null
			});
		change({ pinned: true, changed_seq: 7 });
		assert.strictEqual(read.thread_unread(BOARD, T1), '2');
		// whichever of its posts' deletes were missed
		change({ live_count: 0, changed_seq: 9 });
		assert.isNull(read.thread_unread(BOARD, T1));
		assert.strictEqual(read.space_unread(BOARD)?.count, '1');
	});

	test('what is heard during a load is taken over its answer', async () => {
		const { read, answer } = await loaded([space_json(5, [thread_json(T1, [5])])]);
		read.reload(PORCH);
		push(read, 6, T2);
		push(read, 5, T1, DELETED);
		await answer([space_json(5, [thread_json(T1, [5])])]);
		assert.isNull(read.thread_unread(BOARD, T1));
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
	});

	test('one for a forum not held loads its cord again, and counts', async () => {
		const { read, of, answer } = await loaded([space_json(5, [])]);
		push(read, 1, T3, {}, SHED);
		assert.strictEqual(of('cord_forum_unread_list').length, 2);
		push(read, 2, T3, {}, SHED);
		// what was asked for after the first push holds it, and may not the second
		await answer([space_json(5, []), space_json(1, [thread_json(T3, [1])], false, SHED)]);
		assert.strictEqual(read.thread_unread(SHED, T3), '2');
	});

	test('one for a cord out of the rail is nothing', async () => {
		const { read, inputs, of } = await loaded([space_json(5, [])]);
		inputs.cord_ids = [];
		read.sync();
		push(read, 6, T1);
		assert.isNull(read.space_unread(BOARD));
		assert.strictEqual(of('cord_forum_unread_list').length, 1);
	});
});

describe('CordForumReadState, loading again', () => {
	test("a load takes another tab's reading, and leaves a capped one's unnamed threads", async () => {
		const { read, answer } = await loaded([
			space_json(9, [thread_json(T1, [2, 3]), thread_json(T2, [9])])
		]);
		read.reload(PORCH);
		await answer([space_json(9, [thread_json(T1, [3])], true)]);
		assert.strictEqual(read.thread_unread(BOARD, T1), '1');
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
		read.reload(PORCH);
		await answer([space_json(9, [thread_json(T1, [3])])]);
		assert.isNull(read.thread_unread(BOARD, T2));
		assert.strictEqual(read.space_unread(BOARD)?.count, '1');
	});

	test('a forum the answer leaves out is forgotten, and its marks with it', async () => {
		const { read, answer, timers, of } = await loaded([space_json(9, [thread_json(T1, [2])])]);
		read.mark_seen(BOARD, T1, [2]);
		read.reload(PORCH);
		await answer([]);
		assert.isUndefined(read.thread(BOARD, T1));
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.strictEqual(of('cord_forum_read_set').length, 0);
	});

	test('being out of the cord ends the loading; a reset starts over', async () => {
		const { read, of, timers } = await loaded([space_json(9, [thread_json(T1, [2])])]);
		read.reload(PORCH);
		of('cord_forum_unread_list').at(-1)!.fail(rpc_error(ERROR_CORD_NOT_FOUND));
		await settle();
		assert.strictEqual(timers.pending_count, 0);
		read.mark_seen(BOARD, T1, [2]);
		read.reset();
		assert.isNull(read.space_unread(BOARD));
		assert.strictEqual(timers.pending_count, 0, 'the marks not sent went with the account');
		assert.strictEqual(of('cord_forum_unread_list').length, 3);
	});

	test('as the held ones of a capped answer run low, the rest load', async () => {
		const seqs = Array.from({ length: CORD_FORUM_UNREAD_LOW + 2 }, (_, i) => i + 1);
		const { read, of, timers } = await loaded([space_json(500, [thread_json(T1, seqs, true)])]);
		const send = async (): Promise<void> => {
			timers.advance(CORD_FORUM_MARK_INTERVAL);
			of('cord_forum_read_set').at(-1)!.answer({ ok: true });
			await settle();
		};
		read.mark_seen(BOARD, T1, [1]);
		await send();
		assert.strictEqual(of('cord_forum_unread_list').length, 1);
		read.mark_seen(BOARD, T1, [2]);
		assert.strictEqual(of('cord_forum_unread_list').length, 1, 'not before the server has it');
		await send();
		assert.strictEqual(of('cord_forum_unread_list').length, 2);
	});
});

describe('CordForumReadState, pages', () => {
	test('a page of posts says what is unread in its range, the last to the end', async () => {
		const { read } = await loaded([space_json(9, [thread_json(T1, [2, 3], true)])]);
		read.learn_posts(PORCH, BOARD, 0, post_page(T1, [1, 2, 3, 4], [3, 4], 9, true));
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [3, 4]);
		assert.strictEqual(read.thread_unread(BOARD, T1), '100+', 'more to come');
		read.learn_posts(PORCH, BOARD, 4, post_page(T1, [7, 9], [9], 9));
		assert.strictEqual(read.thread_unread(BOARD, T1), '3');
	});

	test('a page of threads names them all, the read ones too', async () => {
		const { read } = await loaded([
			space_json(9, [thread_json(T1, [2]), thread_json(T3, [4])], true)
		]);
		read.learn_threads(PORCH, BOARD, {
			threads: [T1, T2].map((id) => create_forum_thread(1, { id, activity_seq: 9 })),
			unread: [thread_json(T2, [8])],
			has_more: true,
			last_change: 9
		});
		assert.isNull(read.thread_unread(BOARD, T1));
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
		assert.strictEqual(read.thread_unread(BOARD, T3), '1', 'one not on the page stays');
	});

	test('a page of changes says of its own posts alone, never what lies between them', async () => {
		const { read } = await loaded([space_json(9, [thread_json(T1, [2, 3, 5])])]);
		read.learn_changed_posts(PORCH, BOARD, post_page(T1, [3, 11], [11], 11));
		// 3 was read elsewhere, 11 is new, and 2 and 5 aren't named
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [2, 5, 11]);
		// a deleted one, named read, never comes back
		read.learn_changed_posts(PORCH, BOARD, post_page(T1, [5], [], 11));
		push(read, 5, T1);
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [2, 11]);
	});
});

describe('CordForumReadState, marking', () => {
	test('what is seen counts at once and goes once, unread ones alone', async () => {
		const { read, of, timers } = await loaded([space_json(9, [thread_json(T1, [2, 3])])]);
		read.mark_seen(BOARD, T1, [1, 2]);
		read.mark_seen(BOARD, T1, [2]);
		read.mark_seen(BOARD, T2, [5]);
		assert.strictEqual(read.thread_unread(BOARD, T1), '1');
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(
			of('cord_forum_read_set').map((c) => c.input),
			[{ cord_id: PORCH, space_id: BOARD, thread_id: T1, seqs: [2] }]
		);
	});

	test('a page that hides sends what waits', async () => {
		const { read, inputs, of } = await loaded([space_json(9, [thread_json(T1, [2])])]);
		read.mark_seen(BOARD, T1, [2]);
		inputs.visibility.visible = false;
		read.sync();
		assert.strictEqual(of('cord_forum_read_set').length, 1);
	});

	test('an answer older than a mark brings nothing back', async () => {
		const { read, answer } = await loaded([space_json(9, [thread_json(T1, [2, 3])])]);
		read.reload(PORCH);
		read.mark_seen(BOARD, T1, [2]);
		await answer([space_json(9, [thread_json(T1, [2, 3])])]);
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [3]);
	});

	test('a forum is marked through the newest heard with none missing before it', async () => {
		const { read, of } = await loaded([space_json(5, [thread_json(T1, [2])])]);
		push(read, 8, T2);
		push(read, 6, T1, { author_id: ME });
		const marked = read.mark_space_read(BOARD);
		assert.isTrue(read.marking_space.loading(BOARD));
		const [call] = of('cord_forum_read_through');
		assert.deepEqual(call!.input, { cord_id: PORCH, space_id: BOARD, seq: 6 });
		// posted while it was pressed
		push(read, 9, T3);
		call!.answer({ read_seq: 6 });
		await marked;
		assert.isNull(read.thread_unread(BOARD, T1));
		assert.strictEqual(read.space_unread(BOARD)?.count, '2');
		push(read, 7, T1);
		const again = read.mark_space_read(BOARD);
		assert.strictEqual(of('cord_forum_read_through')[1]!.input.seq, 9, 'the gap closed');
		of('cord_forum_read_through')[1]!.answer({ read_seq: 9 });
		await again;
		assert.isNull(read.space_unread(BOARD));
	});

	test('more read already than named drops what is held up to it, late pushes too', async () => {
		const { read, of } = await loaded([space_json(5, [thread_json(T1, [2])])]);
		push(read, 7, T1);
		const marked = read.mark_space_read(BOARD);
		of('cord_forum_read_through')[0]!.answer({ read_seq: 8 });
		await marked;
		push(read, 6, T2);
		assert.isNull(read.space_unread(BOARD));
		push(read, 9, T2);
		assert.strictEqual(read.space_unread(BOARD)?.count, '1');
	});

	test('a capped forum marked read loads again, for what was not held', async () => {
		const { read, of } = await loaded([space_json(5, [thread_json(T1, [2])], true)]);
		const marked = read.mark_space_read(BOARD);
		of('cord_forum_read_through')[0]!.answer({ read_seq: 5 });
		await marked;
		assert.isNull(read.space_unread(BOARD));
		assert.strictEqual(of('cord_forum_unread_list').length, 2);
	});

	test('a thread marked read keeps what is past it, and sends no mark it covers', async () => {
		const { read, of, timers } = await loaded([
			space_json(9, [thread_json(T1, [2, 3, 8]), thread_json(T2, [4])])
		]);
		read.mark_seen(BOARD, T1, [2]);
		const marked = read.mark_thread_read(PORCH, BOARD, T1, 5);
		of('cord_forum_thread_read_through')[0]!.answer({ read_seq: 5 });
		await marked;
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [8]);
		assert.strictEqual(read.thread_unread(BOARD, T2), '1');
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.strictEqual(of('cord_forum_read_set').length, 0);
	});

	test('a forum marked read under a newer, capped answer keeps what that left out', async () => {
		const { read, of, answer } = await loaded([space_json(4, [thread_json(T1, [1, 2, 3, 4])])]);
		read.reload(PORCH);
		const marked = read.mark_space_read(BOARD);
		// 5 was posted and not heard, and the answer stops short of it
		await answer([space_json(6, [thread_json(T1, [1, 2, 3, 4], true)])]);
		const [call] = of('cord_forum_read_through');
		assert.strictEqual(call!.input.seq, 4);
		call!.answer({ read_seq: 4 });
		await marked;
		await answer([space_json(6, [thread_json(T1, [5])])]);
		assert.deepEqual(read.thread(BOARD, T1)?.seqs, [5]);
	});

	test('marking a thread read loads the rest of a capped forum as its threads run low', async () => {
		const threads = Array.from({ length: CORD_FORUM_UNREAD_LOW + 1 }, (_, i) =>
			thread_json(thread_id(i + 1), [i + 1])
		);
		const { read, of } = await loaded([space_json(500, threads, true)]);
		const marked = read.mark_thread_read(PORCH, BOARD, T1, 1);
		assert.strictEqual(of('cord_forum_unread_list').length, 1);
		of('cord_forum_thread_read_through')[0]!.answer({ read_seq: 1 });
		await marked;
		assert.strictEqual(of('cord_forum_unread_list').length, 2);
	});

	test('a failure marks nothing, and says so in its slot', async () => {
		const { read, of } = await loaded([space_json(9, [thread_json(T1, [2])])]);
		const marked = read.mark_space_read(BOARD);
		of('cord_forum_read_through')[0]!.fail(new Error('lost'));
		await marked;
		assert.isNotNull(read.marking_space.error(BOARD));
		assert.strictEqual(read.space_unread(BOARD)?.count, '1');
	});

	test('a forum not loaded yet has nothing to name', async () => {
		const { read, calls } = create_read_state();
		await read.mark_space_read(BOARD);
		assert.strictEqual(calls.length, 0);
	});
});

/** A seeded generator of numbers in `[0, 1)` (mulberry32). */
const create_random = (seed: number): (() => number) => {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
};

/**
 * A forum on a server, by the server's own rules stated plainly: who wrote
 * each post, and what's deleted and read. Its lists are capped low, so a
 * short run meets the caps.
 */
class ModelForum {
	readonly posts: Array<{ seq: number; thread: Uuid; own: boolean; deleted: boolean }> = [];
	readonly read: Set<number> = new Set();
	readonly threads_max: number;
	readonly seqs_max: number;

	constructor(threads_max: number, seqs_max: number) {
		this.threads_max = threads_max;
		this.seqs_max = seqs_max;
	}

	get last_seq(): number {
		return this.posts.length;
	}

	unread(thread: Uuid): Array<number> {
		return this.posts
			.filter((p) => p.thread === thread && !p.own && !p.deleted && !this.read.has(p.seq))
			.map((p) => p.seq);
	}

	/** The threads, the most recently active first. */
	threads(): Array<Uuid> {
		return [...new Set(this.posts.map((p) => p.thread).reverse())];
	}

	activity_seq(thread: Uuid): number {
		return this.posts.findLast((p) => p.thread === thread)!.seq;
	}

	thread_unread(thread: Uuid): CordForumThreadUnreadJson {
		const seqs = this.unread(thread);
		return thread_json(thread, seqs.slice(0, this.seqs_max), seqs.length > this.seqs_max);
	}

	unread_list(): CordForumUnreadListOutput {
		const all = this.threads().filter((t) => this.unread(t).length);
		return {
			spaces: [
				space_json(
					this.last_seq,
					all.slice(0, this.threads_max).map((t) => this.thread_unread(t)),
					all.length > this.threads_max
				)
			]
		};
	}

	/** Mark read through `seq`, in one thread or all; what that answers. */
	read_through(seq: number, thread: Uuid | null): CordForumReadThroughOutput {
		const reached = Math.min(seq, this.last_seq);
		for (const p of this.posts) {
			if (p.seq <= reached && (!thread || p.thread === thread)) this.read.add(p.seq);
		}
		return { read_seq: reached };
	}

	answer({ method, input }: Call): unknown {
		switch (method) {
			case 'cord_forum_unread_list':
				return this.unread_list();
			case 'cord_forum_read_set':
				for (const seq of input.seqs) this.read.add(seq);
				return { ok: true };
			case 'cord_forum_read_through':
				return this.read_through(input.seq, null);
			case 'cord_forum_thread_read_through':
				return this.read_through(input.seq, input.thread_id);
		}
	}
}

describe('CordForumReadState against a model', () => {
	/** One run: random steps, then everything settles, and the two must agree. */
	const run = async (seed: number): Promise<void> => {
		const random = create_random(seed);
		const int = (n: number): number => Math.floor(random() * n);
		const forum = new ModelForum(random() < 0.5 ? 2 : 100, random() < 0.5 ? 3 : 100);
		const { read, inputs, timers, calls } = create_read_state();
		const threads = Array.from({ length: 5 }, (_, i) => thread_id(i + 1));
		/** What's been pushed and not yet heard, each with its post and thread as they then stood. */
		const pushes: Array<{
			seq: number;
			post: Partial<CordForumPostJson>;
			thread: Partial<CordForumThreadJson>;
		}> = [];
		/** Pages read and not yet taken. */
		const pages: Array<() => void> = [];
		/** Calls the server has answered, its answer on the way. */
		const answered: Array<{ call: Call; output: unknown }> = [];
		/** What this tab has marked by seeing it. */
		const seen: Set<number> = new Set();
		let token = 1;

		const tell = (seq: number, revision: number): void => {
			const { thread, own, deleted } = forum.posts[seq - 1]!;
			const standing = forum.posts.filter((p) => p.thread === thread && !p.deleted).length;
			pushes.push({
				seq,
				post: { author_id: own ? ME : MAL, revision, ...(deleted && DELETED) },
				thread: { activity_seq: forum.activity_seq(thread), live_count: standing }
			});
		};
		const deliver = ({ seq, post, thread }: (typeof pushes)[number]): void =>
			push(read, seq, forum.posts[seq - 1]!.thread, post, BOARD, thread);
		const arrive = ({ call, output }: { call: Call; output: unknown }): void => call.answer(output);
		const take = <T>(from: Array<T>): T | undefined => from.splice(int(from.length), 1)[0];
		const serve = (call: Call | undefined): void => {
			if (!call) return;
			answered.push({ call, output: forum.answer(call) });
		};
		const subscribe = (): void => {
			inputs.subscribed = new Map([[PORCH, token++]]);
			read.sync();
		};

		const steps: Array<() => void> = [
			() => {
				const seq = forum.last_seq + 1;
				forum.posts.push({
					seq,
					thread: threads[int(threads.length)]!,
					own: random() < 0.2,
					deleted: false
				});
				tell(seq, 0);
			},
			() => {
				const p = forum.posts[int(forum.posts.length)];
				if (!p) return;
				p.deleted = true;
				tell(p.seq, 1);
			},
			// an edit, of a post read or not
			() => {
				const p = forum.posts[int(forum.posts.length)];
				if (p && !p.deleted) tell(p.seq, 1);
			},
			// any order, some of them twice
			() => {
				const pushed = take(pushes);
				if (!pushed) return;
				if (random() < 0.2) pushes.push(pushed);
				deliver(pushed);
			},
			() => serve(take(calls)),
			() => {
				const answer = take(answered);
				if (answer) arrive(answer);
			},
			() => take(pages)?.(),
			// this tab sees some
			() => {
				const thread = threads[int(threads.length)]!;
				const seqs = (read.thread(BOARD, thread)?.seqs ?? []).filter(() => random() < 0.5);
				read.mark_seen(BOARD, thread, seqs);
				for (const seq of seqs) seen.add(seq);
			},
			// another tab does
			() => {
				const p = forum.posts[int(forum.posts.length)];
				if (p) forum.read.add(p.seq);
			},
			() => timers.advance(int(CORD_FORUM_MARK_INTERVAL * 3)),
			() => void read.mark_space_read(BOARD),
			() =>
				void read.mark_thread_read(
					PORCH,
					BOARD,
					threads[int(threads.length)]!,
					int(forum.last_seq + 1)
				),
			() => read.reload(PORCH),
			() => {
				inputs.visibility.visible = !inputs.visibility.visible;
				read.sync();
			},
			// a page of a thread's posts
			() => {
				const thread = threads[int(threads.length)]!;
				const all = forum.posts.filter((p) => p.thread === thread).map((p) => p.seq);
				if (!all.length) return;
				const after = random() < 0.5 ? 0 : int(forum.last_seq + 1);
				const rest = all.filter((seq) => seq > after);
				const seqs = rest.slice(0, 1 + int(4));
				const page = post_page(
					thread,
					seqs,
					forum.unread(thread).filter((seq) => seqs.includes(seq)),
					forum.activity_seq(thread),
					rest.length > seqs.length
				);
				pages.push(() => read.learn_posts(PORCH, BOARD, after, page));
			},
			// a page of threads
			() => {
				const page = forum.threads().slice(0, 1 + int(4));
				const output = {
					threads: page.map((id) =>
						create_forum_thread(1, { id, activity_seq: forum.activity_seq(id) })
					),
					unread: page.map((t) => forum.thread_unread(t)).filter((t) => t.seqs.length),
					has_more: false,
					last_change: 0
				};
				pages.push(() => read.learn_threads(PORCH, BOARD, output));
			},
			// the connection drops, with what was on its way on it, and comes back
			() => {
				if (random() < 0.7) return;
				inputs.subscribed = new Map();
				read.sync();
				pushes.length = 0;
				pages.length = 0;
				for (const { call } of answered.splice(0)) call.fail(new Error('lost'));
				for (const call of calls.splice(0)) {
					// the server may have it all the same
					if (random() < 0.5) forum.answer(call);
					call.fail(new Error('lost'));
				}
				subscribe();
			}
		];

		subscribe();
		for (let i = 0; i < 70; i++) {
			steps[int(steps.length)]!();
			await settle();
			for (const thread of threads) {
				for (const seq of read.thread(BOARD, thread)?.seqs ?? []) {
					assert.isFalse(seen.has(seq), `seed ${seed}, step ${i}: ${seq} was seen and came back`);
					assert.isFalse(forum.posts[seq - 1]!.own, `seed ${seed}, step ${i}: ${seq} is its own`);
				}
			}
		}

		// everything arrives, and a last load is taken
		inputs.visibility.visible = true;
		read.sync();
		for (const last of [false, true]) {
			for (const pushed of pushes.splice(0)) deliver(pushed);
			for (const page of pages.splice(0)) page();
			if (last) read.reload(PORCH);
			for (let quiet = 0; quiet < 3;) {
				for (const answer of answered.splice(0)) arrive(answer);
				const waiting = calls.splice(0);
				for (const call of waiting) call.answer(forum.answer(call));
				await settle();
				timers.advance(60_000);
				quiet = waiting.length ? 0 : quiet + 1;
			}
		}

		const { threads: list, has_more } = forum.unread_list().spaces[0]!;
		const held = threads.filter((t) => read.thread(BOARD, t)?.has_unread);
		if (!has_more) {
			assert.sameMembers(
				held,
				list.map((t) => t.thread_id),
				`seed ${seed}: the threads`
			);
		}
		assert.strictEqual(
			read.space_unread(BOARD)?.count ?? '0',
			has_more ? '100+' : String(list.length),
			`seed ${seed}: the rail`
		);
		const listed = new Set(list.map((t) => t.thread_id));
		for (const t of held) {
			// one a capped list leaves out may have been read elsewhere since
			if (!listed.has(t)) continue;
			const thread = read.thread(BOARD, t)!;
			const unread = forum.unread(t);
			if (thread.has_more) {
				assert.includeMembers(unread, thread.seqs, `seed ${seed}: some of a thread's`);
			} else {
				assert.deepEqual(thread.seqs, unread, `seed ${seed}: a thread's`);
			}
		}
		for (const seq of seen) assert.isTrue(forum.read.has(seq), `seed ${seed}: ${seq} never sent`);
	};

	test('in any order of pushes, loads, pages, marks, and reconnects, the two agree', async () => {
		for (let seed = 1; seed <= 500; seed++) await run(seed);
	});
});
