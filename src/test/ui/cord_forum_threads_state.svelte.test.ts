import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_FORUM_THREAD_LIST_LIMIT_MAX,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordForumPostJson,
	type CordForumThreadCreateOutput,
	type CordForumThreadJson,
	type CordForumThreadListOutput,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CordForumThreadsState } from '#lib/ui/cord_forum_threads_state.svelte.ts';
import {
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_UNKNOWN_MESSAGE,
	CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE,
	CORD_FORUM_THREAD_TITLE_RULE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';

import { cord_error_text } from './cord_error_text.ts';
import {
	create_forum_hold,
	create_forum_thread,
	create_opening_post,
	to_row_id as id
} from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const GARDEN = '22222222-2222-4222-8222-222222222222' as Uuid;
const SHED = '33333333-3333-4333-8333-333333333333' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
const BEA = '66666666-6666-4666-8666-666666666666' as Uuid;

/** The thread of `GARDEN` numbered `seq`, by ada. */
const thread = (seq: number, overrides: Partial<CordForumThreadJson> = {}): CordForumThreadJson =>
	create_forum_thread(seq, { space_id: GARDEN, author_id: ADA, ...overrides });

/** The opening post a create under `nonce` answers for `t`, by ada. */
const opening = (t: CordForumThreadJson, nonce: string): CordForumPostJson =>
	create_opening_post(t, { author_id: ADA, nonce });

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_forum_thread_list']>[0];
type ChangeListInput = Parameters<Api['cord_forum_thread_change_list']>[0];
type CreateInput = Parameters<Api['cord_forum_thread_create']>[0];

/** A page as a test answers it: `last_change` the newest of its threads' when left out. */
type HeldPage = Omit<CordForumThreadListOutput, 'unread' | 'last_change'> & {
	last_change?: number;
};

/**
 * An API whose answers the test gives by hand, in call order: the reads, the
 * list's (`cord_forum_thread_list`) and a catch-up's
 * (`cord_forum_thread_change_list`) in one list, and the creates.
 */
const create_held_api = () => {
	const lists: Array<{
		method: 'cord_forum_thread_list' | 'cord_forum_thread_change_list';
		input: Partial<ListInput & ChangeListInput>;
		signal: AbortSignal | undefined;
		/** Answers the page, nothing on it unread. */
		answer: (output: HeldPage) => void;
		fail: (error: unknown) => void;
	}> = [];
	const creates: Array<{
		input: CreateInput;
		answer: (output: CordForumThreadCreateOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const read =
		(method: 'cord_forum_thread_list' | 'cord_forum_thread_change_list') =>
		(input: ListInput | ChangeListInput, options?: { signal?: AbortSignal }) =>
			new Promise<CordForumThreadListOutput>((resolve, reject) => {
				lists.push({
					method,
					input,
					signal: options?.signal,
					answer: ({ threads, has_more, last_change }) =>
						resolve({
							threads,
							has_more,
							unread: [],
							last_change: last_change ?? Math.max(0, ...threads.map((t) => t.changed_seq))
						}),
					fail: reject
				});
			});
	const api = create_stub_api<Api>({
		cord_forum_thread_list: read('cord_forum_thread_list'),
		cord_forum_thread_change_list: read('cord_forum_thread_change_list'),
		cord_forum_thread_create: (input: CreateInput) =>
			new Promise<CordForumThreadCreateOutput>((resolve, reject) => {
				creates.push({ input, answer: resolve, fail: reject });
			})
	});
	return { api, lists, creates };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const titles = (state: CordForumThreadsState): Array<string> => state.threads.map((t) => t.title);

/** A state over a held API, its first page of `threads` loaded in `order`. */
const open = async (
	threads: Array<CordForumThreadJson>,
	has_more: boolean,
	order: 'activity' | 'new' = 'activity'
) => {
	const held = create_held_api();
	let nonces = 0;
	const gone = { count: 0 };
	const held_holds: Array<CordHoldJson> = [];
	const state = new CordForumThreadsState({
		api: held.api,
		cord_id: PORCH,
		space_id: GARDEN,
		create_nonce: () => `nonce${++nonces}`,
		on_space_gone: () => gone.count++,
		on_held: (hold) => held_holds.push(hold)
	});
	const fetched = state.fetch(order);
	held.lists[0]!.answer({ threads, has_more });
	await fetched;
	return { ...held, state, gone, held_holds };
};

describe('CordForumThreadsState listing', () => {
	test('loads the first page in the order asked', async () => {
		const { state, lists } = await open([thread(3), thread(2)], false);
		assert.deepEqual(lists[0]!.input, { cord_id: PORCH, space_id: GARDEN, order: 'activity' });
		assert.isTrue(state.loaded);
		assert.deepEqual(titles(state), ['t3', 't2']);
		assert.isFalse(state.has_more);
	});

	test('every page read is told of, the catch-up’s too', async () => {
		const { api, lists } = create_held_api();
		const pages: Array<Array<string>> = [];
		const state = new CordForumThreadsState({
			api,
			cord_id: PORCH,
			space_id: GARDEN,
			on_page: (page) => pages.push(page.threads.map((t) => t.title))
		});
		const fetched = state.fetch('activity');
		lists[0]!.answer({ threads: [thread(9)], has_more: true });
		await fetched;
		const more = state.load_more();
		lists[1]!.answer({ threads: [thread(4)], has_more: false });
		await more;
		const caught = state.catch_up();
		lists[2]!.answer({ threads: [thread(10), thread(9)], has_more: false });
		await caught;
		assert.deepEqual(pages, [['t9'], ['t4'], ['t10', 't9']]);
		state.dispose();
	});

	test('the activity order pages past the last thread’s pinned and activity_seq', async () => {
		const { state, lists } = await open(
			[thread(9, { pinned: true }), thread(5, { activity_seq: 12 })],
			true
		);
		const more = state.load_more();
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			order: 'activity',
			before_pinned: false,
			before_activity_seq: 12
		});
		lists[1]!.answer({ threads: [thread(4)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t9', 't5', 't4']);
		assert.isFalse(state.has_more);
	});

	test('the new order pages below the last thread’s seq', async () => {
		const { state, lists } = await open([thread(9), thread(7, { activity_seq: 20 })], true, 'new');
		const more = state.load_more();
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			order: 'new',
			before_seq: 7
		});
		lists[1]!.answer({ threads: [thread(6)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t9', 't7', 't6']);
	});

	test('a thread seen twice keeps its place, taking the copy with more activity', async () => {
		const { state, lists } = await open([thread(9), thread(8)], true);
		const more = state.load_more();
		lists[1]!.answer({
			threads: [thread(8, { activity_seq: 30, reply_count: 2 }), thread(7)],
			has_more: false
		});
		await more;
		assert.deepEqual(titles(state), ['t9', 't8', 't7']);
		assert.strictEqual(state.threads[1]!.reply_count, 2);
		// an older copy changes nothing
		const again = state.fetch('activity');
		lists[2]!.answer({ threads: [thread(9), thread(9)], has_more: false });
		await again;
		assert.deepEqual(titles(state), ['t9']);
	});

	test('loads no more while a page is loading or none is left', async () => {
		const { state, lists } = await open([thread(9)], true);
		void state.load_more();
		void state.load_more();
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer({ threads: [], has_more: false });
		await settle();
		await state.load_more();
		assert.strictEqual(lists.length, 2);
	});

	test('switching the order forgets the threads and drops the old order’s answers', async () => {
		const { state, lists } = await open([thread(9)], true);
		const more = state.load_more();
		const switched = state.fetch('new');
		assert.strictEqual(state.order, 'new');
		assert.isFalse(state.loaded);
		assert.deepEqual(state.threads, []);
		// the activity order's later page lands after the switch
		lists[1]!.answer({ threads: [thread(1)], has_more: false });
		await more;
		assert.deepEqual(state.threads, []);
		lists[2]!.answer({ threads: [thread(5), thread(4)], has_more: true });
		await switched;
		assert.deepEqual(titles(state), ['t5', 't4']);
		assert.isTrue(state.has_more);
	});

	test('a later page asked before the first page is read again is dropped', async () => {
		const { state, lists } = await open([thread(9), thread(8)], true);
		const more = state.load_more();
		const again = state.fetch('activity');
		lists[2]!.answer({ threads: [thread(10), thread(9)], has_more: true });
		await again;
		// read after the old first page's last thread, it would follow the wrong cursor
		lists[1]!.answer({ threads: [thread(7)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t10', 't9']);
		assert.isTrue(state.has_more);
	});

	test('a space gone is told once', async () => {
		const { api, lists } = create_held_api();
		const gone = { count: 0 };
		const state = new CordForumThreadsState({
			api,
			cord_id: PORCH,
			space_id: GARDEN,
			on_space_gone: () => gone.count++
		});
		const first = state.fetch('activity');
		lists[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await first;
		assert.strictEqual(gone.count, 1);
		assert.strictEqual(
			cord_error_text(state.list.error),
			"That space is gone, or isn't open to you."
		);
		const again = state.fetch('new');
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await again;
		assert.strictEqual(gone.count, 1);
	});

	test('closing aborts the page on its way, and its late answer changes nothing', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadsState({ api, cord_id: PORCH, space_id: GARDEN });
		const fetched = state.fetch('activity');
		state.dispose();
		assert.isTrue(lists[0]!.signal?.aborted);
		lists[0]!.answer({ threads: [thread(1)], has_more: false });
		await fetched;
		assert.isFalse(state.loaded);
		assert.deepEqual(state.threads, []);

		const open_one = await open([thread(9)], true);
		const more = open_one.state.load_more();
		open_one.state.dispose();
		assert.isTrue(open_one.lists[1]!.signal?.aborted);
		open_one.lists[1]!.answer({ threads: [thread(8)], has_more: false });
		await more;
		assert.deepEqual(titles(open_one.state), ['t9']);
		assert.isTrue(open_one.state.has_more);
	});
});

describe('CordForumThreadsState starting a thread', () => {
	test('refuses a title or a post the server would refuse, sending nothing', async () => {
		const { state, creates } = await open([], false);
		assert.deepEqual(state.start_thread(' \t', 'hello'), {
			ok: false,
			message: CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE
		});
		assert.deepEqual(state.start_thread('title', ' \n'), {
			ok: false,
			message: CORD_FORUM_POST_EMPTY_MESSAGE
		});
		assert.strictEqual(creates.length, 0);
	});

	test('sends the title and post trimmed, and lists the thread after the pinned ones', async () => {
		const { state, creates } = await open([thread(9, { pinned: true }), thread(5)], false);
		const sent = state.start_thread('  a title ', '\n hello \n');
		// the form keeps what was written until the thread lands
		assert.isTrue(sent.ok && sent.keep);
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			title: 'a title',
			body: 'hello',
			nonce: 'nonce1'
		});
		const started = thread(10);
		creates[0]!.answer({ outcome: 'written', thread: started, post: opening(started, 'nonce1') });
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		assert.strictEqual(settled?.ok && settled.thread?.id, started.id);
		assert.deepEqual(titles(state), ['t9', 't10', 't5']);
	});

	test('a thread waiting for approval settles as sent, with no thread, lists nowhere, and hands its hold over', async () => {
		const { state, creates, held_holds } = await open(
			[thread(9, { pinned: true }), thread(5)],
			false
		);
		const sent = state.start_thread('a title', 'hello');
		const hold = create_forum_hold(1, id(9), id(9), {
			parent_id: null,
			thread_id: null,
			title: 'a title',
			nonce: 'nonce1'
		});
		creates[0]!.answer({ outcome: 'waiting', hold });
		const settled = sent.ok ? await sent.settled : null;
		assert.deepEqual(settled, { ok: true, thread: null });
		assert.deepEqual(held_holds, [hold]);
		assert.deepEqual(titles(state), ['t9', 't5']);
		// it landed: the same words again are a new thread
		state.start_thread('a title', 'hello');
		assert.notStrictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
	});

	test('in the new order a thread started lists first', async () => {
		const { state, creates } = await open([thread(9, { pinned: true }), thread(5)], false, 'new');
		const sent = state.start_thread('a title', 'hello');
		const started = thread(10);
		creates[0]!.answer({ outcome: 'written', thread: started, post: opening(started, 'nonce1') });
		if (sent.ok) await sent.settled;
		assert.deepEqual(titles(state), ['t10', 't9', 't5']);
	});

	test('a start whose outcome is unknown is sent again under its nonce, a fresh one after it lands', async () => {
		const { state, creates } = await open([], false);
		const first = state.start_thread('a title', 'hello');
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		const lost = first.ok ? await first.settled : null;
		assert.deepEqual(lost, {
			ok: false,
			status: 'unknown',
			message: CORD_FORUM_POST_UNKNOWN_MESSAGE
		});
		// unchanged, the retry repeats the nonce
		const retry = state.start_thread('a title', 'hello');
		assert.strictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
		const started = thread(1);
		creates[1]!.answer({
			outcome: 'written',
			thread: started,
			post: opening(started, creates[1]!.input.nonce)
		});
		if (retry.ok) await retry.settled;
		// the next thread, even with the same words, is a new one
		state.start_thread('a title', 'hello');
		assert.notStrictEqual(creates[2]!.input.nonce, creates[0]!.input.nonce);
	});

	test('a refused start keeps its nonce for the same words, and changed words take a fresh one', async () => {
		const { state, creates } = await open([], false);
		const first = state.start_thread('a title', 'hello');
		creates[0]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_TITLE_INVALID));
		const refused = first.ok ? await first.settled : null;
		assert.deepEqual(refused, {
			ok: false,
			status: 'failed',
			message: CORD_FORUM_THREAD_TITLE_RULE
		});
		state.start_thread('a title', 'hello');
		assert.strictEqual(creates[1]!.input.nonce, 'nonce1');
		state.start_thread('a title', 'hello, edited');
		assert.strictEqual(creates[2]!.input.nonce, 'nonce2');
	});

	test('a start refused because the space is gone tells so', async () => {
		const { state, creates, gone } = await open([], false);
		const sent = state.start_thread('a title', 'hello');
		creates[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		if (sent.ok) await sent.settled;
		assert.strictEqual(gone.count, 1);
	});

	test('a start answered after the page closed settles, listing nothing and telling nothing', async () => {
		const landed = await open([thread(1)], false);
		const sent = landed.state.start_thread('a title', 'hello');
		landed.state.dispose();
		const started = thread(2);
		landed.creates[0]!.answer({
			outcome: 'written',
			thread: started,
			post: opening(started, 'nonce1')
		});
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		assert.deepEqual(titles(landed.state), ['t1']);
		assert.deepEqual(landed.state.changed, []);

		const refused = await open([thread(1)], false);
		const late = refused.state.start_thread('a title', 'hello');
		refused.state.dispose();
		refused.creates[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		assert.isFalse(late.ok && (await late.settled).ok);
		assert.strictEqual(refused.gone.count, 0);
	});
});

/** A state signed in as ada on fake timers, its first page of `threads` loaded in `order`. */
const open_live = async (
	threads: Array<CordForumThreadJson>,
	has_more: boolean,
	order: 'activity' | 'new' = 'activity',
	held_nonces: ReadonlySet<string> = new Set()
) => {
	const held = create_held_api();
	const timers = new FakeTimers();
	let nonces = 0;
	const gone = { count: 0 };
	const state = new CordForumThreadsState({
		api: held.api,
		cord_id: PORCH,
		space_id: GARDEN,
		timers,
		create_nonce: () => `nonce${++nonces}`,
		get_self_actor_id: () => ADA,
		on_space_gone: () => gone.count++,
		is_held_create: (p) => held_nonces.has(p.nonce)
	});
	const fetched = state.fetch(order);
	held.lists[0]!.answer({ threads, has_more });
	await fetched;
	return { ...held, state, timers, gone };
};

/** Push `t` with the post that last moved it: bea's reply, or with `nonce` its opening post. */
const push = (
	state: CordForumThreadsState,
	t: CordForumThreadJson,
	opened?: { nonce: string; author_id?: Uuid }
): void => {
	const post: CordForumPostJson = opened
		? { ...opening(t, opened.nonce), author_id: opened.author_id ?? ADA }
		: {
				...opening(t, 'bea'),
				id: id(1000 + t.activity_seq),
				parent_id: t.id,
				depth: 1,
				seq: t.activity_seq,
				author_id: BEA
			};
	state.receive({ cord_id: PORCH, space_id: t.space_id, thread: t, post });
};

/** The thread numbered `seq` after `reply_count` replies, the last at `activity_seq`. */
const bumped = (
	seq: number,
	activity_seq: number,
	reply_count: number,
	overrides: Partial<CordForumThreadJson> = {}
): CordForumThreadJson => thread(seq, { activity_seq, reply_count, ...overrides });

const changed = (state: CordForumThreadsState): Array<number> =>
	state.changed.map((thread_id) => Number(thread_id.slice(-12)));

const changed_new = (state: CordForumThreadsState): Array<number> =>
	[...state.changed_new].map((thread_id) => Number(thread_id.slice(-12)));

const changed_active = (state: CordForumThreadsState): Array<number> =>
	[...state.changed_active].map((thread_id) => Number(thread_id.slice(-12)));

describe('CordForumThreadsState telling new threads from new replies', () => {
	test('a thread started since is new, replies and all, until it’s shown', async () => {
		const { state } = await open_live([thread(3), thread(2)], false);
		push(state, thread(4));
		assert.deepEqual(changed_new(state), [4]);
		push(state, bumped(4, 5, 1));
		push(state, bumped(2, 6, 1));
		assert.deepEqual(changed(state), [2, 4]);
		assert.deepEqual(changed_new(state), [4]);
		state.apply_order();
		assert.deepEqual(changed_new(state), []);
		push(state, bumped(3, 7, 1));
		push(state, bumped(4, 8, 2));
		assert.deepEqual(changed(state), [4, 3]);
		assert.deepEqual(changed_new(state), []);
	});

	test('an old one bumped up from below the pages loaded isn’t', async () => {
		// the last has a reply newer than any thread
		const { state } = await open_live([bumped(3, 9, 1), thread(7)], true);
		push(state, bumped(8, 10, 1));
		push(state, bumped(1, 11, 4));
		assert.deepEqual(changed(state), [1, 8]);
		assert.deepEqual(changed_new(state), []);
		push(state, thread(12));
		assert.deepEqual(changed_new(state), [12]);
	});

	test('one only a catch-up finds is, though the list has read past it', async () => {
		const { state, lists } = await open_live([thread(3)], false);
		const caught = state.catch_up();
		lists[1]!.answer({ threads: [bumped(4, 5, 1), thread(3)], has_more: false });
		await caught;
		push(state, bumped(4, 6, 2));
		assert.deepEqual(changed_new(state), [4]);
	});

	test('every one is in the newest order, and the first in an empty forum', async () => {
		const newest = await open_live([thread(3)], false, 'new');
		push(newest.state, bumped(3, 4, 1));
		push(newest.state, thread(5));
		assert.deepEqual(changed(newest.state), [5]);
		assert.deepEqual(changed_new(newest.state), [5]);
		const empty = await open_live([], false);
		push(empty.state, thread(1));
		assert.deepEqual(changed_new(empty.state), [1]);
	});

	test('a first page of only pinned threads reads the most active unpinned one beside it', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadsState({ api, cord_id: PORCH, space_id: GARDEN });
		const fetched = state.fetch('activity');
		lists[0]!.answer({ threads: [thread(2, { pinned: true })], has_more: true });
		await settle();
		assert.isFalse(state.loaded, 'not shown until it knows what was there');
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			order: 'activity',
			before_pinned: true,
			before_activity_seq: 0,
			limit: 1
		});
		lists[1]!.answer({ threads: [bumped(5, 9, 3)], has_more: true });
		await fetched;
		assert.deepEqual(titles(state), ['t2']);
		const more = state.load_more();
		lists[2]!.answer({ threads: [bumped(5, 9, 3)], has_more: true });
		await more;
		// an old one from below, bumped, isn't new, though its seq is past the pinned one's
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: bumped(7, 10, 1), post: null });
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: thread(11), post: null });
		assert.deepEqual(changed(state), [11, 7]);
		assert.deepEqual(changed_new(state), [11]);
		// the new order's first page needs no other read
		void state.fetch('new');
		lists[3]!.answer({ threads: [thread(2, { pinned: true })], has_more: true });
		await settle();
		assert.strictEqual(lists.length, 4);
		state.dispose();
	});

	test('a thread only a pin or an unpin moved has nothing new; replies and new threads do', async () => {
		const { state } = await open_live([thread(5), thread(4), thread(3)], true);
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: thread(3, { pinned: true, changed_seq: 6 }),
			post: null
		});
		assert.deepEqual(changed(state), [3]);
		assert.deepEqual(changed_active(state), []);
		push(state, bumped(4, 7, 1));
		assert.deepEqual(changed(state), [3, 4]);
		assert.deepEqual(changed_active(state), [4]);
		push(state, thread(8), { nonce: 'theirs', author_id: BEA });
		assert.deepEqual(changed_active(state), [8, 4]);
		assert.deepEqual(changed_new(state), [8]);
		state.apply_order();
		assert.deepEqual(changed_active(state), []);
		// once shown, a later reply is new again, and only that
		push(state, bumped(5, 9, 1));
		assert.deepEqual(changed_active(state), [5]);
	});

	test('a thread a press moved is placed anew: pinning it later says nothing new', async () => {
		const { state } = await open_live([thread(5), thread(4), thread(3)], false);
		push(state, bumped(3, 7, 1, { changed_seq: 7 }));
		assert.deepEqual(changed_active(state), [3]);
		state.apply_order();
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: bumped(4, 4, 0, { pinned: true, changed_seq: 8 }),
			post: null
		});
		state.apply_order();
		// 3, which a press moved, now sits below the pinned 4: pinning it says nothing new
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: bumped(3, 7, 1, { pinned: true, changed_seq: 9 }),
			post: null
		});
		assert.include(changed(state), 3);
		assert.deepEqual(changed_active(state), []);
	});

	test('an old thread from below the pages, pinned to the top, has nothing new', async () => {
		const { state } = await open_live([thread(5), thread(4)], true);
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: thread(2, { pinned: true, changed_seq: 9 }),
			post: null
		});
		assert.deepEqual(changed(state), [2]);
		assert.deepEqual(changed_active(state), []);
		assert.deepEqual(changed_new(state), []);
	});

	test('a thread passed by an unpinned one has nothing new', async () => {
		const { state } = await open_live([thread(3, { pinned: true }), thread(5), thread(4)], false);
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: thread(3, { pinned: false, changed_seq: 10 }),
			post: null
		});
		assert.deepEqual(changed(state), [5, 4]);
		assert.deepEqual(changed_active(state), []);
	});

	test('another order starts over from its own first page', async () => {
		const { state, lists } = await open_live([bumped(3, 9, 1)], false);
		const fetched = state.fetch('new');
		lists[1]!.answer({ threads: [thread(8), bumped(3, 9, 1)], has_more: false });
		await fetched;
		push(state, thread(10));
		assert.deepEqual(changed_new(state), [10]);
	});
});

describe('CordForumThreadsState holding the order', () => {
	test('a reply changes its row where it is, and its move waits', async () => {
		const { state } = await open_live([thread(3), thread(2), thread(1)], false);
		push(state, bumped(2, 4, 1));
		assert.deepEqual(titles(state), ['t3', 't2', 't1']);
		assert.strictEqual(state.threads[1]!.reply_count, 1);
		assert.deepEqual(changed(state), [2]);
		assert.deepEqual(state.apply_order(), [id(2)]);
		assert.deepEqual(titles(state), ['t2', 't3', 't1']);
		assert.deepEqual(changed(state), []);
		assert.deepEqual(state.apply_order(), []);
	});

	test('activity in the thread already first below the pins waits for nothing', async () => {
		const { state } = await open_live([thread(1, { pinned: true }), thread(3), thread(2)], false);
		push(state, bumped(3, 4, 1));
		push(state, bumped(1, 5, 1, { pinned: true }));
		assert.deepEqual(changed(state), []);
		assert.strictEqual(state.threads[1]!.reply_count, 1);
	});

	test('a move undone by later activity stops waiting', async () => {
		const { state } = await open_live([thread(3), thread(2)], false);
		push(state, bumped(2, 4, 1));
		assert.deepEqual(changed(state), [2]);
		push(state, bumped(3, 5, 1));
		assert.deepEqual(changed(state), []);
	});

	test('pushes out of order keep the newest copy', async () => {
		const { state } = await open_live([thread(3), thread(2)], false);
		push(state, bumped(2, 6, 2));
		push(state, bumped(2, 5, 1));
		assert.strictEqual(state.threads[1]!.reply_count, 2);
	});

	test('a purge’s null author stays over a push written before it', async () => {
		const { state } = await open_live([thread(3), thread(2)], false);
		push(state, bumped(2, 4, 1, { author_id: null }));
		push(state, bumped(2, 5, 2));
		assert.isNull(state.threads[1]!.author_id);
		assert.strictEqual(state.threads[1]!.reply_count, 2);
	});

	test('another’s new thread waits in either order; a reply in the new order doesn’t', async () => {
		for (const order of ['activity', 'new'] as const) {
			const { state } = await open_live([thread(3), thread(2)], false, order);
			push(state, thread(4), { nonce: 'theirs', author_id: BEA });
			assert.deepEqual(titles(state), ['t3', 't2'], order);
			assert.deepEqual(changed(state), [4], order);
			push(state, bumped(2, 5, 1));
			assert.deepEqual(changed(state), order === 'activity' ? [2, 4] : [4], order);
			state.apply_order();
			assert.deepEqual(
				titles(state),
				order === 'activity' ? ['t2', 't4', 't3'] : ['t4', 't3', 't2']
			);
		}
	});

	test('a first thread waits over an empty list', async () => {
		const { state } = await open_live([], false);
		push(state, thread(1), { nonce: 'theirs', author_id: BEA });
		assert.deepEqual(titles(state), []);
		assert.deepEqual(changed(state), [1]);
		state.apply_order();
		assert.deepEqual(titles(state), ['t1']);
	});

	test('a push while the list loads takes its place with it', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadsState({
			api,
			cord_id: PORCH,
			space_id: GARDEN,
			timers: new FakeTimers()
		});
		const fetched = state.fetch('activity');
		push(state, bumped(2, 5, 1));
		push(state, thread(4), { nonce: 'theirs', author_id: BEA });
		assert.deepEqual(changed(state), []);
		lists[0]!.answer({ threads: [thread(3), thread(2)], has_more: false });
		await fetched;
		assert.deepEqual(titles(state), ['t2', 't4', 't3']);
		assert.strictEqual(state.threads[0]!.reply_count, 1);
		assert.deepEqual(changed(state), []);
	});

	test('changing the order with threads waiting reads it afresh, nothing waiting', async () => {
		const { state, lists } = await open_live([thread(3), thread(2)], false);
		push(state, thread(4), { nonce: 'theirs', author_id: BEA });
		const switched = state.fetch('new');
		assert.deepEqual(changed(state), []);
		lists[1]!.answer({ threads: [thread(4), thread(3), thread(2)], has_more: false });
		await switched;
		assert.deepEqual(titles(state), ['t4', 't3', 't2']);
		assert.deepEqual(changed(state), []);
	});

	test('a push for another space changes nothing', async () => {
		const { state } = await open_live([thread(3)], false);
		push(state, thread(4, { space_id: SHED }), { nonce: 'theirs', author_id: BEA });
		assert.deepEqual(changed(state), []);
	});
});

describe('CordForumThreadsState taking what changes', () => {
	/** Push the thread `t` as a lock, a pin, or a delete of its last post leaves it. */
	const push_change = (state: CordForumThreadsState, t: CordForumThreadJson): void =>
		state.receive({ cord_id: PORCH, space_id: t.space_id, thread: t, post: null });

	test('a new title shows where the thread stands, and nothing waits', async () => {
		const { state } = await open_live([thread(9), thread(5)], false);
		push_change(state, thread(5, { title: 'renamed', changed_seq: 10 }));
		assert.deepEqual(titles(state), ['t9', 'renamed']);
		assert.deepEqual(changed(state), []);
		// an older copy with the same activity, late
		push_change(state, thread(5));
		assert.deepEqual(titles(state), ['t9', 'renamed']);
	});

	test('a pin changes its row in place, and its move waits', async () => {
		const { state } = await open_live([thread(9), thread(5)], false);
		push_change(state, thread(5, { pinned: true, changed_seq: 10 }));
		assert.deepEqual(titles(state), ['t9', 't5']);
		assert.isTrue(state.threads[1]!.pinned);
		assert.deepEqual(changed(state), [5]);
		state.apply_order();
		assert.deepEqual(titles(state), ['t5', 't9']);
	});

	test('a thread with no post left leaves from where it stood, and stays gone', async () => {
		const { state, lists } = await open_live([thread(9), thread(7), thread(5)], false);
		push_change(state, thread(7, { title: '', live_count: 0, changed_seq: 12 }));
		assert.deepEqual(titles(state), ['t9', 't5']);
		assert.deepEqual(changed(state), []);
		// a copy from before it, late: shown nowhere, and nothing waits for it
		push(state, bumped(7, 11, 1));
		assert.deepEqual(titles(state), ['t9', 't5']);
		assert.deepEqual(changed(state), []);
		assert.deepEqual(state.apply_order(), []);
		// nor does a page read before it, a later one, or another order's
		for (const order of ['activity', 'new'] as const) {
			const fetched = state.fetch(order);
			lists.at(-1)!.answer({ threads: [thread(9), thread(7)], has_more: false });
			await fetched;
			assert.deepEqual(titles(state), ['t9'], order);
			push(state, bumped(7, 11, 1));
			assert.deepEqual(changed(state), [], order);
		}
		// nor once a page read after it has left it out
		const fetched = state.fetch('new');
		lists.at(-1)!.answer({ threads: [thread(9)], has_more: false });
		await fetched;
		push(state, bumped(7, 11, 1));
		assert.deepEqual(changed(state), []);
	});

	test('a waiting thread with no post left stops waiting', async () => {
		const { state } = await open_live([thread(9)], false);
		push(state, thread(10), { nonce: 'bea', author_id: BEA });
		assert.deepEqual(changed(state), [10]);
		push_change(state, thread(10, { title: '', live_count: 0, changed_seq: 11 }));
		assert.deepEqual(changed(state), []);
	});
});

describe('CordForumThreadsState paging as threads move', () => {
	test('the next page reads past what the last one answered, whatever was pushed since', async () => {
		const { state, lists } = await open_live([thread(9), thread(8)], true);
		push(state, bumped(8, 12, 1));
		state.apply_order();
		assert.deepEqual(titles(state), ['t8', 't9']);
		const more = state.load_more();
		const { input } = lists[1]!;
		assert.strictEqual('before_activity_seq' in input && input.before_activity_seq, 8);
		lists[1]!.answer({ threads: [thread(7), thread(6)], has_more: true });
		await more;
		assert.deepEqual(titles(state), ['t8', 't9', 't7', 't6']);
		assert.deepEqual(changed(state), []);
	});

	test('a thread bumped between two pages, which the second lacks, waits rather than being lost', async () => {
		const { state, lists } = await open_live([thread(9), thread(8)], true);
		push(state, bumped(7, 12, 1));
		assert.deepEqual(changed(state), [7]);
		const more = state.load_more();
		lists[1]!.answer({ threads: [thread(6)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t9', 't8', 't6']);
		assert.deepEqual(changed(state), [7]);
		state.apply_order();
		assert.deepEqual(titles(state), ['t7', 't9', 't8', 't6']);
	});

	test('one a page read before its bump still holds lists once, its move waiting', async () => {
		const { state, lists } = await open_live([thread(9), thread(8)], true);
		const more = state.load_more();
		push(state, bumped(7, 12, 1));
		lists[1]!.answer({ threads: [thread(7), thread(6)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t9', 't8', 't7', 't6']);
		assert.strictEqual(state.threads[2]!.reply_count, 1);
		assert.deepEqual(changed(state), [7]);
	});

	test('in the new order a reply to a thread further down isn’t inserted; its page has the count', async () => {
		const { state, lists } = await open_live([thread(9), thread(8)], true, 'new');
		push(state, bumped(3, 12, 4));
		assert.deepEqual(changed(state), []);
		const more = state.load_more();
		// read before the reply
		lists[1]!.answer({ threads: [thread(7), thread(3)], has_more: false });
		await more;
		assert.deepEqual(titles(state), ['t9', 't8', 't7', 't3']);
		assert.strictEqual(state.threads[3]!.reply_count, 4);
	});
});

describe('CordForumThreadsState catching up', () => {
	test('reads the threads changed since the first page, whichever order is shown', async () => {
		const { state, lists } = await open_live([thread(9), thread(8)], true, 'new');
		state.set_subscribed(1);
		assert.strictEqual(lists[1]!.method, 'cord_forum_thread_change_list');
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			after_changed_seq: 9,
			limit: CORD_FORUM_THREAD_LIST_LIMIT_MAX
		});
		lists[1]!.answer({
			threads: [bumped(2, 13, 1, { changed_seq: 13 }), bumped(8, 14, 2, { changed_seq: 14 })],
			has_more: true
		});
		await settle();
		// on from the last thread answered
		assert.strictEqual(lists[2]!.input.after_changed_seq, 14);
		lists[2]!.answer({ threads: [thread(15)], has_more: false, last_change: 16 });
		await settle();
		assert.strictEqual(lists.length, 3);
		assert.deepEqual(titles(state), ['t9', 't8']);
		assert.strictEqual(state.threads[1]!.reply_count, 2);
		assert.deepEqual(changed(state), [15], 'not the old one further down');
		// the next reads on from where the whole read was caught up to
		void state.catch_up();
		assert.strictEqual(lists[3]!.input.after_changed_seq, 16);
	});

	test('a later page’s change number is past the first one’s, so it isn’t read on from', async () => {
		const { state, lists } = await open_live([thread(9)], true);
		const more = state.load_more();
		lists[1]!.answer({ threads: [thread(4)], has_more: false, last_change: 12 });
		await more;
		void state.catch_up();
		assert.strictEqual(lists[2]!.input.after_changed_seq, 9);
	});

	test('a missed edit, lock, and delete change rows where they stand, and a pin waits', async () => {
		const { state, lists } = await open_live([thread(5), thread(4), thread(3), thread(2)], false);
		const caught = state.catch_up();
		lists[1]!.answer({
			threads: [
				thread(5, { title: 'better', changed_seq: 6 }),
				thread(4, { locked: true, changed_seq: 7 }),
				thread(3, { title: '', live_count: 0, changed_seq: 8 }),
				thread(2, { pinned: true, changed_seq: 9 })
			],
			has_more: false
		});
		await caught;
		assert.deepEqual(titles(state), ['better', 't4', 't2']);
		assert.isTrue(state.threads[1]!.locked);
		assert.isTrue(state.threads[2]!.pinned);
		assert.deepEqual(changed(state), [2]);
		assert.deepEqual(changed_active(state), [], 'a pin has nothing new');
	});

	test('where it reads from moves by a whole read, never by a push or a failed one', async () => {
		const { state, lists, timers } = await open_live([thread(9), thread(8)], true);
		push(state, thread(11), { nonce: 'theirs', author_id: BEA });
		state.set_subscribed(1);
		assert.strictEqual(lists[1]!.input.after_changed_seq, 9, 'not past the push');
		lists[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		await settle();
		assert.ok(state.catching_up.error);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists[2]!.input.after_changed_seq, 9, 'nor past a failed read');
		lists[2]!.answer({ threads: [thread(10), thread(11)], has_more: true });
		await settle();
		assert.strictEqual(lists[3]!.input.after_changed_seq, 11);
		lists[3]!.answer({ threads: [thread(12)], has_more: false });
		await settle();
		assert.isNull(state.catching_up.error);
		assert.deepEqual(changed(state), [12, 11, 10]);
		void state.catch_up();
		assert.strictEqual(lists[4]!.input.after_changed_seq, 12);
	});

	test('its authors are named, the waiting ones among them', async () => {
		const { state } = await open_live([thread(1, { author_id: null })], false);
		push(state, thread(2, { author_id: BEA }));
		assert.deepEqual(titles(state), ['t1']);
		assert.deepEqual([...state.author_ids], [null, BEA]);
	});

	test('a page that goes no further ends it', async () => {
		const { state, lists } = await open_live([thread(5)], false);
		const caught = state.catch_up();
		lists[1]!.answer({ threads: [thread(4)], has_more: true });
		await caught;
		assert.strictEqual(lists.length, 2);
	});

	test('coming back into view reads; a load under the same subscription doesn’t', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadsState({
			api,
			cord_id: PORCH,
			space_id: GARDEN,
			timers: new FakeTimers()
		});
		state.set_subscribed(1);
		state.set_visible(true);
		const fetched = state.fetch('activity');
		lists[0]!.answer({ threads: [thread(1)], has_more: false });
		await fetched;
		assert.strictEqual(lists.length, 1);
		state.set_visible(false);
		state.set_visible(true);
		assert.strictEqual(lists.length, 2);
	});

	test('a space gone ends it, told once', async () => {
		const { state, lists, gone } = await open_live([thread(1)], false);
		state.set_subscribed(1);
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await settle();
		state.set_subscribed(2);
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(gone.count, 1);
		state.resume();
		assert.strictEqual(lists.length, 3);
	});

	test('a change of order mid-read drops its answer', async () => {
		const { state, lists } = await open_live([thread(1)], false);
		state.set_subscribed(1);
		void state.fetch('new');
		lists[1]!.answer({ threads: [thread(5)], has_more: false });
		await settle();
		assert.deepEqual(changed(state), []);
		// the new order's page was read under that subscription
		lists[2]!.answer({ threads: [thread(5), thread(1)], has_more: false });
		await settle();
		assert.strictEqual(lists.length, 3);
	});

	test('closing ends it: a late answer, a push, a retry, and a new subscription do nothing', async () => {
		const { state, lists } = await open_live([thread(1)], false);
		state.set_subscribed(1);
		state.dispose();
		assert.isTrue(lists[1]!.signal?.aborted);
		lists[1]!.answer({ threads: [thread(6)], has_more: false });
		await settle();
		push(state, thread(7), { nonce: 'theirs', author_id: BEA });
		assert.deepEqual(titles(state), ['t1']);
		assert.deepEqual(changed(state), []);
		state.set_subscribed(2);
		state.set_visible(false);
		state.set_visible(true);
		assert.strictEqual(lists.length, 2);

		const failed = await open_live([thread(1)], false);
		failed.state.set_subscribed(1);
		failed.lists[1]!.fail(
			rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable)
		);
		await settle();
		assert.strictEqual(failed.timers.pending_count, 1);
		failed.state.dispose();
		assert.strictEqual(failed.timers.pending_count, 0);
	});
});

describe('CordForumThreadsState listing this tab’s own threads', () => {
	test('the push first: listed at once, the start settled, the answer adding nothing', async () => {
		const { state, creates } = await open_live([thread(2, { pinned: true }), thread(3)], false);
		const sent = state.start_thread('a title', 'hello');
		const started = thread(4);
		push(state, started, { nonce: 'nonce1' });
		assert.deepEqual(titles(state), ['t2', 't4', 't3']);
		assert.deepEqual(changed(state), []);
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		// landed, the same words are a new thread, the answer still on its way
		state.start_thread('a title', 'hello');
		assert.strictEqual(creates[1]!.input.nonce, 'nonce2');
		creates[0]!.answer({ outcome: 'written', thread: started, post: opening(started, 'nonce1') });
		await settle();
		assert.deepEqual(titles(state), ['t2', 't4', 't3']);
	});

	test('a start answered while another order loads, which that page predates, lists with it', async () => {
		const { state, lists, creates } = await open_live([thread(3)], false);
		const sent = state.start_thread('a title', 'hello');
		const fetched = state.fetch('new');
		const started = thread(4);
		creates[0]!.answer({ outcome: 'written', thread: started, post: opening(started, 'nonce1') });
		if (sent.ok) await sent.settled;
		lists[1]!.answer({ threads: [thread(3)], has_more: false });
		await fetched;
		assert.deepEqual(titles(state), ['t4', 't3']);
	});

	test('one that lists after a row with newer activity goes below it, nothing then waiting', async () => {
		const { state } = await open_live([thread(3), thread(2)], false);
		state.start_thread('a title', 'hello');
		push(state, bumped(3, 5, 1));
		push(state, thread(4), { nonce: 'nonce1' });
		assert.deepEqual(titles(state), ['t3', 't4', 't2']);
		assert.deepEqual(changed(state), []);
	});

	test('the answer first: the push adds nothing', async () => {
		const { state, creates } = await open_live([thread(3)], false);
		const sent = state.start_thread('a title', 'hello');
		const started = thread(4);
		creates[0]!.answer({ outcome: 'written', thread: started, post: opening(started, 'nonce1') });
		if (sent.ok) await sent.settled;
		push(state, started, { nonce: 'nonce1' });
		assert.deepEqual(titles(state), ['t4', 't3']);
		assert.deepEqual(changed(state), []);
	});

	test('another’s thread under the same nonce waits, as does ada’s from another tab', async () => {
		const { state } = await open_live([thread(3)], false);
		state.start_thread('a title', 'hello');
		push(state, thread(4), { nonce: 'nonce1', author_id: BEA });
		push(state, thread(5), { nonce: 'elsewhere' });
		assert.deepEqual(titles(state), ['t3']);
		assert.deepEqual(changed(state), [5, 4]);
	});

	test('one whose outcome was unknown lists by its push, and sent again keeps its nonce', async () => {
		const { state, creates } = await open_live([thread(3)], false);
		const sent = state.start_thread('a title', 'hello');
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		if (sent.ok) await sent.settled;
		push(state, thread(4), { nonce: 'nonce1' });
		assert.deepEqual(titles(state), ['t4', 't3']);
		state.start_thread('a title', 'hello');
		assert.strictEqual(creates[1]!.input.nonce, 'nonce1');
	});
});

describe('CordForumThreadsState and what waited for approval', () => {
	test('a thread of yours approved after waiting lists at once; another’s under its nonce waits', async () => {
		const { state } = await open_live([thread(5)], false, 'activity', new Set(['held']));
		push(state, thread(9), { nonce: 'held' });
		assert.deepEqual(titles(state), ['t9', 't5']);
		assert.deepEqual(state.changed, []);
		push(state, thread(10), { nonce: 'held', author_id: BEA });
		assert.deepEqual(titles(state), ['t9', 't5']);
		assert.lengthOf(state.changed, 1);
	});
});
