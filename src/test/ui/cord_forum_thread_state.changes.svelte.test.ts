import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_FORUM_POST_MAX,
	ERROR_CORD_FORUM_POST_FORBIDDEN,
	ERROR_CORD_FORUM_THREAD_LOCKED,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordForumPostDeleteOutput,
	type CordForumPostJson,
	type CordForumPostListOutput,
	type CordForumPostUpdateOutput,
	type CordForumThreadJson,
	type CordForumThreadUpdateOutput,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CordForumThreadState } from '#lib/ui/cord_forum_thread_state.svelte.ts';
import {
	CORD_EDIT_UNKNOWN_MESSAGE,
	CORD_FORUM_EDIT_EMPTY_MESSAGE,
	CORD_FORUM_EDIT_GONE_MESSAGE,
	CORD_FORUM_EDIT_TOO_LONG_MESSAGE,
	CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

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
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
const BEA = '66666666-6666-4666-8666-666666666666' as Uuid;

const IDS = { cord_id: PORCH, space_id: GARDEN, thread_id: THREAD };

/** The post of `THREAD` numbered `seq`, by ada, answering the post numbered `parent`. */
const post = (
	seq: number,
	parent: number | null,
	overrides: Partial<CordForumPostJson> = {}
): CordForumPostJson =>
	create_forum_post(seq, parent, parent === null ? 0 : 1, {
		space_id: GARDEN,
		thread_id: THREAD,
		author_id: ADA,
		...overrides
	});

/** `THREAD` with `reply_count` replies, the last at `activity_seq`. */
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

const DELETED = { body: '', deleted_at: '2026-01-01T00:00:03Z' };

type Api = ThrowingApi<FrontendActionsApi>;
type UpdateInput = Parameters<Api['cord_forum_post_update']>[0];
type DeleteInput = Parameters<Api['cord_forum_post_delete']>[0];
type ThreadUpdateInput = Parameters<Api['cord_forum_thread_update']>[0];

/** A held call: its input, and how the test answers it. */
interface Held<I, O> {
	input: I;
	answer: (output: O) => void;
	fail: (error: unknown) => void;
}

/** A state signed in as ada on fake timers, `posts` loaded as one page, its writes answered by hand. */
const open = async (
	posts: Array<CordForumPostJson>,
	thread: CordForumThreadJson = thread_at(posts.length - 1, posts.at(-1)?.seq ?? 1)
) => {
	const updates: Array<Held<UpdateInput, CordForumPostUpdateOutput>> = [];
	const deletes: Array<Held<DeleteInput, CordForumPostDeleteOutput>> = [];
	const thread_updates: Array<Held<ThreadUpdateInput, CordForumThreadUpdateOutput>> = [];
	const hold =
		<I, O>(list: Array<Held<I, O>>) =>
		(input: I) =>
			new Promise<O>((resolve, reject) => list.push({ input, answer: resolve, fail: reject }));
	let gone = 0;
	const held_holds: Array<CordHoldJson> = [];
	const api = create_stub_api<Api>({
		cord_forum_post_list: () =>
			Promise.resolve<CordForumPostListOutput>({
				thread,
				posts,
				has_more: false,
				unread: [],
				last_change: thread.changed_seq
			}),
		cord_forum_post_update: hold(updates),
		cord_forum_post_delete: hold(deletes),
		cord_forum_thread_update: hold(thread_updates)
	});
	const state = new CordForumThreadState({
		api,
		...IDS,
		timers: new FakeTimers(),
		get_self_actor_id: () => ADA,
		on_space_gone: () => gone++,
		on_held: (hold) => held_holds.push(hold)
	});
	await state.fetch();
	const push = (p: CordForumPostJson | null, t: CordForumThreadJson): void =>
		state.receive({ cord_id: PORCH, space_id: GARDEN, thread: t, post: p });
	return { state, updates, deletes, thread_updates, push, gone: () => gone, held_holds };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const lost = () => rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable);

describe('CordForumThreadState editing', () => {
	test('opens only your own post that stands, one at a time', async () => {
		const { state } = await open([
			post(1, null),
			post(2, 1, { author_id: BEA }),
			post(3, 1, { ...DELETED, revision: 1 }),
			post(4, 1)
		]);
		assert.isFalse(state.start_edit(id(2)), 'someone else’s');
		assert.isFalse(state.start_edit(id(3)), 'deleted');
		assert.isFalse(state.start_edit(id(9)), 'not held');
		assert.isTrue(state.start_edit(id(1)));
		assert.isTrue(state.start_edit(id(4)));
		assert.strictEqual(state.editing, id(4));
		state.cancel_edit();
		assert.isNull(state.editing);
	});

	test('refuses with words what the server would, sending nothing', async () => {
		const { state, updates } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		assert.deepEqual(state.save_edit('  '), { ok: false, message: CORD_FORUM_EDIT_EMPTY_MESSAGE });
		assert.deepEqual(state.save_edit('x'.repeat(CORD_FORUM_POST_MAX + 1)), {
			ok: false,
			message: CORD_FORUM_EDIT_TOO_LONG_MESSAGE
		});
		state.start_edit(id(1));
		assert.deepEqual(state.save_edit('words', ' '), {
			ok: false,
			message: CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE
		});
		state.cancel_edit();
		assert.deepEqual(state.save_edit('words'), {
			ok: false,
			message: CORD_FORUM_EDIT_GONE_MESSAGE
		});
		assert.strictEqual(updates.length, 0);
	});

	test('words unchanged close the edit, sending nothing', async () => {
		const { state, updates } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		const sent = state.save_edit(' p2 ');
		assert.isTrue(sent.ok && (await sent.settled).ok);
		assert.isNull(state.editing);
		state.start_edit(id(1));
		state.save_edit('p1', 'the garden');
		assert.isNull(state.editing);
		assert.strictEqual(updates.length, 0);
	});

	test('isn’t shown until the server answers, then takes its copy and closes', async () => {
		const { state, updates } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		const sent = state.save_edit('better');
		assert.deepEqual(updates[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			post_id: id(2),
			body: 'better'
		});
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'p2');
		assert.strictEqual(state.editing, id(2));
		updates[0]!.answer({
			outcome: 'written',
			thread: thread_at(1, 2, { changed_seq: 3 }),
			post: post(2, 1, { body: 'better', revision: 1, changed_seq: 3 })
		});
		assert.isTrue(sent.ok && (await sent.settled).ok);
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'better');
		assert.isNull(state.editing);
		assert.strictEqual(state.waiting_count, 0);
	});

	test('an edit waiting for approval closes, the post standing as it is, its hold handed over', async () => {
		const { state, updates, held_holds } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		const sent = state.save_edit('better');
		const hold = create_forum_hold(1, id(1), thread_at(1, 2).id, {
			act: 'edit',
			parent_id: null,
			edits_id: id(2),
			nonce: null,
			body: 'better'
		});
		updates[0]!.answer({ outcome: 'waiting', hold });
		assert.isTrue(sent.ok && (await sent.settled).ok);
		assert.deepEqual(held_holds, [hold]);
		assert.strictEqual(state.tree.posts.get(id(2))!.body, 'p2');
		assert.isNull(state.editing);
	});

	test('an opening post’s edit carries the title only when it changed', async () => {
		const { state, updates } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(1));
		state.save_edit('p1', ' a new title ');
		assert.deepEqual(updates[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			post_id: id(1),
			body: 'p1',
			title: 'a new title'
		});
		updates[0]!.answer({
			outcome: 'written',
			thread: thread_at(1, 2, { title: 'a new title', changed_seq: 3 }),
			post: post(1, null, { revision: 1, changed_seq: 3 })
		});
		await settle();
		assert.strictEqual(state.thread?.title, 'a new title');
		state.start_edit(id(1));
		state.save_edit('new words', 'a new title');
		assert.notProperty(updates[1]!.input, 'title');
		// a reply carries none, whatever it's given
		state.start_edit(id(2));
		state.save_edit('reply words', 'ignored');
		assert.notProperty(updates[2]!.input, 'title');
	});

	test('a failure keeps it open with words; one lost says it may have saved', async () => {
		const { state, updates } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		const refused = state.save_edit('better');
		updates[0]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_LOCKED));
		const settled = refused.ok ? await refused.settled : null;
		assert.deepEqual(settled, {
			ok: false,
			status: 'failed',
			message: "This thread is locked. Only the cord's owners and stewards can write in it."
		});
		assert.strictEqual(state.editing, id(2));
		const dropped = state.save_edit('better');
		updates[1]!.fail(lost());
		assert.deepEqual(dropped.ok ? await dropped.settled : null, {
			ok: false,
			status: 'unknown',
			message: CORD_EDIT_UNKNOWN_MESSAGE
		});
	});

	test('an edit open on a post deleted closes', async () => {
		const { state, push } = await open([post(1, null), post(2, 1)]);
		state.start_edit(id(2));
		push(
			post(2, 1, { ...DELETED, revision: 1, changed_seq: 3 }),
			thread_at(1, 2, { changed_seq: 3 })
		);
		assert.isNull(state.editing);
	});
});

describe('CordForumThreadState deleting', () => {
	test('merges the tombstone answered, in place', async () => {
		const { state, deletes } = await open([post(1, null), post(2, 1, { author_id: BEA })]);
		const deleted = state.delete_post(id(2));
		assert.deepEqual(deletes[0]!.input, { cord_id: PORCH, space_id: GARDEN, post_id: id(2) });
		deletes[0]!.answer({
			thread: thread_at(1, 2, { live_count: 1, changed_seq: 3 }),
			post: post(2, 1, {
				...DELETED,
				author_id: BEA,
				deleted_by_author: false,
				revision: 1,
				changed_seq: 3
			})
		});
		assert.isTrue(await deleted);
		assert.isFalse(state.tree.posts.get(id(2))!.deleted_by_author);
		assert.strictEqual(state.waiting_count, 0);
		assert.isFalse(await state.delete_post(id(2)), 'already deleted, nothing asked');
		assert.strictEqual(deletes.length, 1);
	});

	test('a refusal is on its slot, by the post', async () => {
		const { state, deletes } = await open([post(1, null), post(2, 1, { author_id: BEA })]);
		const deleted = state.delete_post(id(2));
		deletes[0]!.fail(rpc_error(ERROR_CORD_FORUM_POST_FORBIDDEN));
		assert.isFalse(await deleted);
		assert.ok(state.post_delete.error(id(2)));
		assert.isNull(state.post_delete.error(id(1)));
	});

	test('deleting its last post turns the thread not found', async () => {
		const { state, deletes } = await open([post(1, null)]);
		const deleted = state.delete_post(id(1));
		deletes[0]!.answer({
			thread: thread_at(0, 1, { title: '', live_count: 0, changed_seq: 2 }),
			post: post(1, null, { ...DELETED, deleted_by_author: true, revision: 1, changed_seq: 2 })
		});
		await deleted;
		assert.isTrue(state.not_found);
	});

	test('a refusal saying the space is gone is told', async () => {
		const { state, deletes, gone } = await open([post(1, null)]);
		const deleted = state.delete_post(id(1));
		deletes[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await deleted;
		assert.strictEqual(gone(), 1);
	});
});

describe('CordForumThreadState pinning and locking', () => {
	test('sends the flags asked, and takes the thread answered', async () => {
		const { state, thread_updates } = await open([post(1, null)]);
		const updated = state.update_thread({ locked: true });
		assert.deepEqual(thread_updates[0]!.input, {
			cord_id: PORCH,
			space_id: GARDEN,
			thread_id: THREAD,
			locked: true
		});
		assert.isTrue(state.thread_update.loading);
		thread_updates[0]!.answer({ thread: thread_at(0, 1, { locked: true, changed_seq: 2 }) });
		assert.isTrue(await updated);
		assert.isTrue(state.thread?.locked);
		const refused = state.update_thread({ pinned: true });
		thread_updates[1]!.fail(rpc_error(ERROR_CORD_FORUM_POST_FORBIDDEN));
		assert.isFalse(await refused);
		assert.ok(state.thread_update.error);
		assert.isFalse(state.thread?.pinned);
	});

	test('an answer older than a push already taken changes nothing', async () => {
		const { state, thread_updates, push } = await open([post(1, null)]);
		const updated = state.update_thread({ pinned: true });
		push(null, thread_at(0, 1, { pinned: true, locked: true, changed_seq: 3 }));
		thread_updates[0]!.answer({ thread: thread_at(0, 1, { pinned: true, changed_seq: 2 }) });
		await updated;
		assert.isTrue(state.thread?.locked);
	});
});

describe('CordForumThreadState waiting replies deleted before they’re shown', () => {
	test('aren’t counted or answered, though they go in their places', async () => {
		const { state, push } = await open([post(1, null)]);
		push(post(2, 1, { author_id: BEA }), thread_at(1, 2));
		push(post(3, 2, { author_id: BEA, depth: 2 }), thread_at(2, 3));
		assert.strictEqual(state.waiting_count, 2);
		push(
			post(2, 1, {
				...DELETED,
				author_id: BEA,
				deleted_by_author: true,
				revision: 1,
				changed_seq: 4
			}),
			thread_at(2, 3, { live_count: 2, changed_seq: 4 })
		);
		assert.strictEqual(state.waiting_count, 1);
		assert.deepEqual(state.show_waiting(), [id(3)]);
		assert.isTrue(state.tree.posts.has(id(2)), 'the reply has its parent');
		// one alone, deleted, makes no count at all
		push(post(5, 1, { author_id: BEA }), thread_at(3, 5));
		push(
			post(5, 1, {
				...DELETED,
				author_id: BEA,
				deleted_by_author: true,
				revision: 1,
				changed_seq: 6
			}),
			thread_at(3, 5, { live_count: 2, changed_seq: 6 })
		);
		assert.strictEqual(state.waiting_count, 0);
	});
});
