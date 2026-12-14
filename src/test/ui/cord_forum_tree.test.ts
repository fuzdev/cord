import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumPostJson } from '#lib/cord_action_specs.ts';
import {
	CORD_FORUM_TREE_EMPTY,
	cord_forum_tree_add_page,
	cord_forum_tree_add_post,
	cord_forum_tree_insertable,
	cord_forum_tree_release,
	cord_forum_tree_take,
	to_cord_forum_nodes,
	type CordForumNode,
	type CordForumTree
} from '#lib/ui/cord_forum_tree.ts';

const SPACE = '11111111-1111-4111-8111-111111111111' as Uuid;
const THREAD = '22222222-2222-4222-8222-222222222222' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;

/** A post's id, from its `seq`, so a test can name it. */
const id = (seq: number): Uuid =>
	`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}` as Uuid;

/** The post numbered `seq`, answering the post numbered `parent` (`null`: the opening post). */
const post = (
	seq: number,
	parent: number | null,
	depth: number,
	overrides: Partial<CordForumPostJson> = {}
): CordForumPostJson => ({
	id: id(seq),
	space_id: SPACE,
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
	deleted_by_author: null,
	...overrides
});

/** The `seq`s of the replies held under the post numbered `seq`. */
const replies_of = (tree: CordForumTree, seq: number): Array<number> =>
	(tree.replies.get(id(seq)) ?? []).map((reply_id) => tree.posts.get(reply_id)!.seq);

/**
 * The laid-out nodes as `[seq, names_parent, children]`, for comparing
 * shapes: a flat post always names what it answers.
 */
type Shape = [seq: number, names_parent: boolean, replies: Array<Shape>];
const shape = (nodes: ReadonlyArray<CordForumNode>): Array<Shape> =>
	nodes.map((n) => {
		assert.ok(!n.flat || n.names_parent, `a flat post names its parent (${n.post.seq})`);
		return [n.post.seq, n.names_parent, shape(n.replies)];
	});

/** Each laid-out post's `seq` and whether the page names what it answers, in reading order. */
const named = (nodes: ReadonlyArray<CordForumNode>): Array<[number, boolean]> =>
	nodes.flatMap((n) => [[n.post.seq, n.names_parent] as [number, boolean], ...named(n.replies)]);

/** A chain from the opening post, each post replying to the one before, `length` replies deep. */
const chain = (length: number): Array<CordForumPostJson> => [
	post(1, null, 0),
	...Array.from({ length }, (_, i) => post(i + 2, i + 1, i + 1))
];

describe('cord_forum_tree_add_page', () => {
	test('holds the opening post and each post’s replies in seq order', () => {
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
			post(1, null, 0),
			post(2, 1, 1),
			post(3, 2, 2),
			post(4, 1, 1),
			post(5, 2, 2)
		]);
		assert.strictEqual(tree.opening_id, id(1));
		assert.deepEqual(replies_of(tree, 1), [2, 4]);
		assert.deepEqual(replies_of(tree, 2), [3, 5]);
		assert.strictEqual(tree.loaded_through_seq, 5);
	});

	test('a page holding posts already held keeps each once', () => {
		const page = [post(1, null, 0), post(2, 1, 1), post(3, 1, 1)];
		const tree = cord_forum_tree_add_page(
			cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, page),
			page
		);
		assert.strictEqual(tree.posts.size, 3);
		assert.deepEqual(replies_of(tree, 1), [2, 3]);
	});

	test('of two copies the higher revision wins, an equal one replacing', () => {
		let tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
			post(1, null, 0),
			post(2, 1, 1, { body: 'edited', revision: 1 })
		]);
		tree = cord_forum_tree_add_page(tree, [post(2, 1, 1, { body: 'old', revision: 0 })]);
		assert.strictEqual(tree.posts.get(id(2))!.body, 'edited');
		tree = cord_forum_tree_add_page(tree, [post(2, 1, 1, { body: 'again', revision: 1 })]);
		assert.strictEqual(tree.posts.get(id(2))!.body, 'again');
		assert.deepEqual(replies_of(tree, 1), [2]);
	});

	test('a reply whose parent arrives later shows once it does', () => {
		let tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [post(1, null, 0), post(3, 2, 2)]);
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 5)), []);
		tree = cord_forum_tree_add_page(tree, [post(2, 1, 1)]);
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 5)), [[2, false, [[3, false, []]]]]);
	});
});

describe('cord_forum_tree_add_post', () => {
	test('an own reply never moves where the next page reads from', () => {
		let tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [post(1, null, 0), post(2, 1, 1)]);
		tree = cord_forum_tree_add_post(tree, post(9, 1, 1));
		assert.strictEqual(tree.loaded_through_seq, 2);
		assert.deepEqual(replies_of(tree, 1), [2, 9]);
	});

	test('an own reply held before the page holding it, and earlier replies, sits after them once', () => {
		let tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [post(1, null, 0), post(2, 1, 1)]);
		tree = cord_forum_tree_add_post(tree, post(6, 1, 1));
		// written by others meanwhile, then the own reply again
		tree = cord_forum_tree_add_page(tree, [
			post(3, 1, 1),
			post(4, 2, 2),
			post(5, 1, 1),
			post(6, 1, 1)
		]);
		assert.deepEqual(replies_of(tree, 1), [2, 3, 5, 6]);
		assert.deepEqual(replies_of(tree, 2), [4]);
		assert.strictEqual(tree.posts.size, 6);
		assert.strictEqual(tree.loaded_through_seq, 6);
	});

	test('returns a new tree, leaving the one given as it was', () => {
		const before = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [post(1, null, 0)]);
		const after = cord_forum_tree_add_post(before, post(2, 1, 1));
		assert.strictEqual(before.posts.size, 1);
		assert.isFalse(before.replies.has(id(1)));
		assert.strictEqual(after.posts.size, 2);
	});
});

describe('cord_forum_tree_take', () => {
	const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
		post(1, null, 0),
		post(2, 1, 1),
		post(3, 1, 1)
	]);
	const insertable = (t: CordForumTree): Array<number> =>
		cord_forum_tree_insertable(t).map((p) => p.seq);

	test('a new post waits, moving the cursor only from a page', () => {
		const pushed = cord_forum_tree_take(tree, [post(9, 1, 1)]);
		assert.deepEqual(replies_of(pushed, 1), [2, 3]);
		assert.deepEqual(insertable(pushed), [9]);
		assert.strictEqual(pushed.loaded_through_seq, 3);
		const paged = cord_forum_tree_take(tree, [post(9, 1, 1)], { from_page: true });
		assert.deepEqual(insertable(paged), [9]);
		assert.strictEqual(paged.loaded_through_seq, 9);
	});

	test('a post said to show does, unless its place isn’t there', () => {
		const shows = () => true;
		const held = cord_forum_tree_take(tree, [post(5, 4, 2), post(6, 2, 2)], { shows });
		assert.deepEqual(replies_of(held, 2), [6]);
		assert.isTrue(held.waiting.has(id(5)));
		assert.deepEqual(insertable(held), []);
	});

	test('a null author wins whichever copy is newer, shown or waiting', () => {
		const null_author = { author_id: null };
		let t = cord_forum_tree_take(tree, [post(2, 1, 1, null_author), post(4, 1, 1, null_author)]);
		t = cord_forum_tree_take(t, [
			post(2, 1, 1, { revision: 2, body: 'newer' }),
			post(4, 1, 1, { revision: 2, body: 'newer' })
		]);
		for (const p of [t.posts.get(id(2))!, t.waiting.get(id(4))!]) {
			assert.strictEqual(p.body, 'newer');
			assert.isNull(p.author_id);
		}
		// and an older copy without one takes the author from the newer held
		t = cord_forum_tree_take(tree, [post(3, 1, 1, { revision: 2, body: 'newer' })]);
		t = cord_forum_tree_take(t, [post(3, 1, 1, null_author)]);
		assert.strictEqual(t.posts.get(id(3))!.body, 'newer');
		assert.isNull(t.posts.get(id(3))!.author_id);
	});

	test('a chain waiting out of order goes in together, in reading order', () => {
		const held = cord_forum_tree_take(tree, [post(8, 7, 3), post(7, 3, 2), post(6, 2, 2)]);
		assert.deepEqual(insertable(held), [6, 7, 8]);
		const { tree: placed, ids } = cord_forum_tree_release(held);
		assert.deepEqual(ids, [id(6), id(7), id(8)]);
		assert.strictEqual(placed.waiting.size, 0);
		assert.deepEqual(replies_of(placed, 7), [8]);
	});

	test('the reading order is the same at any indent cap', () => {
		const posts = [post(4, 2, 2), post(5, 3, 2), post(6, 4, 3), post(7, 2, 2), post(8, 6, 4)];
		const { tree: placed, ids } = cord_forum_tree_release(cord_forum_tree_take(tree, posts));
		const added = new Set(ids);
		for (const cap of [1, 2, 3, 5]) {
			assert.deepEqual(
				named(to_cord_forum_nodes(placed, cap))
					.map(([seq]) => id(seq))
					.filter((post_id) => added.has(post_id)),
				ids,
				`cap ${cap}`
			);
		}
	});

	test('releasing with a parent missing leaves its replies waiting', () => {
		const held = cord_forum_tree_take(tree, [post(6, 5, 2), post(7, 6, 3), post(8, 1, 1)]);
		const { tree: placed, ids } = cord_forum_tree_release(held);
		assert.deepEqual(ids, [id(8)]);
		assert.deepEqual([...placed.waiting.keys()], [id(6), id(7)]);
	});
});

describe('to_cord_forum_nodes', () => {
	test('nothing before the opening post is held', () => {
		assert.deepEqual(to_cord_forum_nodes(CORD_FORUM_TREE_EMPTY, 5), []);
	});

	test('nests replies down to the cap, then sits the rest flat after the post at the cap', () => {
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, chain(8));
		// replies at depth 1..8, seqs 2..9; levels 1 to 5 nest, 6 to 8 sit flat
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 5)), [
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
										5,
										false,
										[
											[6, false, []],
											[7, true, []],
											[8, true, []],
											[9, true, []]
										]
									]
								]
							]
						]
					]
				]
			]
		]);
	});

	test('the phone column’s cap of 2 flattens from the third level', () => {
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, chain(4));
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 2)), [
			[
				2,
				false,
				[
					[3, false, []],
					[4, true, []],
					[5, true, []]
				]
			]
		]);
	});

	test('flat replies follow what they answer, in reading order', () => {
		// 2, then 3 at the cap, whose replies 4 and 5 have one each (6 and 7)
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
			post(1, null, 0),
			post(2, 1, 1),
			post(3, 2, 2),
			post(4, 3, 3),
			post(5, 3, 3),
			post(6, 4, 4),
			post(7, 5, 4),
			post(8, 2, 2)
		]);
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 2)), [
			[
				2,
				false,
				[
					[3, false, []],
					[4, true, []],
					[6, true, []],
					[5, true, []],
					[7, true, []],
					// at the cap after a flat run, it names what it answers
					[8, true, []]
				]
			]
		]);
	});

	test('past the cap, every post after a flat run in its list names what it answers', () => {
		// at cap 2: 3 and 5 answer 2 directly; 4 answers 3, flat; 6 answers 2 after them
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
			post(1, null, 0),
			post(2, 1, 1),
			post(3, 2, 2),
			post(4, 3, 3),
			post(5, 2, 2),
			post(6, 2, 2)
		]);
		assert.deepEqual(named(to_cord_forum_nodes(tree, 2)), [
			[2, false],
			[3, false],
			[4, true],
			[5, true],
			[6, true]
		]);
	});

	test('a list at the cap with no flat run names nothing', () => {
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, [
			post(1, null, 0),
			post(2, 1, 1),
			post(3, 2, 2),
			post(4, 2, 2)
		]);
		assert.deepEqual(named(to_cord_forum_nodes(tree, 2)), [
			[2, false],
			[3, false],
			[4, false]
		]);
	});

	test('a cap below 1 indents one level', () => {
		const tree = cord_forum_tree_add_page(CORD_FORUM_TREE_EMPTY, chain(2));
		assert.deepEqual(shape(to_cord_forum_nodes(tree, 0)), [
			[2, false, []],
			[3, true, []]
		]);
	});
});
