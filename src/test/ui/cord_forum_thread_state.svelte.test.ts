import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordForumPostCreateOutput,
	type CordForumPostJson,
	type CordForumPostListOutput,
	type CordForumThreadJson
} from '#lib/cord_action_specs.ts';
import { CordForumThreadState } from '#lib/ui/cord_forum_thread_state.svelte.ts';
import { to_cord_forum_nodes, type CordForumNode } from '#lib/ui/cord_forum_tree.ts';
import {
	CORD_FORUM_NOT_OPEN_MESSAGE,
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { cord_error_text } from './cord_error_text.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const GARDEN = '22222222-2222-4222-8222-222222222222' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;
const OTHER_THREAD = '55555555-5555-4555-8555-555555555555' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;

/** A post's id, from its `seq`, so a test can name it. */
const id = (seq: number): Uuid =>
	`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}` as Uuid;

/** The post numbered `seq`, answering the post numbered `parent` (`null`: the opening post). */
const post = (seq: number, parent: number | null, depth: number): CordForumPostJson => ({
	id: id(seq),
	space_id: GARDEN,
	thread_id: THREAD,
	parent_id: parent === null ? null : id(parent),
	depth,
	seq,
	author_id: ADA,
	body: `p${seq}`,
	created_at: '2026-01-01T00:00:00Z',
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`,
	revision: 0,
	deleted_by_author: null
});

const THREAD_JSON: CordForumThreadJson = {
	id: THREAD,
	space_id: GARDEN,
	seq: 1,
	title: 'the garden',
	author_id: ADA,
	created_at: '2026-01-01T00:00:00Z',
	activity_seq: 1,
	activity_at: '2026-01-01T00:00:00Z',
	reply_count: 0,
	pinned: false,
	locked: false
};

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_forum_post_list']>[0];
type CreateInput = Parameters<Api['cord_forum_post_create']>[0];

/** An API whose list and create answers the test gives by hand, in call order. */
const create_held_api = () => {
	const lists: Array<{
		input: ListInput;
		answer: (posts: Array<CordForumPostJson>, has_more: boolean) => void;
		fail: (error: unknown) => void;
	}> = [];
	const creates: Array<{
		input: CreateInput;
		answer: (post: CordForumPostJson) => void;
		fail: (error: unknown) => void;
	}> = [];
	const api = create_stub_api<Api>({
		cord_forum_post_list: (input: ListInput) =>
			new Promise<CordForumPostListOutput>((resolve, reject) => {
				lists.push({
					input,
					answer: (posts, has_more) => resolve({ thread: THREAD_JSON, posts, has_more }),
					fail: reject
				});
			}),
		cord_forum_post_create: (input: CreateInput) =>
			new Promise<CordForumPostCreateOutput>((resolve, reject) => {
				creates.push({ input, answer: (p) => resolve({ post: p }), fail: reject });
			})
	});
	return { api, lists, creates };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The laid-out nodes as `[seq, names_parent, children]`. */
type Shape = [seq: number, names_parent: boolean, replies: Array<Shape>];
const shape = (nodes: ReadonlyArray<CordForumNode>): Array<Shape> =>
	nodes.map((n) => [n.post.seq, n.names_parent, shape(n.replies)]);

/** A state over a held API, `posts` loaded as one page. */
const open = async (posts: Array<CordForumPostJson>) => {
	const held = create_held_api();
	let nonces = 0;
	const gone: Array<[Uuid, Uuid]> = [];
	const state = new CordForumThreadState({
		api: held.api,
		create_nonce: () => `nonce${++nonces}`,
		on_space_gone: (cord_id, space_id) => gone.push([cord_id, space_id])
	});
	const fetched = state.fetch(PORCH, GARDEN, THREAD);
	held.lists[0]!.answer(posts, false);
	await fetched;
	return { ...held, state, gone };
};

describe('CordForumThreadState loading', () => {
	test('reads every page before showing any', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api, page_size: 2 });
		const fetched = state.fetch(PORCH, GARDEN, THREAD);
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

	test('a page saying more with nothing in it ends the read', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api });
		const fetched = state.fetch(PORCH, GARDEN, THREAD);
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
		const gone: Array<unknown> = [];
		const state = new CordForumThreadState({ api, on_space_gone: () => gone.push(1) });
		const fetched = state.fetch(PORCH, GARDEN, THREAD);
		lists[0]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
		await fetched;
		assert.isTrue(state.not_found);
		assert.isFalse(state.loaded);
		assert.deepEqual(gone, []);
	});

	test('a space gone is told once, and isn’t a missing thread', async () => {
		const { api, lists } = create_held_api();
		const gone: Array<[Uuid, Uuid]> = [];
		const state = new CordForumThreadState({
			api,
			on_space_gone: (cord_id, space_id) => gone.push([cord_id, space_id])
		});
		const fetched = state.fetch(PORCH, GARDEN, THREAD);
		lists[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await fetched;
		assert.isFalse(state.not_found);
		assert.deepEqual(gone, [[PORCH, GARDEN]]);
		assert.strictEqual(
			cord_error_text(state.list.error),
			"That space is gone, or isn't open to you."
		);
		const again = state.fetch(PORCH, GARDEN, THREAD);
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await again;
		assert.strictEqual(gone.length, 1);
	});

	test('an answer for a thread the state moved off is dropped', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api });
		const first = state.fetch(PORCH, GARDEN, THREAD);
		const second = state.fetch(PORCH, GARDEN, OTHER_THREAD);
		lists[0]!.answer([post(1, null, 0)], false);
		await first;
		assert.isFalse(state.loaded);
		assert.strictEqual(state.tree.posts.size, 0);
		lists[1]!.answer([{ ...post(7, null, 0), thread_id: OTHER_THREAD }], false);
		await second;
		assert.strictEqual(state.opening?.seq, 7);
	});
});

describe('CordForumThreadState catching up', () => {
	test('reads every page past the tail a page held', async () => {
		const { state, lists } = await open([post(1, null, 0), post(2, 1, 1)]);
		const caught = state.catch_up();
		assert.strictEqual(lists[1]!.input.after_seq, 2);
		lists[1]!.answer([post(3, 1, 1)], true);
		await settle();
		// merged as it arrives
		assert.isTrue(state.tree.posts.has(id(3)));
		assert.strictEqual(lists[2]!.input.after_seq, 3);
		lists[2]!.answer([post(4, 3, 2)], false);
		await caught;
		assert.strictEqual(state.tree.loaded_through_seq, 4);
		assert.strictEqual(lists.length, 3);
	});

	test('an own reply doesn’t move the tail, so what others wrote before it loads', async () => {
		const { state, lists, creates } = await open([post(1, null, 0), post(2, 1, 1)]);
		const sent = state.reply(id(1), 'mine');
		creates[0]!.answer(post(5, 1, 1));
		if (sent.ok) await sent.settled;
		assert.strictEqual(state.tree.loaded_through_seq, 2);
		const caught = state.catch_up();
		assert.strictEqual(lists[1]!.input.after_seq, 2);
		lists[1]!.answer([post(3, 2, 2), post(4, 1, 1), post(5, 1, 1)], false);
		await caught;
		assert.deepEqual(
			(state.tree.replies.get(id(1)) ?? []).map((r) => state.tree.posts.get(r)!.seq),
			[2, 4, 5]
		);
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
		assert.strictEqual(lists[1]!.input.after_seq, 1);
	});

	test('reads nothing before the thread has loaded, or while a read is on its way', async () => {
		const { api, lists } = create_held_api();
		const state = new CordForumThreadState({ api });
		await state.catch_up();
		assert.strictEqual(lists.length, 0);
		const fetched = state.fetch(PORCH, GARDEN, THREAD);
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
	test('refuses a blank reply, and one before the thread loads, sending nothing', async () => {
		const { api, creates } = create_held_api();
		const unopened = new CordForumThreadState({ api });
		const early = unopened.reply(id(1), 'hello');
		assert.strictEqual(!early.ok && early.message, CORD_FORUM_NOT_OPEN_MESSAGE);
		const { state, creates: opened_creates } = await open([post(1, null, 0)]);
		const blank = state.reply(id(1), '  \n ');
		assert.strictEqual(!blank.ok && blank.message, CORD_FORUM_POST_EMPTY_MESSAGE);
		assert.strictEqual(creates.length + opened_creates.length, 0);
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
		assert.strictEqual(settled?.ok && settled.post.id, id(4));
		assert.deepEqual(state.tree.replies.get(id(3)), [id(4)]);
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

	test('a reply answered after a move to another thread isn’t held there', async () => {
		const { state, creates, lists } = await open([post(1, null, 0)]);
		const sent = state.reply(id(1), 'hello');
		const moved = state.fetch(PORCH, GARDEN, OTHER_THREAD);
		lists[1]!.answer([{ ...post(7, null, 0), thread_id: OTHER_THREAD }], false);
		await moved;
		creates[0]!.answer(post(8, 1, 1));
		const settled = sent.ok ? await sent.settled : null;
		assert.isTrue(settled?.ok);
		assert.isFalse(state.tree.posts.has(id(8)));
	});
});
