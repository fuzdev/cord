/**
 * A forum thread's posts as a tree, pure, so the thread state
 * (`cord_forum_thread_state.svelte.ts`) and its tests share one set of rules.
 *
 * A post comes in by a page of `cord_forum_post_list` (oldest first by
 * `seq`), by a push, or as the answer to a reply. Every way merges by id, so
 * a post held twice is one, and of two copies the one with the higher
 * `changed_seq` wins, an equal one replacing what's held, except that a null
 * author wins whichever copy is newer: a purge nulls a post's author without
 * moving the number, so a copy made before it can arrive after. A post's
 * replies are kept in `seq` order whatever order they arrived in.
 *
 * **Shown and waiting.** `posts` and `replies` are the tree a page shows.
 * `cord_forum_tree_take` puts a post there only when its caller says it
 * shows at once; any other new post goes in `waiting`, held but out of the
 * tree, so nothing a reader is looking at moves. A post already shown takes
 * its newer copy in place. `cord_forum_tree_release` puts the waiting ones in
 * their places. Pushes can arrive out of order, so a waiting post's parent
 * can itself be waiting, or not be held yet: one whose parents, through the
 * waiting ones, reach a shown post can be put in place
 * (`cord_forum_tree_insertable`), and one whose can't stays waiting, counted
 * apart, until its parent comes.
 *
 * `loaded_through_seq` is where the next page reads from (`after_seq`): it
 * advances only from a page, to the newest `seq` the page held, never from
 * a push or an own reply. Either can carry a `seq` past posts not yet read,
 * and reading after it would skip them.
 *
 * `to_cord_forum_nodes` lays the replies out for a page: nested by
 * `parent_id` down to an indent cap, past which a post's replies, and theirs,
 * sit flat beside it in reading order (each after what it answers), marked
 * `flat`. Those, and any post at the cap that follows them in its list
 * (which would otherwise read as answering the post above it), are marked
 * `names_parent`, so the page names what each answers. The reading order,
 * each post followed by everything below it, is the same at any cap.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumPostJson } from '../cord_action_specs.ts';

/** A thread's posts as held: the tree shown, the posts waiting outside it, and the page cursor. */
export interface CordForumTree {
	/** Every post shown, by id. */
	readonly posts: ReadonlyMap<Uuid, CordForumPostJson>;
	/** The ids of each shown post's replies shown, in `seq` order, by the post's id. */
	readonly replies: ReadonlyMap<Uuid, ReadonlyArray<Uuid>>;
	/** The posts held but not shown, by id. */
	readonly waiting: ReadonlyMap<Uuid, CordForumPostJson>;
	/** The opening post's id, once shown. */
	readonly opening_id: Uuid | null;
	/** The newest `seq` a page has held, `0` before any; the next page reads after it. */
	readonly loaded_through_seq: number;
}

/** A tree holding nothing. */
export const CORD_FORUM_TREE_EMPTY: CordForumTree = {
	posts: new Map(),
	replies: new Map(),
	waiting: new Map(),
	opening_id: null,
	loaded_through_seq: 0
};

/**
 * The copy of a post to keep, of the one held and one that came in: the
 * higher `changed_seq`, the incoming at an equal one, with no author when either
 * has none.
 */
export const to_newer_cord_forum_post = (
	held: CordForumPostJson | undefined,
	incoming: CordForumPostJson
): CordForumPostJson => {
	if (!held) return incoming;
	const newer = incoming.changed_seq >= held.changed_seq ? incoming : held;
	const purged = held.author_id === null || incoming.author_id === null;
	return purged && newer.author_id !== null ? { ...newer, author_id: null } : newer;
};

/** How `cord_forum_tree_take` takes posts in. */
export interface CordForumTreeTakeOptions {
	/** Whether they're a list page, which alone moves `loaded_through_seq`. */
	from_page?: boolean;
	/** Whether a post not yet shown goes into the tree at once; by default none does. */
	shows?: (post: CordForumPostJson) => boolean;
}

/** Whether a post has its place in the tree shown: its parent is there, or it's the opening post. */
const has_place = (
	posts: ReadonlyMap<Uuid, CordForumPostJson>,
	opening_id: Uuid | null,
	post: CordForumPostJson
): boolean => (post.parent_id === null ? opening_id === null : posts.has(post.parent_id));

/** Put `id` among `siblings` by `seq`, so one that came early still sits after the ones before it. */
const insert_by_seq = (
	posts: ReadonlyMap<Uuid, CordForumPostJson>,
	siblings: ReadonlyArray<Uuid>,
	id: Uuid,
	seq: number
): Array<Uuid> => {
	let at = siblings.length;
	while (at > 0) {
		const before = siblings[at - 1];
		if (before === undefined || (posts.get(before)?.seq ?? 0) < seq) break;
		at--;
	}
	return [...siblings.slice(0, at), id, ...siblings.slice(at)];
};

/**
 * Take `incoming` into `tree`, by id (the module doc): a post shown takes its
 * newer copy in place, and any other goes into the tree when `shows` says so
 * and its place is there, else in `waiting`.
 *
 * @returns a new tree; `tree` is never changed
 */
export const cord_forum_tree_take = (
	tree: CordForumTree,
	incoming: ReadonlyArray<CordForumPostJson>,
	options: CordForumTreeTakeOptions = {}
): CordForumTree => {
	const { from_page = false, shows = () => false } = options;
	const posts = new Map(tree.posts);
	const replies = new Map(tree.replies);
	const waiting = new Map(tree.waiting);
	let { opening_id, loaded_through_seq } = tree;
	for (const copy of incoming) {
		if (from_page && copy.seq > loaded_through_seq) loaded_through_seq = copy.seq;
		const shown = posts.get(copy.id);
		if (shown) {
			posts.set(copy.id, to_newer_cord_forum_post(shown, copy));
			continue;
		}
		const post = to_newer_cord_forum_post(waiting.get(copy.id), copy);
		if (!shows(post) || !has_place(posts, opening_id, post)) {
			waiting.set(post.id, post);
			continue;
		}
		waiting.delete(post.id);
		posts.set(post.id, post);
		if (post.parent_id === null) opening_id = post.id;
		else {
			const siblings = replies.get(post.parent_id) ?? [];
			replies.set(post.parent_id, insert_by_seq(posts, siblings, post.id, post.seq));
		}
	}
	return { posts, replies, waiting, opening_id, loaded_through_seq };
};

/**
 * The waiting posts a release would put in place, in `seq` order: each whose
 * parent is shown, or is itself one of them.
 */
export const cord_forum_tree_insertable = (tree: CordForumTree): Array<CordForumPostJson> => {
	const insertable: Map<Uuid, CordForumPostJson> = new Map();
	// a parent's `seq` is always below its replies', so one pass finds every chain
	for (const post of [...tree.waiting.values()].sort((a, b) => a.seq - b.seq)) {
		if (
			has_place(tree.posts, tree.opening_id, post) ||
			(post.parent_id !== null && insertable.has(post.parent_id))
		) {
			insertable.set(post.id, post);
		}
	}
	return [...insertable.values()];
};

/** What `cord_forum_tree_release` answers. */
export interface CordForumTreeReleased {
	/** The tree with them in place. */
	tree: CordForumTree;
	/** The ids put in place, in the tree's reading order. */
	ids: Array<Uuid>;
}

/**
 * Put every waiting post whose place is there into the tree
 * (`cord_forum_tree_insertable`), leaving any other waiting.
 */
export const cord_forum_tree_release = (tree: CordForumTree): CordForumTreeReleased => {
	const insertable = cord_forum_tree_insertable(tree);
	if (!insertable.length) return { tree, ids: [] };
	const released = cord_forum_tree_take(tree, insertable, { shows: () => true });
	const placed = new Set(insertable.map((post) => post.id));
	return {
		tree: released,
		ids: cord_forum_tree_reading_order(released).filter((id) => placed.has(id))
	};
};

/** Every post shown, each followed by everything below it: the order a page reads in. */
export const cord_forum_tree_reading_order = (tree: CordForumTree): Array<Uuid> =>
	tree.opening_id === null ? [] : to_reading_order_from(tree, tree.opening_id);

/**
 * The post `from` and everything below it, in reading order. It walks with a
 * stack of its own, since a thread nests as deep as its replies go and a call
 * for each level would overflow.
 */
const to_reading_order_from = (tree: CordForumTree, from: Uuid): Array<Uuid> => {
	const out: Array<Uuid> = [];
	const stack: Array<Uuid> = [from];
	for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
		out.push(id);
		const replies = tree.replies.get(id) ?? [];
		for (let i = replies.length - 1; i >= 0; i--) stack.push(replies[i]!);
	}
	return out;
};

/**
 * Take a page of `cord_forum_post_list` read as the thread opens, showing
 * every post of it and any waiting one it gives a place, and moving
 * `loaded_through_seq` to the newest `seq` it held.
 *
 * @returns a new tree
 */
export const cord_forum_tree_add_page = (
	tree: CordForumTree,
	page: ReadonlyArray<CordForumPostJson>
): CordForumTree =>
	cord_forum_tree_release(cord_forum_tree_take(tree, page, { from_page: true, shows: () => true }))
		.tree;

/**
 * Show a post the server answered a write with, leaving `loaded_through_seq`
 * where it is, so the next page still reads every post written before it.
 *
 * @returns a new tree
 */
export const cord_forum_tree_add_post = (
	tree: CordForumTree,
	post: CordForumPostJson
): CordForumTree => cord_forum_tree_take(tree, [post], { shows: () => true });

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
 * never passes `cap`.
 *
 * @param cap - the deepest level that indents, at least 1
 */
export const to_cord_forum_nodes = (tree: CordForumTree, cap: number): Array<CordForumNode> => {
	const { opening_id } = tree;
	if (opening_id === null) return [];
	const levels = Math.max(1, cap);

	const flatten = (id: Uuid, out: Array<CordForumNode>): void => {
		for (const below_id of to_reading_order_from(tree, id).slice(1)) {
			const post = tree.posts.get(below_id);
			if (post) out.push({ post, replies: [], flat: true, names_parent: true });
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
