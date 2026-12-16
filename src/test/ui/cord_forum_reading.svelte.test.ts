import { assert, describe, test } from 'vitest';
import { create_stub_api } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumPostJson } from '#lib/cord_action_specs.ts';
import { CordForumReadState } from '#lib/ui/cord_forum_read_state.svelte.ts';
import { CordForumReading } from '#lib/ui/cord_forum_reading.svelte.ts';
import {
	CORD_FORUM_TREE_EMPTY,
	cord_forum_tree_add_page,
	cord_forum_tree_add_post,
	cord_forum_tree_release,
	cord_forum_tree_take
} from '#lib/ui/cord_forum_tree.ts';
import { CORD_MARK_DURATION, CordMarks } from '#lib/ui/cord_marks.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_forum_post, create_forum_thread, to_row_id as id } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

type Api = ThrowingApi<FrontendActionsApi>;
type ThroughInput = Parameters<Api['cord_forum_thread_read_through']>[0];

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BOARD = '10000000-0000-4000-8000-000000000001' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;
const MAL = '55555555-5555-4555-8555-555555555555' as Uuid;
const IDS = { cord_id: PORCH, space_id: BOARD, thread_id: THREAD };

const post = (seq: number, parent: number | null, depth: number): CordForumPostJson =>
	create_forum_post(seq, parent, depth, { space_id: BOARD, thread_id: THREAD, author_id: MAL });

/** The thread's posts: 4 answers 2, so reading order is 1, 2, 4, 3, 5. */
const POSTS = [post(1, null, 0), post(2, 1, 1), post(3, 1, 1), post(4, 2, 2), post(5, 1, 1)];

/**
 * An open thread holding `POSTS`, those in `unread` unread, those in
 * `mentioning` naming the reader, on a visible page.
 */
const create = (unread: Array<number> = [1, 2, 3, 4, 5], mentioning: Array<number> = []) => {
	const timers = new FakeTimers();
	const through: Array<{ input: ThroughInput; answer: () => void; fail: () => void }> = [];
	const read_state = new CordForumReadState({
		api: create_stub_api<Api>({
			cord_forum_unread_list: () => new Promise(() => {}),
			cord_forum_thread_read_through: (input: ThroughInput) =>
				new Promise<{ read_seq: number }>((resolve, reject) => {
					through.push({
						input,
						answer: () => resolve({ read_seq: input.seq }),
						fail: () => reject(new Error('lost'))
					});
				})
		}),
		get_cord_ids: () => [PORCH],
		get_subscribed: () => new Map([[PORCH, 1]]),
		visibility: { visible: true },
		get_self_actor_id: () => ME,
		timers
	});
	read_state.sync();
	const thread = create_forum_thread(1, { id: THREAD, space_id: BOARD, activity_seq: 5 });
	const page = { tree: cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, POSTS) };
	read_state.learn_posts(PORCH, BOARD, 0, {
		thread,
		posts: POSTS.map((p) => (mentioning.includes(p.seq) ? { ...p, mentions: [ME] } : p)),
		has_more: false,
		unread,
		last_change: 5
	});
	const marks = new CordMarks({ timers });
	const reading = new CordForumReading({
		...IDS,
		read_state,
		get_tree: () => page.tree,
		marks
	});
	const set_visible = (visible: boolean): void => {
		marks.set_visible(visible);
		reading.set_visible(visible);
	};
	set_visible(true);
	reading.sync_marks();
	/** A reply arrives over the socket, and waits behind the toast. */
	const push = (p: CordForumPostJson): void => {
		read_state.receive_forum_event({ cord_id: PORCH, space_id: BOARD, thread, post: p });
		page.tree = cord_forum_tree_take(page.tree, [p]);
	};
	const unread_seqs = (): Array<number> => read_state.thread(BOARD, THREAD)?.seqs ?? [];
	return { timers, through, read_state, page, marks, reading, set_visible, push, unread_seqs };
};

describe('CordForumReading, seeing', () => {
	test('a post in view is read, alone, and opening the thread reads none', () => {
		const { reading, unread_seqs } = create();
		assert.strictEqual(reading.count, 5);
		reading.set_in_view(POSTS[1]!, true);
		assert.strictEqual(reading.count, 4);
		assert.isFalse(reading.is_unread(POSTS[1]!));
		assert.deepEqual(unread_seqs(), [1, 3, 4, 5]);
	});

	test('a hidden page reads nothing, and what is in view as it comes back', () => {
		const { reading, set_visible, unread_seqs } = create();
		set_visible(false);
		reading.set_in_view(POSTS[0]!, true);
		reading.set_in_view(POSTS[1]!, true);
		reading.set_in_view(POSTS[1]!, false);
		assert.strictEqual(reading.count, 5);
		set_visible(true);
		assert.deepEqual(unread_seqs(), [2, 3, 4, 5]);
	});

	test('what waits behind the toast is neither counted nor read, until it is shown', () => {
		const { reading, push, unread_seqs } = create([]);
		push(post(6, 1, 1));
		assert.strictEqual(reading.count, 0);
		assert.isNull(reading.next_unread(() => true));
		assert.deepEqual(unread_seqs(), [6]);
		const late = create([]);
		late.push(post(6, 1, 1));
		late.page.tree = cord_forum_tree_release(late.page.tree).tree;
		assert.strictEqual(late.reading.count, 1);
		assert.strictEqual(
			late.reading.next_unread(() => true),
			id(6)
		);
	});
});

describe('CordForumReading, the marks', () => {
	test('the unread posts are marked, and one seen fades in its own time', () => {
		const { reading, marks, timers } = create([2, 3]);
		assert.isUndefined(marks.status(id(1)));
		assert.strictEqual(marks.status(id(2)), 'standing');
		reading.set_in_view(POSTS[1]!, true);
		marks.set_in_view(id(2), true);
		reading.sync_marks();
		assert.strictEqual(marks.status(id(2)), 'standing');
		timers.advance(CORD_MARK_DURATION);
		assert.strictEqual(marks.status(id(2)), 'faded');
		assert.strictEqual(marks.status(id(3)), 'standing');
	});

	test('one read without being seen here fades at once', () => {
		const { reading, read_state, marks } = create([2, 3]);
		read_state.mark_seen(BOARD, THREAD, [3]);
		reading.sync_marks();
		assert.strictEqual(marks.status(id(3)), 'faded');
		assert.strictEqual(marks.status(id(2)), 'standing');
	});

	test("syncing again doesn't start a mark over", () => {
		const { reading, marks, timers } = create([2]);
		marks.set_in_view(id(2), true);
		timers.advance(CORD_MARK_DURATION);
		reading.sync_marks();
		assert.strictEqual(marks.status(id(2)), 'faded');
	});
});

describe('CordForumReading, the next unread', () => {
	test('goes in reading order, past what the reader has come to, then from the top', () => {
		const { reading } = create([2, 3, 4]);
		assert.strictEqual(
			reading.next_unread(() => true),
			id(2)
		);
		const past = new Set([id(1), id(2)]);
		assert.strictEqual(
			reading.next_unread((p) => !past.has(p)),
			id(4),
			'4 answers 2'
		);
		assert.strictEqual(
			reading.next_unread(() => false),
			id(2)
		);
	});
});

describe('CordForumReading, the next mention', () => {
	test('counts the unread posts shown that mention the reader, and drops as they are read', () => {
		const { reading } = create([2, 3, 4], [1, 3, 4]);
		// 1 mentions the reader but is read
		assert.strictEqual(reading.mention_count, 2);
		reading.set_in_view(POSTS[3]!, true);
		assert.strictEqual(reading.mention_count, 1);
		assert.strictEqual(reading.count, 2);
	});

	test('goes by the next unread rule over the posts that mention the reader alone', () => {
		const { reading } = create([2, 3, 4, 5], [3, 4, 5]);
		assert.strictEqual(
			reading.next_mention(() => true),
			id(4),
			'4 answers 2, so comes before 3'
		);
		const past = new Set([id(1), id(2), id(4)]);
		assert.strictEqual(
			reading.next_mention((p) => !past.has(p)),
			id(3)
		);
		assert.strictEqual(
			reading.next_mention(() => false),
			id(4),
			'then from the top'
		);
		// the next unread goes to 2, which mentions no one
		assert.strictEqual(
			reading.next_unread(() => true),
			id(2)
		);
	});

	test('none, with none mentioning the reader', () => {
		const { reading } = create([2, 3]);
		assert.strictEqual(reading.mention_count, 0);
		assert.isNull(reading.next_mention(() => true));
	});
});

describe('CordForumReading, mark all read', () => {
	test('names the whole thread held', async () => {
		const { reading, through } = create();
		const marked = reading.mark_all_read();
		assert.isTrue(reading.marking);
		assert.deepEqual(through[0]!.input, { ...IDS, seq: 5 });
		through[0]!.answer();
		await marked;
		assert.strictEqual(reading.count, 0);
		assert.isFalse(reading.marking);
	});

	test('what waits behind the toast stays unread, and one shown past it is read', async () => {
		const { reading, through, push, page, unread_seqs } = create();
		push(post(6, 1, 1));
		// shown at once though newer, as a reply of this reader's other tab is
		const shown = post(7, 1, 1);
		push(shown);
		page.tree = cord_forum_tree_add_post(page.tree, shown);
		assert.strictEqual(reading.count, 6);
		const marked = reading.mark_all_read();
		// and one posted while it's pressed
		push(post(8, 1, 1));
		assert.strictEqual(through[0]!.input.seq, 5);
		through[0]!.answer();
		await marked;
		assert.deepEqual(unread_seqs(), [6, 8]);
		assert.strictEqual(reading.count, 0);
	});

	test('a waiting post older than the pages read is left out too', async () => {
		const { reading, through, page } = create([3, 5]);
		const waiting = new Map([[id(4), POSTS[3]!]]);
		const posts = new Map([...page.tree.posts].filter(([key]) => key !== id(4)));
		page.tree = { ...page.tree, posts, waiting };
		const marked = reading.mark_all_read();
		assert.strictEqual(through[0]!.input.seq, 3);
		through[0]!.answer();
		await marked;
	});

	test('a failure reads nothing, and goes as the page closes', async () => {
		const { reading, read_state, through, push, page } = create();
		push(post(6, 1, 1));
		const shown = post(7, 1, 1);
		push(shown);
		page.tree = cord_forum_tree_add_post(page.tree, shown);
		const marked = reading.mark_all_read();
		through[0]!.fail();
		await marked;
		assert.strictEqual(reading.count, 6);
		assert.isNotNull(read_state.marking_thread.error(THREAD));
		reading.dispose();
		assert.isNull(read_state.marking_thread.error(THREAD));
	});
});
