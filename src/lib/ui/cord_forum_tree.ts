/**
 * A forum thread's posts as a tree, pure, so the thread state
 * (`cord_forum_thread_state.svelte.ts`) and its tests share one set of rules.
 *
 * Posts come in two ways: a page of `cord_forum_post_list`, oldest first by
 * `seq`, and the signed-in actor's own reply as the server answers it. Both
 * merge by id, so a post held twice (an own reply that a later page also
 * holds) is one, and of two copies the one with the higher `revision` wins,
 * an equal one replacing what's held. A post's replies are kept in `seq`
 * order whatever order they arrived in, so an own reply merged ahead of a
 * page holding earlier replies still sits after them.
 *
 * `loaded_through_seq` is where the next page reads from (`after_seq`): it
 * advances only from a page, to the newest `seq` the page held, never from
 * an own reply. An own reply can carry a `seq` past posts not yet read
 * (written meanwhile by others), and reading after it would skip them.
 *
 * `to_cord_forum_nodes` lays the replies out for a page: nested by
 * `parent_id` down to an indent cap, past which a post's replies, and theirs,
 * sit flat beside it in reading order (each after what it answers), marked
 * `flat`. Those, and any post at the cap that follows them in its list
 * (which would otherwise read as answering the post above it), are marked
 * `names_parent`, so the page names what each answers.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumPostJson } from '../cord_action_specs.ts';

/** A thread's posts as held: by id, each post's replies by `seq`, and the page cursor. */
export interface CordForumTree {
	/** Every post held, by id. */
	readonly posts: ReadonlyMap<Uuid, CordForumPostJson>;
	/** The ids of each post's replies held, in `seq` order, by the post's id. */
	readonly replies: ReadonlyMap<Uuid, ReadonlyArray<Uuid>>;
	/** The opening post's id, once held. */
	readonly opening_id: Uuid | null;
	/** The newest `seq` a page has held, `0` before any; the next page reads after it. */
	readonly loaded_through_seq: number;
}

/** A tree holding nothing. */
export const CORD_FORUM_TREE_EMPTY: CordForumTree = {
	posts: new Map(),
	replies: new Map(),
	opening_id: null,
	loaded_through_seq: 0
};

/**
 * Merge `incoming` into `tree`, by id, the higher `revision` winning.
 *
 * @param from_page - whether `incoming` is a list page, which alone moves
 * `loaded_through_seq`
 * @returns a new tree; `tree` is never changed
 */
const merge = (
	tree: CordForumTree,
	incoming: ReadonlyArray<CordForumPostJson>,
	from_page: boolean
): CordForumTree => {
	const posts = new Map(tree.posts);
	const replies = new Map(tree.replies);
	let { opening_id, loaded_through_seq } = tree;
	for (const post of incoming) {
		if (from_page && post.seq > loaded_through_seq) loaded_through_seq = post.seq;
		const held = posts.get(post.id);
		if (held) {
			if (post.revision >= held.revision) posts.set(post.id, post);
			continue;
		}
		posts.set(post.id, post);
		if (post.parent_id === null) {
			opening_id = post.id;
			continue;
		}
		const siblings = replies.get(post.parent_id) ?? [];
		// by `seq`, so a reply merged early still sits after the ones before it
		let at = siblings.length;
		while (at > 0) {
			const before = siblings[at - 1];
			if (before === undefined || (posts.get(before)?.seq ?? 0) < post.seq) break;
			at--;
		}
		replies.set(post.parent_id, [...siblings.slice(0, at), post.id, ...siblings.slice(at)]);
	}
	return { posts, replies, opening_id, loaded_through_seq };
};

/**
 * Merge a page of `cord_forum_post_list` into `tree`, moving
 * `loaded_through_seq` to the newest `seq` it held.
 *
 * @returns a new tree
 */
export const cord_forum_tree_add_page = (
	tree: CordForumTree,
	page: ReadonlyArray<CordForumPostJson>
): CordForumTree => merge(tree, page, true);

/**
 * Merge a post the server answered a write with (the opening post a thread
 * create answers, an own reply), leaving `loaded_through_seq` where it is,
 * so the next page still reads every post written before it.
 *
 * @returns a new tree
 */
export const cord_forum_tree_add_post = (
	tree: CordForumTree,
	post: CordForumPostJson
): CordForumTree => merge(tree, [post], false);

/** How many levels a thread's replies indent on a wide page; deeper ones sit flat. */
export const CORD_FORUM_INDENT_MAX = 5;

/** How many levels a thread's replies indent in the phone column; deeper ones sit flat. */
export const CORD_FORUM_INDENT_MAX_NARROW = 2;

/** A post as a thread page lays it out. */
export interface CordForumNode {
	post: CordForumPostJson;
	/** Its replies nested under it; empty for a post at the indent cap, whose replies sit flat after it. */
	replies: Array<CordForumNode>;
	/** Whether it sits flat past the cap, away from what it answers. */
	flat: boolean;
	/**
	 * Whether the page names what it answers: a flat post, and any post at the
	 * cap after a flat one in its list, which would otherwise read as
	 * answering the post above it.
	 */
	names_parent: boolean;
}

/**
 * The opening post's replies laid out for a page: nested by `parent_id`, in
 * `seq` order among siblings, down to `cap` levels (a reply to the opening
 * post is level 1). A post at level `cap` has no nested replies: every post
 * below it follows it in the same list, flat, in reading order (each right
 * after the post it answers and that post's earlier replies), so the indent
 * never passes `cap`. A post whose parent isn't held shows nowhere.
 *
 * @param cap - the deepest level that indents, at least 1
 */
export const to_cord_forum_nodes = (tree: CordForumTree, cap: number): Array<CordForumNode> => {
	const { opening_id } = tree;
	if (opening_id === null) return [];
	const levels = Math.max(1, cap);

	const flatten = (id: Uuid, out: Array<CordForumNode>): void => {
		for (const reply_id of tree.replies.get(id) ?? []) {
			const post = tree.posts.get(reply_id);
			if (!post) continue;
			out.push({ post, replies: [], flat: true, names_parent: true });
			flatten(reply_id, out);
		}
	};

	const build = (id: Uuid, level: number): Array<CordForumNode> => {
		const out: Array<CordForumNode> = [];
		// past the first flat run in a list at the cap, every post names what it answers
		let after_flat = false;
		for (const reply_id of tree.replies.get(id) ?? []) {
			const post = tree.posts.get(reply_id);
			if (!post) continue;
			if (level < levels) {
				out.push({ post, replies: build(reply_id, level + 1), flat: false, names_parent: false });
			} else {
				out.push({ post, replies: [], flat: false, names_parent: after_flat });
				const before = out.length;
				flatten(reply_id, out);
				if (out.length > before) after_flat = true;
			}
		}
		return out;
	};

	return build(opening_id, 1);
};
