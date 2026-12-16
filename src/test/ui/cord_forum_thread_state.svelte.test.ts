import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_FORUM_POST_LIST_LIMIT_MAX,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordForumPostCreateOutput,
	type CordForumPostJson,
	type CordForumPostListOutput,
	type CordForumThreadJson,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import {
	CORD_FORUM_THREAD_SHORT_GRACE,
	CordForumThreadState
} from '#lib/ui/cord_forum_thread_state.svelte.ts';
import { to_cord_forum_nodes, type CordForumNode } from '#lib/ui/cord_forum_tree.ts';
import {
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import {
	CORD_CATCH_UP_RETRY_DELAY,
	CORD_CATCH_UP_RETRY_DELAY_MAX
} from '#lib/ui/cord_catch_up.svelte.ts';

import { cord_error_text } from './cord_error_text.ts';
import {
	create_forum_hold,
	create_forum_post,
	create_forum_thread,
	to_row_id as id
} from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const GARDEN = '22222222-2222-4222-8222-222222222222' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;
const OTHER_THREAD = '55555555-5555-4555-8555-555555555555' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
const BEA = '66666666-6666-4666-8666-666666666666' as Uuid;
const CYD = '77777777-7777-4777-8777-777777777777' as Uuid;

/** The thread every state here is for. */
const IDS = { cord_id: PORCH, space_id: GARDEN, thread_id: THREAD };

/** The post of `THREAD` numbered `seq`, answering the post numbered `parent`. */
const post = (
	seq: number,
	parent: number | null,
	depth: number,
	overrides: Partial<CordForumPostJson> = {}
): CordForumPostJson =>
	create_forum_post(seq, parent, depth, {
		space_id: GARDEN,
		thread_id: THREAD,
		author_id: ADA,
		...overrides
	});

const THREAD_JSON = create_forum_thread(1, {
	id: THREAD,
	space_id: GARDEN,
	title: 'the garden',
	author_id: ADA
});

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_forum_post_list']>[0];
type ChangeListInput = Parameters<Api['cord_forum_post_change_list']>[0];
type CreateInput = Parameters<Api['cord_forum_post_create']>[0];

/**
 * An API whose answers the test gives by hand, in call order: the reads, a
 * page's (`cord_forum_post_list`) and a catch-up's
 * (`cord_forum_post_change_list`) in one list, each answering
 * `last_change` as its thread's `changed_seq`, and the creates.
 */
const create_held_api = () => {
	const lists: Array<{
		method: 'cord_forum_post_list' | 'cord_forum_post_change_list';
		input: Partial<ListInput & ChangeListInput>;
		signal: AbortSignal | undefined;
		answer: (
			posts: Array<CordForumPostJson>,
			has_more: boolean,
			thread?: CordForumThreadJson
		) => void;
		fail: (error: unknown) => void;
	}> = [];
	const creates: Array<{
		input: CreateInput;
		answer: (post: CordForumPostJson) => void;
		answer_output: (output: CordForumPostCreateOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const read =
		(method: 'cord_forum_post_list' | 'cord_forum_post_change_list') =>
		(input: ListInput | ChangeListInput, options?: { signal?: AbortSignal }) =>
			new Promise<CordForumPostListOutput>((resolve, reject) => {
				lists.push({
					method,
					input,
					signal: options?.signal,
					answer: (posts, has_more, thread = THREAD_JSON) =>
						resolve({ thread, posts, has_more, unread: [], last_change: thread.changed_seq }),
					fail: reject
				});
			});
	const api = create_stub_api<Api>({
		cord_forum_post_list: read('cord_forum_post_list'),
		cord_forum_post_change_list: read('cord_forum_post_change_list'),
		cord_forum_post_create: (input: CreateInput) =>
			new Promise<CordForumPostCreateOutput>((resolve, reject) => {
				creates.push({
					input,
					answer: (p) => resolve({ outcome: 'written', post: p }),
					answer_output: resolve,
					fail: reject
				});
			})
	});
	return { api, lists, creates };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The `seq`s of posts, by their ids. */
const seqs = (ids: ReadonlyArray<Uuid> = []): Array<number> =>
	ids.map((post_id) => Number(post_id.slice(-12)));

/** The laid-out nodes as `[seq, names_parent, children]`. */
type Shape = [seq: number, names_parent: boolean, replies: Array<Shape>];
const shape = (nodes: ReadonlyArray<CordForumNode>): Array<Shape> =>
	nodes.map((n) => [n.post.seq, n.names_parent, shape(n.replies)]);

/** A state over a held API, `posts` loaded as one page. */
const open = async (posts: Array<CordForumPostJson>) => {
	const held = create_held_api();
	let nonces = 0;
	const gone = { count: 0 };
	const held_holds: Array<CordHoldJson> = [];
	const state = new CordForumThreadState({
		api: held.api,
		...IDS,
		create_nonce: () => `nonce${++nonces}`,
		on_space_gone: () => gone.count++,
		on_held: (hold) => held_holds.push(hold)
	});
	const fetched = state.fetch();
	held.lists[0]!.answer(posts, false);
	await fetched;
	return { ...held, state, gone, held_holds };
};

describe('CordForumThreadState loading', () => {
	test('reads every page before showing any', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, page_size: 2 });
		const fetched = state.fetch();
		assert.deepEqual(lists[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			thread_id: THREAD,
			after_seq: 0,
			limit: 2
		});
		lists[0]!.answer([post(1, null, 0), post(2, 1, 1)], true);
		await settle();
		// one page in, nothing shows
		assert.isFalse(state.loaded);
		assert.strictEqual(state.tree.posts.size, 0);
		assert.strictEqual(state.opening, null);
		assert.strictEqual(lists[1]!.input.after_seq, 2);
		lists[1]!.answer([post(3, 2, 2), post(4, 3, 3)], true);
		await settle();
		assert.isFalse(state.loaded);
		assert.strictEqual(lists[2]!.input.after_seq, 4);
		lists[2]!.answer([post(5, 4, 4)], false);
		await fetched;
		assert.isTrue(state.loaded);
		assert.strictEqual(state.opening?.seq, 1);
		assert.deepEqual(state.thread, THREAD_JSON);
		assert.strictEqual(state.tree.loaded_through_seq, 5);
		assert.strictEqual(lists.length, 3);
	});

	test('each page is told of, with what it was read after, before any of it shows', async () => {
		const { api, lists } = create_held_api();
		const pages: Array<[after_seq: number, seqs: Array<number>, shown: number]> = [];
		const changes: Array<[seqs: Array<number>, shown: number]> = [];
		const state = new CordForumThreadState({
			api,
			...IDS,
			page_size: 2,
			on_page: (page, after_seq) =>
				pages.push([after_seq, page.posts.map((p) => p.seq), state.tree.posts.size]),
			on_changes: (page) => changes.push([page.posts.map((p) => p.seq), state.tree.posts.size])
		});
		const fetched = state.fetch();
		lists[0]!.answer([post(1, null, 0), post(2, 1, 1)], true);
		await settle();
		lists[1]!.answer([post(3, 1, 1)], false);
		await fetched;
		assert.deepEqual(pages, [
			[0, [1, 2], 0],
			[2, [3], 0]
		]);
		const caught = state.catch_up();
		lists[2]!.answer([post(5, 1, 1)], false);
		await caught;
		// a catch-up's changes are told apart
		assert.strictEqual(pages.length, 2);
		assert.deepEqual(changes, [[[5], 3]]);
		state.dispose();
	});

	test('a page saying more with nothing in it ends the read', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS });
		const fetched = state.fetch();
		lists[0]!.answer([post(1, null, 0)], true);
		await settle();
		lists[1]!.answer([], true);
		await fetched;
		assert.isTrue(state.loaded);
		assert.strictEqual(lists.length, 2);
	});

	test('holds replies at any depth, nested by what they answer', async () => {
		const { state } = await open([
			post(1, null, 0),
			post(2, 1, 1),
			post(3, 2, 2),
			post(4, 3, 3),
			post(5, 1, 1),
			post(6, 4, 4),
			post(7, 6, 5),
			post(8, 7, 6),
			post(9, 8, 7)
		]);
		assert.deepEqual(shape(to_cord_forum_nodes(state.tree, 5)), [
			[
				2,
				false,
				[
					[
						3,
						false,
						[
							[
								4,
								false,
								[
									[
										6,
										false,
										[
											[7, false, []],
											[8, true, []],
											[9, true, []]
										]
									]
								]
							]
						]
					]
				]
			],
			[5, false, []]
		]);
	});

	test('a thread the space doesn’t hold is not found', async () => {
		const { api, lists } = create_held_api();
		const gone = { count: 0 };
		const state = new CordForumThreadState({ api, ...IDS, on_space_gone: () => gone.count++ });
		const fetched = state.fetch();
		lists[0]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
		await fetched;
		assert.isTrue(state.not_found);
		assert.isFalse(state.loaded);
		assert.strictEqual(gone.count, 0);
	});

	test('a space gone is told once, and isn’t a missing thread', async () => {
		const { api, lists } = create_held_api();
		const gone = { count: 0 };
		const state = new CordForumThreadState({
			api,
			...IDS,
			on_space_gone: () => gone.count++
		});
		const fetched = state.fetch();
		lists[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await fetched;
		assert.isFalse(state.not_found);
		assert.strictEqual(gone.count, 1);
		assert.strictEqual(
			cord_error_text(state.list.error),
			"That space is gone, or isn't open to you."
		);
		const again = state.fetch();
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await again;
		assert.strictEqual(gone.count, 1);
	});

	test('closing aborts the read, and its late answer changes nothing', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS });
		const fetched = state.fetch();
		state.dispose();
		assert.isTrue(lists[0]!.signal?.aborted);
		lists[0]!.answer([post(1, null, 0)], true);
		await fetched;
		assert.isFalse(state.loaded);
		assert.strictEqual(state.tree.posts.size, 0);
		assert.strictEqual(lists.length, 1, 'no next page');
	});
});

describe('CordForumThreadState catching up', () => {
	test('reads every change past the first page’s, a page at a time, then past the last read', async () => {
		const { state, lists } = await open([post(1, null, 0), post(2, 1, 1)]);
		const caught = state.catch_up();
		assert.strictEqual(lists[1]!.method, 'cord_forum_post_change_list');
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			thread_id: THREAD,
			after_changed_seq: THREAD_JSON.changed_seq,
			limit: CORD_FORUM_POST_LIST_LIMIT_MAX
		});
		lists[1]!.answer([post(3, 1, 1)], true, thread_at(3, 4, { changed_seq: 6 }));
		await settle();
		// taken in as it arrives, waiting
		assert.isFalse(state.tree.posts.has(id(3)));
		assert.strictEqual(state.waiting_count, 1);
		// on from the last change answered, not the page's newest
		assert.strictEqual(lists[2]!.input.after_changed_seq, 3);
		lists[2]!.answer([post(4, 3, 2)], false, thread_at(3, 4, { changed_seq: 6 }));
		await caught;
		// a change list moves no page cursor
		assert.strictEqual(state.tree.loaded_through_seq, 2);
		assert.strictEqual(lists.length, 3);
		assert.strictEqual(state.waiting_count, 2);
		assert.deepEqual(state.show_waiting(), [id(3), id(4)]);
		assert.strictEqual(state.waiting_count, 0);
		// the next reads past what the whole read was caught up to
		void state.catch_up();
		assert.strictEqual(lists[3]!.input.after_changed_seq, 6);
	});

	test('the first page’s change number is the one read on from, a later page’s past changes to it', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, page_size: 1 });
		const fetched = state.fetch();
		lists[0]!.answer([post(1, null, 0)], true, thread_at(1, 2, { changed_seq: 5 }));
		await settle();
		lists[1]!.answer([post(2, 1, 1)], false, thread_at(1, 2, { changed_seq: 7 }));
		await fetched;
		void state.catch_up();
		assert.strictEqual(lists[2]!.input.after_changed_seq, 5);
	});

	test('a missed edit, delete, and lock land in place by a catch-up, with nothing waiting', async () => {
		const { state, lists } = await open([post(1, null, 0), post(2, 1, 1), post(3, 1, 1)]);
		const caught = state.catch_up();
		const deleted = { body: '', deleted_at: '2026-01-01T00:00:03Z', deleted_by_author: false };
		lists[1]!.answer(
			[
				post(2, 1, 1, { body: 'better', revision: 1, changed_seq: 4 }),
				post(3, 1, 1, { ...deleted, revision: 1, changed_seq: 5 })
			],
			false,
			thread_at(2, 3, { locked: true, live_count: 2, changed_seq: 6 })
		);
		await caught;
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'better');
		assert.isFalse(state.tree.posts.get(id(3))!.deleted_by_author);
		assert.isTrue(state.thread?.locked);
		assert.strictEqual(state.waiting_count, 0);
	});

	test('an own reply doesn’t move the tail, so what others wrote before it loads', async () => {
		const { state, lists, creates } = await open([post(1, null, 0), post(2, 1, 1)]);
		const sent = state.reply(id(1), 'mine');
		creates[0]!.answer(post(5, 1, 1));
		if (sent.ok) await sent.settled;
		assert.strictEqual(state.tree.loaded_through_seq, 2);
		const caught = state.catch_up();
		assert.strictEqual(lists[1]!.input.after_changed_seq, THREAD_JSON.changed_seq);
		lists[1]!.answer([post(3, 2, 2), post(4, 1, 1), post(5, 1, 1)], false);
		await caught;
		assert.deepEqual(seqs(state.tree.replies.get(id(1))), [2, 5]);
		state.show_waiting();
		assert.deepEqual(seqs(state.tree.replies.get(id(1))), [2, 4, 5]);
		assert.strictEqual(state.tree.posts.size, 5);
	});

	test('coming back into view catches up; staying in view or first showing doesn’t', async () => {
		const { state, lists } = await open([post(1, null, 0)]);
		state.set_visible(true);
		state.set_visible(true);
		assert.strictEqual(lists.length, 1);
		state.set_visible(false);
		assert.strictEqual(lists.length, 1);
		state.set_visible(true);
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(lists[1]!.input.after_changed_seq, 1);
	});

	test('reads nothing before the thread has loaded, or while a read is on its way', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS });
		await state.catch_up();
		assert.strictEqual(lists.length, 0);
		const fetched = state.fetch();
		await state.catch_up();
		assert.strictEqual(lists.length, 1);
		lists[0]!.answer([post(1, null, 0)], false);
		await fetched;
		void state.catch_up();
		void state.catch_up();
		assert.strictEqual(lists.length, 2);
	});

	test('a catch-up finding the thread gone turns it not found', async () => {
		const { state, lists } = await open([post(1, null, 0)]);
		const caught = state.catch_up();
		lists[1]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
		await caught;
		assert.isTrue(state.not_found);
	});
});

describe('CordForumThreadState replying', () => {
	test('refuses a blank reply, sending nothing', async () => {
		const { state, creates } = await open([post(1, null, 0)]);
		const blank = state.reply(id(1), '  \n ');
		assert.strictEqual(!blank.ok && blank.message, CORD_FORUM_POST_EMPTY_MESSAGE);
		assert.strictEqual(creates.length, 0);
	});

	test('a reply lands in the tree under its parent, at any depth', async () => {
		const { state, creates } = await open([post(1, null, 0), post(2, 1, 1), post(3, 2, 2)]);
		const sent = state.reply(id(3), ' deep \n');
		// the form keeps the text until the reply lands
		assert.isTrue(sent.ok && sent.keep);
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			parent_id: id(3),
			body: 'deep',
			nonce: 'nonce1'
		});
		creates[0]!.answer(post(4, 3, 3));
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		assert.strictEqual(settled?.ok && settled.post?.id, id(4));
		assert.deepEqual(state.tree.replies.get(id(3)), [id(4)]);
	});

	test('a reply waiting for approval settles as sent, with no post, joins no tree, and hands its hold over', async () => {
		const { state, creates, held_holds } = await open([post(1, null, 0), post(2, 1, 1)]);
		const sent = state.reply(id(2), 'hello');
		const hold = create_forum_hold(1, id(2), THREAD, { nonce: 'nonce1' });
		creates[0]!.answer_output({ outcome: 'waiting', hold });
		const settled = sent.ok ? await sent.settled : null;
		assert.deepEqual(settled, { ok: true, post: null });
		assert.deepEqual(held_holds, [hold]);
		assert.isUndefined(state.tree.replies.get(id(2)));
		// it landed: the same words again are a new reply
		state.reply(id(2), 'hello');
		assert.notStrictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
	});

	test('a reply whose outcome is unknown is sent again under its nonce, a fresh one after it lands', async () => {
		const { state, creates } = await open([post(1, null, 0), post(2, 1, 1)]);
		const first = state.reply(id(2), 'hello');
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		const lost = first.ok ? await first.settled : null;
		assert.deepEqual(lost, {
			ok: false,
			status: 'unknown',
			message: CORD_FORUM_POST_UNKNOWN_MESSAGE
		});
		assert.strictEqual(state.tree.posts.size, 2);
		// a reply to another post holds a nonce of its own
		state.reply(id(1), 'hello');
		assert.notStrictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
		const retry = state.reply(id(2), 'hello');
		assert.strictEqual(creates[2]!.input.nonce, creates[0]!.input.nonce);
		creates[2]!.answer(post(3, 2, 2));
		if (retry.ok) await retry.settled;
		state.reply(id(2), 'hello');
		assert.notStrictEqual(creates[3]!.input.nonce, creates[0]!.input.nonce);
		// changed words take a fresh nonce too
		state.reply(id(1), 'hello again');
		assert.notStrictEqual(creates[4]!.input.nonce, creates[1]!.input.nonce);
	});

	test('a reply answered after the page closed settles, changing nothing and telling nothing', async () => {
		const landed = await open([post(1, null, 0)]);
		const sent = landed.state.reply(id(1), 'hello');
		landed.state.dispose();
		landed.creates[0]!.answer(post(8, 1, 1));
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		assert.isFalse(landed.state.tree.posts.has(id(8)));

		const refused = await open([post(1, null, 0)]);
		const late = refused.state.reply(id(1), 'hello');
		refused.state.dispose();
		refused.creates[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		assert.isFalse(late.ok && (await late.settled).ok);
		assert.strictEqual(refused.gone.count, 0);
	});
});

/** The thread after `reply_count` replies, the last numbered `activity_seq`. */
const thread_at = (
	reply_count: number,
	activity_seq: number,
	overrides: Partial<CordForumThreadJson> = {}
): CordForumThreadJson =>
	create_forum_thread(1, {
		id: THREAD,
		space_id: GARDEN,
		title: 'the garden',
		author_id: ADA,
		reply_count,
		activity_seq,
		...overrides
	});

/** A state signed in as ada on fake timers, `posts` loaded as one page. */
const open_live = async (
	posts: Array<CordForumPostJson>,
	thread: CordForumThreadJson = thread_at(posts.length - 1, posts.at(-1)?.seq ?? 0),
	held_nonces: ReadonlySet<string> = new Set()
) => {
	const held = create_held_api();
	const timers = new FakeTimers();
	let nonces = 0;
	const gone = { count: 0 };
	const landed: Array<[seq: number, text: string]> = [];
	const state = new CordForumThreadState({
		api: held.api,
		...IDS,
		timers,
		create_nonce: () => `nonce${++nonces}`,
		get_self_actor_id: () => ADA,
		on_space_gone: () => gone.count++,
		on_own_landed: (p, text) => landed.push([p.seq, text]),
		is_held_create: (p) => held_nonces.has(p.nonce)
	});
	const fetched = state.fetch();
	held.lists[0]!.answer(posts, false, thread);
	await fetched;
	const push = (p: CordForumPostJson, t: CordForumThreadJson): void =>
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: t, post: p });
	return { ...held, state, timers, gone, landed, push };
};

const by_bea = { author_id: BEA };
const lost = () => rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable);

describe('CordForumThreadState holding what others write', () => {
	test('a pushed reply waits, and showing it puts it in its place', async () => {
		const { state, push } = await open_live([post(1, null, 0), post(2, 1, 1), post(3, 1, 1)]);
		push(post(4, 2, 2, by_bea), thread_at(3, 4));
		push(post(5, 1, 1, by_bea), thread_at(4, 5));
		assert.strictEqual(state.waiting_count, 2);
		assert.strictEqual(state.tree.posts.size, 3);
		assert.deepEqual(shape(to_cord_forum_nodes(state.tree, 5)), [
			[2, false, []],
			[3, false, []]
		]);
		assert.strictEqual(state.thread?.reply_count, 4);
		assert.deepEqual(seqs(state.show_waiting()), [4, 5]);
		assert.strictEqual(state.waiting_count, 0);
		assert.deepEqual(shape(to_cord_forum_nodes(state.tree, 5)), [
			[2, false, [[4, false, []]]],
			[3, false, []],
			[5, false, []]
		]);
		assert.deepEqual(state.show_waiting(), []);
	});

	test('a reply of yours approved after waiting shows at once; another’s under its nonce waits', async () => {
		const posts = [post(1, null, 0), post(2, 1, 1)];
		const { state, push } = await open_live(posts, undefined, new Set(['approved']));
		push(post(3, 1, 1, { author_id: ADA, nonce: 'approved' }), thread_at(2, 3));
		assert.strictEqual(state.waiting_count, 0);
		assert.isTrue(state.tree.posts.has(id(3)));
		push(post(4, 1, 1, { ...by_bea, nonce: 'approved' }), thread_at(3, 4));
		assert.strictEqual(state.waiting_count, 1);
	});

	test('what’s put in place is answered in reading order, not by when it was written', async () => {
		const { state, push } = await open_live([post(1, null, 0), post(2, 1, 1), post(3, 1, 1)]);
		push(post(4, 3, 2, by_bea), thread_at(3, 4));
		push(post(5, 2, 2, by_bea), thread_at(4, 5));
		push(post(6, 5, 3, by_bea), thread_at(5, 6));
		assert.deepEqual(seqs(state.show_waiting()), [5, 6, 4]);
	});

	test('a reply pushed before its parent isn’t counted until the parent comes', async () => {
		const { state, push, timers, lists } = await open_live([post(1, null, 0)]);
		push(post(3, 2, 2, by_bea), thread_at(2, 3));
		assert.strictEqual(state.waiting_count, 0);
		assert.deepEqual(state.show_waiting(), []);
		assert.isTrue(state.tree.waiting.has(id(3)), 'held all the same');
		push(post(2, 1, 1, by_bea), thread_at(1, 2));
		assert.strictEqual(state.waiting_count, 2);
		assert.strictEqual(state.thread?.reply_count, 2, 'the newer thread stays');
		assert.deepEqual(seqs(state.show_waiting()), [2, 3]);
		// whole again within the grace, so nothing is read
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE * 4);
		assert.strictEqual(lists.length, 1);
	});

	test('a push for another thread, space, or cord changes nothing', async () => {
		const { state } = await open_live([post(1, null, 0)]);
		const p = post(2, 1, 1, by_bea);
		const t = thread_at(1, 2);
		state.receive({ cord_id: GARDEN, space_id: GARDEN, thread: t, post: p });
		state.receive({ cord_id: PORCH, space_id: PORCH, thread: t, post: p });
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: { ...t, id: OTHER_THREAD },
			post: { ...p, thread_id: OTHER_THREAD }
		});
		assert.strictEqual(state.tree.waiting.size, 0);
		assert.strictEqual(state.thread?.reply_count, 0);
	});

	test('a push while the thread loads joins it as it’s first shown', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, timers: new FakeTimers() });
		const fetched = state.fetch();
		const push = (p: CordForumPostJson, t: CordForumThreadJson): void =>
			state.receive({ cord_id: PORCH, space_id: GARDEN, thread: t, post: p });
		push(post(3, 2, 2, by_bea), thread_at(2, 3));
		push(post(4, 3, 3, by_bea), thread_at(3, 4));
		assert.isFalse(state.loaded);
		assert.strictEqual(state.waiting_count, 0);
		// the page was read before either
		lists[0]!.answer([post(1, null, 0), post(2, 1, 1)], false, thread_at(1, 2));
		await fetched;
		assert.strictEqual(state.waiting_count, 0);
		assert.deepEqual(shape(to_cord_forum_nodes(state.tree, 5)), [
			[2, false, [[3, false, [[4, false, []]]]]]
		]);
		assert.strictEqual(state.thread?.reply_count, 3);
		assert.strictEqual(state.tree.loaded_through_seq, 2, 'a push never moves the cursor');
	});

	test('a post shown takes its newer copy in place, and a null author stays', async () => {
		const { state, push } = await open_live([post(1, null, 0), post(2, 1, 1, by_bea)]);
		push(post(2, 1, 1, { author_id: null }), thread_at(1, 2, { author_id: null }));
		assert.isNull(state.tree.posts.get(id(2))!.author_id);
		assert.isNull(state.thread!.author_id);
		// written before the purge, arriving after it, newer in all else
		push(post(2, 1, 1, { ...by_bea, revision: 1, body: 'edited' }), thread_at(2, 3));
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'edited');
		assert.isNull(state.tree.posts.get(id(2))!.author_id);
		assert.isNull(state.thread!.author_id);
		assert.strictEqual(state.thread!.reply_count, 2);
		assert.strictEqual(state.tree.waiting.size, 0);
	});
});

describe('CordForumThreadState taking what changes', () => {
	const gone = thread_at(1, 2, { title: '', live_count: 0, changed_seq: 9 });

	test('an edit and a delete land in place, and nothing waits or is read', async () => {
		const { state, push, timers, lists } = await open_live([
			post(1, null, 0),
			post(2, 1, 1, by_bea),
			post(3, 2, 2)
		]);
		push(
			post(2, 1, 1, { ...by_bea, body: 'better', revision: 1, changed_seq: 4 }),
			thread_at(2, 3, { changed_seq: 4 })
		);
		const deleted = { body: '', deleted_at: '2026-01-01T00:00:03Z', deleted_by_author: true };
		push(
			post(1, null, 0, { ...deleted, revision: 1, changed_seq: 5 }),
			thread_at(2, 3, { title: '', live_count: 2, changed_seq: 5 })
		);
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'better');
		assert.isNotNull(state.opening!.deleted_at);
		assert.strictEqual(state.thread?.title, '');
		assert.isFalse(state.not_found, 'replies stand under it');
		assert.strictEqual(state.waiting_count, 0);
		assert.deepEqual(shape(to_cord_forum_nodes(state.tree, 5)), [[2, false, [[3, false, []]]]]);
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE * 4);
		assert.strictEqual(lists.length, 1);
	});

	test('a lock or a pin has no post, and changes the thread alone', async () => {
		const { state } = await open_live([post(1, null, 0)]);
		const { tree } = state;
		const locked = thread_at(0, 1, { locked: true, changed_seq: 2 });
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: locked, post: null });
		assert.deepEqual(state.thread, locked);
		assert.deepEqual(state.tree, tree);
		// another thread's
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: { ...locked, id: OTHER_THREAD, changed_seq: 3 },
			post: null
		});
		assert.deepEqual(state.thread, locked);
	});

	test('its last post deleted, an open thread is not found, and stays so', async () => {
		const { state, timers, lists } = await open_live([post(1, null, 0), post(2, 1, 1)]);
		state.set_subscribed(1);
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: gone, post: null });
		assert.isTrue(state.not_found);
		// one from before, late, brings nothing back, and nothing more is read
		state.receive({
			cord_id: PORCH,
			space_id: GARDEN,
			thread: thread_at(3, 4, { changed_seq: 4 }),
			post: null
		});
		assert.isTrue(state.not_found);
		const read = lists.length;
		state.set_subscribed(2);
		timers.advance(60_000);
		assert.strictEqual(lists.length, read);
	});

	test('one whose last post is deleted as it loads opens as not found', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, timers: new FakeTimers() });
		const fetched = state.fetch();
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: gone, post: null });
		lists[0]!.answer([post(1, null, 0), post(2, 1, 1)], false, thread_at(1, 2));
		await fetched;
		assert.isTrue(state.not_found);
		// its count short of what's held or not, nothing is read again
		assert.strictEqual(lists.length, 1);
	});
});

describe('CordForumThreadState showing this tab’s own', () => {
	test('the push first: shown at once, the reply settled, the answer adding nothing', async () => {
		const { state, push, creates } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		assert.ok(sent.ok);
		push(post(2, 1, 1, { nonce: 'nonce1' }), thread_at(1, 2));
		assert.strictEqual(state.waiting_count, 0);
		assert.isTrue(state.tree.posts.has(id(2)));
		const settled = await sent.settled;
		assert.ok(settled.ok);
		assert.strictEqual(settled.post?.id, id(2));
		// landed, the same words are a new reply, the answer still on its way
		state.reply(id(1), 'hello');
		assert.strictEqual(creates[1]!.input.nonce, 'nonce2');
		creates[0]!.answer(post(2, 1, 1, { nonce: 'nonce1' }));
		await settle();
		assert.deepEqual(seqs(state.tree.replies.get(id(1))), [2]);
	});

	test('the answer first: the push adds nothing', async () => {
		const { state, push, creates, landed } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		creates[0]!.answer(post(2, 1, 1, { nonce: 'nonce1' }));
		if (sent.ok) await sent.settled;
		push(post(2, 1, 1, { nonce: 'nonce1' }), thread_at(1, 2));
		assert.strictEqual(state.waiting_count, 0);
		assert.deepEqual(seqs(state.tree.replies.get(id(1))), [2]);
		assert.deepEqual(landed, []);
	});

	test('another’s post under the same nonce waits, as does ada’s from another tab', async () => {
		const { state, push } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		push(post(2, 1, 1, { ...by_bea, nonce: 'nonce1' }), thread_at(1, 2));
		push(post(3, 1, 1, { nonce: 'elsewhere' }), thread_at(2, 3));
		assert.strictEqual(state.waiting_count, 2);
		assert.strictEqual(state.tree.posts.size, 1);
		const raced = await Promise.race([sent.ok && sent.settled, settle().then(() => 'pending')]);
		assert.strictEqual(raced, 'pending');
	});

	test('a push lost to a failed answer still settles as sent', async () => {
		const { state, push, creates } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		push(post(2, 1, 1, { nonce: 'nonce1' }), thread_at(1, 2));
		creates[0]!.fail(lost());
		assert.isTrue(sent.ok && (await sent.settled).ok);
	});

	test('one whose outcome was unknown, found by a catch-up, shows and is told with its text', async () => {
		const { state, lists, creates, landed } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		creates[0]!.fail(lost());
		const settled = sent.ok ? await sent.settled : null;
		assert.isFalse(settled?.ok);
		const caught = state.catch_up();
		lists[1]!.answer(
			[post(2, 1, 1, by_bea), post(3, 1, 1, { nonce: 'nonce1' })],
			false,
			thread_at(2, 3)
		);
		await caught;
		assert.deepEqual(seqs(state.tree.replies.get(id(1))), [3]);
		assert.strictEqual(state.waiting_count, 1);
		assert.deepEqual(landed, [[3, 'hello']]);
	});

	test('one found after its form sent something else shows, telling no one', async () => {
		const { state, push, creates, landed } = await open_live([post(1, null, 0)]);
		const first = state.reply(id(1), 'hello');
		creates[0]!.fail(lost());
		if (first.ok) await first.settled;
		state.reply(id(1), 'hello again');
		push(post(2, 1, 1, { nonce: 'nonce1' }), thread_at(1, 2));
		assert.isTrue(state.tree.posts.has(id(2)));
		assert.deepEqual(landed, []);
		// the second keeps its own nonce
		creates[1]!.fail(lost());
		await settle();
		state.reply(id(1), 'hello again');
		assert.strictEqual(creates[2]!.input.nonce, 'nonce2');
	});

	test('with no actor known a push settles nothing, and the answer shows the reply', async () => {
		const { api, lists, creates } = create_held_api();
		const state = new CordForumThreadState({
			api,
			...IDS,
			timers: new FakeTimers(),
			create_nonce: () => 'nonce1'
		});
		const fetched = state.fetch();
		lists[0]!.answer([post(1, null, 0)], false);
		await fetched;
		const sent = state.reply(id(1), 'hello');
		const mine = post(2, 1, 1, { nonce: 'nonce1' });
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: thread_at(1, 2), post: mine });
		assert.strictEqual(state.waiting_count, 1);
		creates[0]!.answer(mine);
		if (sent.ok) await sent.settled;
		assert.strictEqual(state.waiting_count, 0);
		assert.isTrue(state.tree.posts.has(id(2)));
	});
});

describe('CordForumThreadState following the subscription', () => {
	test('a new subscription catches up, one the load was read under doesn’t', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, timers: new FakeTimers() });
		state.set_subscribed(1);
		const fetched = state.fetch();
		lists[0]!.answer([post(1, null, 0)], false);
		await fetched;
		state.set_subscribed(1);
		assert.strictEqual(lists.length, 1);
		state.set_subscribed(null);
		assert.strictEqual(lists.length, 1);
		state.set_subscribed(2);
		assert.strictEqual(lists.length, 2);
		state.set_subscribed(2);
		lists[1]!.answer([post(2, 1, 1, by_bea)], false, thread_at(1, 2));
		await settle();
		assert.strictEqual(lists.length, 2, 'asked for once');
		assert.strictEqual(state.waiting_count, 1);
	});

	test('a subscription answered while the thread loads is read for after it', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, ...IDS, timers: new FakeTimers() });
		const fetched = state.fetch();
		state.set_subscribed(1);
		assert.strictEqual(lists.length, 1);
		lists[0]!.answer([post(1, null, 0)], false);
		await fetched;
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(lists[1]!.method, 'cord_forum_post_change_list');
	});

	test('a newer subscription during a catch-up reads again after it', async () => {
		const { state, lists } = await open_live([post(1, null, 0)]);
		state.set_subscribed(1);
		state.set_subscribed(2);
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([], false);
		await settle();
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer([], false);
		await settle();
		assert.strictEqual(lists.length, 3);
	});

	test('a failed catch-up is tried again on a backoff, its words staying until one succeeds', async () => {
		const { state, lists, timers } = await open_live([post(1, null, 0)]);
		state.set_subscribed(1);
		let delay = CORD_CATCH_UP_RETRY_DELAY;
		for (let tries = 2; tries < 10; tries++) {
			assert.strictEqual(lists.length, tries);
			lists[tries - 1]!.fail(lost());
			await settle();
			assert.ok(state.catching_up.error);
			timers.advance(delay - 1);
			assert.strictEqual(lists.length, tries, 'not before its delay');
			timers.advance(1);
			assert.ok(state.catching_up.error, 'still said while it’s tried again');
			delay = Math.min(delay * 2, CORD_CATCH_UP_RETRY_DELAY_MAX);
		}
		lists.at(-1)!.answer([], false);
		await settle();
		assert.isNull(state.catching_up.error);
		const { length } = lists;
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX * 2);
		assert.strictEqual(lists.length, length);
	});

	test('a space gone ends the reads and is told once; resume reads again', async () => {
		const { state, lists, timers, gone, push } = await open_live([post(1, null, 0)]);
		state.set_subscribed(1);
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await settle();
		assert.strictEqual(gone.count, 1);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX * 2);
		state.set_subscribed(2);
		state.set_visible(false);
		state.set_visible(true);
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		assert.strictEqual(lists.length, 2);
		state.resume();
		assert.strictEqual(lists.length, 3);
	});

	test('a reply refused because the space is gone ends the reads as well', async () => {
		const { state, lists, creates, timers, gone, push } = await open_live([post(1, null, 0)]);
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		const sent = state.reply(id(1), 'hello');
		creates[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		if (sent.ok) await sent.settled;
		assert.strictEqual(gone.count, 1);
		assert.strictEqual(timers.pending_count, 0);
		state.set_subscribed(1);
		assert.strictEqual(lists.length, 1);
	});

	test('a thread gone ends the reads too', async () => {
		const { state, lists, timers } = await open_live([post(1, null, 0)]);
		state.set_subscribed(1);
		lists[1]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
		await settle();
		assert.isTrue(state.not_found);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX);
		state.set_subscribed(2);
		assert.strictEqual(lists.length, 2);
	});

	test('closing mid-read drops its answer, and leaves nothing waiting on a timer', async () => {
		const { state, lists, timers, push } = await open_live([post(1, null, 0)]);
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		assert.strictEqual(timers.pending_count, 1);
		state.set_subscribed(1);
		state.dispose();
		assert.strictEqual(timers.pending_count, 0);
		assert.isTrue(lists[1]!.signal?.aborted);
		const { thread, tree } = state;
		lists[1]!.answer([post(2, 1, 1, by_bea)], false, thread_at(2, 3));
		await settle();
		push(post(4, 1, 1, by_bea), thread_at(3, 4));
		state.set_subscribed(2);
		assert.strictEqual(state.thread, thread);
		assert.strictEqual(state.tree, tree);
		assert.strictEqual(timers.pending_count, 0);
		assert.strictEqual(lists.length, 2);
	});

	test('a reply unknown as the page closes is let go from no form', async () => {
		const { state, push, creates, landed } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		state.dispose();
		creates[0]!.fail(lost());
		if (sent.ok) await sent.settled;
		push(post(2, 1, 1, { nonce: 'nonce1' }), thread_at(1, 2));
		assert.deepEqual(landed, []);
	});
});

describe('CordForumThreadState holding fewer posts than it counts', () => {
	test('a push that missed an earlier one reads for it after the grace, past the hole', async () => {
		const { state, push, lists, timers } = await open_live([post(1, null, 0), post(2, 1, 1)]);
		push(post(5, 1, 1, by_bea), thread_at(3, 5));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE - 1);
		assert.strictEqual(lists.length, 1);
		timers.advance(1);
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(lists[1]!.method, 'cord_forum_post_change_list');
		lists[1]!.answer([post(4, 1, 1, by_bea), post(5, 1, 1, by_bea)], false, thread_at(3, 5));
		await settle();
		assert.strictEqual(state.waiting_count, 2);
		assert.deepEqual(seqs(state.show_waiting()), [4, 5]);
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE * 4);
		assert.strictEqual(lists.length, 2);
	});

	test('a late push within the grace needs no read', async () => {
		const { state, push, lists, timers } = await open_live([post(1, null, 0)]);
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE / 2);
		push(post(2, 1, 1, by_bea), thread_at(1, 2));
		assert.strictEqual(timers.pending_count, 0);
		assert.strictEqual(state.waiting_count, 2);
		assert.strictEqual(lists.length, 1);
	});

	test('a count that can’t be met is read for once for each copy of the thread', async () => {
		const { push, lists, timers } = await open_live([post(1, null, 0)]);
		push(post(2, 1, 1, by_bea), thread_at(9, 2));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([post(2, 1, 1, by_bea)], false, thread_at(9, 2));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX);
		push(post(2, 1, 1, by_bea), thread_at(9, 2));
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX);
		assert.strictEqual(lists.length, 2);
		push(post(3, 1, 1, by_bea), thread_at(10, 3));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		assert.strictEqual(lists.length, 3);
	});

	test('a reply held without its parent is read for, though an own reply not yet counted makes up the number', async () => {
		const { state, push, lists, creates, timers } = await open_live([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		creates[0]!.answer(post(4, 1, 1, { nonce: 'nonce1' }));
		if (sent.ok) await sent.settled;
		// 2 was lost, and 3 answers it
		push(post(3, 2, 2, by_bea), thread_at(2, 3));
		assert.strictEqual(state.tree.posts.size + state.tree.waiting.size, 3);
		assert.strictEqual(state.waiting_count, 0);
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		assert.strictEqual(lists.length, 2);
		lists[1]!.answer([post(2, 1, 1, by_bea), post(3, 2, 2, by_bea)], false, thread_at(2, 3));
		await settle();
		assert.strictEqual(state.waiting_count, 2);
	});

	test('a failed read for a short thread waits out its backoff, whatever is pushed', async () => {
		const { state, push, lists, timers } = await open_live([post(1, null, 0)]);
		// 2 was lost
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		lists[1]!.fail(lost());
		await settle();
		push(post(4, 1, 1, by_bea), thread_at(3, 4));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		push(post(5, 1, 1, by_bea), thread_at(4, 5));
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		assert.strictEqual(lists.length, 2);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY - CORD_FORUM_THREAD_SHORT_GRACE * 2);
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer(
			[2, 3, 4, 5].map((seq) => post(seq, 1, 1, by_bea)),
			false,
			thread_at(4, 5)
		);
		await settle();
		assert.strictEqual(state.waiting_count, 4);
		assert.strictEqual(state.thread?.reply_count, 4);
	});

	test('a grace that ends while a read runs asks for no other, whose end checks again', async () => {
		const { state, push, lists, timers } = await open_live([post(1, null, 0)]);
		// 2 was lost
		push(post(3, 1, 1, by_bea), thread_at(2, 3));
		const caught = state.catch_up();
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE);
		lists[1]!.fail(lost());
		await caught;
		assert.strictEqual(lists.length, 2, 'the failure waits out its backoff');
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists.length, 3);
	});

	test('its authors are named, the waiting ones among them, and whom they mention', async () => {
		const { state, push } = await open_live([post(1, null, 0)]);
		push(post(2, 1, 1, by_bea), thread_at(1, 2));
		push(post(3, 1, 1, { author_id: null, mentions: [CYD] }), thread_at(2, 3));
		assert.deepEqual([...state.named_actor_ids], [ADA, BEA, null, CYD]);
	});

	test('a catch-up of several pages isn’t taken for short between them', async () => {
		const { state, lists, timers } = await open_live([post(1, null, 0)]);
		const caught = state.catch_up();
		lists[1]!.answer([post(2, 1, 1, by_bea)], true, thread_at(2, 3));
		await settle();
		timers.advance(CORD_FORUM_THREAD_SHORT_GRACE * 2);
		lists[2]!.answer([post(3, 1, 1, by_bea)], false, thread_at(2, 3));
		await caught;
		assert.strictEqual(lists.length, 3);
		assert.strictEqual(state.waiting_count, 2);
	});
});
