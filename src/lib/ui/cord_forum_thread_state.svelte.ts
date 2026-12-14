/**
 * Reactive state for one open forum thread: its posts as a tree, what's
 * waiting to join it, and replying.
 *
 * A thread's page (`s/[space_id]/t/[thread_id]`) builds one. `fetch` reads
 * every page of the thread's posts before showing any (`loaded`), so the
 * tree is never shown partial: the pages come oldest first by `seq`, a
 * parent before its replies, each read after the last one's newest `seq`
 * (`cord_forum_tree.ts`'s `loaded_through_seq`) until the server says there
 * are no more. A thread the space doesn't hold (missing, or another
 * space's) is `not_found`; a space that isn't there for the reader
 * (`is_cord_space_gone`) is told once (`on_space_gone`), so the page can
 * load the cord's spaces again and show the space as gone, or, when it's
 * still shown, `resume`.
 *
 * **What others write waits.** Once the thread is shown, a post it doesn't
 * show yet goes to the tree's `waiting`, however it came: a push (`receive`,
 * a `cord_forum_event`) or a catch-up. `waiting_count` says how many
 * `show_waiting` would put in place, and it puts them there, answering
 * which, in reading order. One whose parent isn't held yet isn't counted,
 * and makes the thread short (below), so it's read for. A post already
 * shown takes its newer copy where it is. A push that comes while the thread
 * loads joins it as it's first shown.
 *
 * **What this tab writes shows at once**, by its answer, its push, or a
 * catch-up, whichever comes first: a post is this tab's own when the
 * signed-in actor wrote it (`get_self_actor_id`) under a nonce this state
 * sent. Every reader sees the nonces, so no one else's counts, and the same
 * actor's posts from another tab wait like anyone's. Whichever comes first
 * settles the reply as sent; one that had already settled with its outcome
 * unknown is told (`on_own_landed`), so the form still holding it can let it
 * go.
 *
 * **Catching up** (`CordCatchUp`) reads every page after the newest `seq` a
 * page held, so it reads past whatever a push missed: on a new subscription
 * to the cord (`set_subscribed`), as the page comes back into view
 * (`set_visible`), and when the thread is short. A forum's `seq` counts the
 * whole space's posts, so a gap says nothing here; the thread is whole when
 * the posts held, waiting ones included, are as many as its newest copy
 * counts (`reply_count` and the opening one). Pushes can be late as well as
 * lost, so a short thread waits `CORD_FORUM_THREAD_SHORT_GRACE` for them,
 * and then reads to the end, once for each copy of the thread, so a count
 * that can't be met never reads in a loop. A read that failed waits out its
 * backoff, whatever is pushed meanwhile.
 *
 * `reply` answers at once whether it took a reply to a post
 * (`CordTextSent`), refusing with words what the server would refuse
 * (`CordForumPostBody`). A taken one waits for the server, answering
 * `keep`, so the form keeps it until it lands (`CordTextSent`'s `keep`).
 * Each reply is sent under a nonce kept per parent while the form
 * holds the same text (`CordForumNonces`): one that failed or whose
 * outcome is unknown, sent again unchanged, repeats it, and the server
 * answers the reply it first wrote; once one lands, the next starts fresh.
 *
 * Moving to another thread forgets this one, and an answer for a thread the
 * state has moved off is dropped. `fetch`, `reset`, `receive`, and the
 * `set_*` methods read nothing trackably, so a component may call them from
 * an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_FORUM_POST_LIST_LIMIT_MAX,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	type CordForumEventParams,
	type CordForumPostJson,
	type CordForumThreadJson
} from '../cord_action_specs.ts';
import {
	CORD_FORUM_NOT_OPEN_MESSAGE,
	is_cord_space_gone,
	rpc_error_reason,
	to_cord_forum_send_failure
} from './cord_errors.ts';
import {
	CordCatchUp,
	default_cord_catch_up_timers,
	type CordCatchUpTimers
} from './cord_catch_up.svelte.ts';
import { to_newer_cord_forum_thread } from './cord_forum_thread_list.ts';
import {
	CORD_FORUM_TREE_EMPTY,
	cord_forum_tree_add_page,
	cord_forum_tree_add_post,
	cord_forum_tree_insertable,
	cord_forum_tree_release,
	cord_forum_tree_take,
	type CordForumTree
} from './cord_forum_tree.ts';
import { CordForumNonces, to_cord_forum_post_body } from './cord_forum_threads_state.svelte.ts';
import type { CordTextFailure, CordTextRefusal } from './cord_text_draft.svelte.ts';

/** How a reply settled: the post, or a failure with words. */
export type CordForumReplySettled = Result<{ post: CordForumPostJson }, CordTextFailure>;

/**
 * What `reply` answers at once: refused with words, or taken, with how it
 * will settle. Assignable to `CordTextSent`, for a `CordTextDraft`.
 */
export type CordForumReplySent = Result<
	{ settled: Promise<CordForumReplySettled>; keep: true },
	CordTextRefusal
>;

/**
 * How long a thread holding fewer posts than it counts waits for the ones
 * missing to be pushed, before they're read instead, in milliseconds. Pushes
 * race only by a commit's few milliseconds, so this is short.
 */
export const CORD_FORUM_THREAD_SHORT_GRACE = 300;

/** What `CordForumThreadState` needs. */
export interface CordForumThreadStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** Mints a nonce; `crypto.randomUUID` by default. */
	create_nonce?: () => string;
	/**
	 * The signed-in actor, whose posts alone are this tab's by their nonce.
	 * `null` while unknown; then only an answer shows a reply at once.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore, so the page can load the cord's spaces again; omitted, nothing
	 * is told.
	 */
	on_space_gone?: (cord_id: Uuid, space_id: Uuid) => void;
	/**
	 * Called when a reply that had settled as failed or unknown turns out to
	 * have landed, with the text it carried, so a form still holding it lets it
	 * go; not once something else has been sent from that form.
	 */
	on_own_landed?: (post: CordForumPostJson, text: string) => void;
	/** The most posts a page asks for; `CORD_FORUM_POST_LIST_LIMIT_MAX` by default. */
	page_size?: number;
	/** What the grace and a failed catch-up's retry wait on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** An open forum thread's posts, and replying. See the module doc. */
export class CordForumThreadState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #on_space_gone: ((cord_id: Uuid, space_id: Uuid) => void) | null;
	readonly #on_own_landed: ((post: CordForumPostJson, text: string) => void) | null;
	readonly #nonces: CordForumNonces;
	readonly #page_size: number;
	readonly #timers: CordCatchUpTimers;
	readonly #catch_up: CordCatchUp;

	/** The thread's load, every page of it. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** A read of what was written since the thread loaded; a failure stays until one succeeds. */
	readonly catching_up: AsyncSlot;

	/** The cord of the thread, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The thread's space, or `null` before the first fetch. */
	space_id: Uuid | null = $state.raw(null);
	/** The thread, or `null` before the first fetch. */
	thread_id: Uuid | null = $state.raw(null);
	/** The thread in its newest copy, once loaded. */
	thread: CordForumThreadJson | null = $state.raw(null);
	/** The posts held: the tree shown, and the ones waiting. */
	tree: CordForumTree = $state.raw(CORD_FORUM_TREE_EMPTY);
	/** Whether every page of the thread has loaded. */
	loaded = $state.raw(false);
	/** Whether the space holds no thread with the id. */
	not_found = $state.raw(false);
	/** How many posts `show_waiting` would put in place. */
	readonly waiting_count: number = $derived(
		this.loaded ? cord_forum_tree_insertable(this.tree).length : 0
	);

	/** Who wrote the posts held, the waiting ones included, `null` for a purged account. */
	readonly author_ids: ReadonlySet<Uuid | null> = $derived(
		new Set([...this.tree.posts.values(), ...this.tree.waiting.values()].map((p) => p.author_id))
	);

	/** The newest copy pushed while the thread loads, which its pages may predate. */
	#early_thread: CordForumThreadJson | null = null;
	/** This tab's replies not yet landed, by nonce, each with what to do once found written. */
	readonly #sends: Map<string, (post: CordForumPostJson) => void> = new Map();
	/** The `activity_seq` of the thread as last read to its end: a count short at it stays short. */
	#read_at_activity = 0;
	#grace_timer: unknown = null;
	/** Whether a catch-up is reading, which checks the count itself as it ends. */
	#reading = false;
	/** A read found the space isn't there for the reader, and said so. */
	#space_gone = false;

	constructor(options: CordForumThreadStateOptions) {
		this.#api = options.api;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#on_own_landed = options.on_own_landed ?? null;
		this.#nonces = new CordForumNonces(options.create_nonce);
		this.#page_size = options.page_size ?? CORD_FORUM_POST_LIST_LIMIT_MAX;
		this.#timers = options.timers ?? default_cord_catch_up_timers;
		this.#catch_up = new CordCatchUp({
			read: (signal) => this.#read_new(signal),
			is_ready: () => this.loaded && !this.list.loading,
			stops: (error) => is_cord_space_gone(error) || is_thread_not_found(error),
			on_stopped: (error) => this.#check_refusal(error),
			timers: this.#timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	/** The opening post, once loaded. */
	get opening(): CordForumPostJson | null {
		const id = this.tree.opening_id;
		return id === null ? null : (this.tree.posts.get(id) ?? null);
	}

	/** Load every page of `thread_id`'s posts, forgetting another thread's. */
	async fetch(cord_id: Uuid, space_id: Uuid, thread_id: Uuid): Promise<void> {
		// the subscription its pages are read under: ones read after it cover it
		const since = untrack(() => {
			if (!this.#is_on(cord_id, space_id, thread_id)) {
				this.#forget();
				this.#forget_sends();
			}
			this.cord_id = cord_id;
			this.space_id = space_id;
			this.thread_id = thread_id;
			return this.#catch_up.since;
		});
		await this.list.run(async (signal) => {
			let tree = CORD_FORUM_TREE_EMPTY;
			let thread: CordForumThreadJson;
			let has_more: boolean;
			do {
				const page = await this.#api.cord_forum_post_list(
					{
						cord_id,
						space_id,
						thread_id,
						after_seq: tree.loaded_through_seq,
						limit: this.#page_size
					},
					{ signal }
				);
				if (signal.aborted || !this.#is_on(cord_id, space_id, thread_id)) return;
				tree = cord_forum_tree_add_page(tree, page.posts);
				thread = page.thread;
				// a page that held nothing can't move the cursor, so it ends the read
				has_more = page.has_more && page.posts.length > 0;
			} while (has_more);
			this.#read_at_activity = thread.activity_seq;
			// nothing moves by joining as the thread is first shown, so what was
			// pushed meanwhile does; what was already shown stays
			const held = this.tree;
			tree = cord_forum_tree_take(tree, [...held.posts.values()], { shows: () => true });
			tree = cord_forum_tree_take(tree, [...held.waiting.values()]);
			this.tree = this.loaded ? tree : cord_forum_tree_release(tree).tree;
			this.thread = to_newer_cord_forum_thread(this.thread ?? this.#early_thread, thread);
			this.#early_thread = null;
			this.#space_gone = false;
			this.not_found = false;
			this.loaded = true;
		});
		if (!this.#is_on(cord_id, space_id, thread_id)) return;
		if (this.list.succeeded) {
			this.#catch_up.covered(since);
			this.#check_short();
		} else {
			this.#check_refusal(this.list.error_data);
		}
	}

	/**
	 * Take a post pushed as it was written (`cord_forum_event`), with its
	 * thread as it then stood; one of another thread is dropped. Untracked.
	 */
	receive(params: CordForumEventParams): void {
		untrack(() => {
			const { thread, post } = params;
			if (!this.#is_on(params.cord_id, params.space_id, post.thread_id)) return;
			if (thread.id !== post.thread_id) return;
			if (this.loaded) this.thread = to_newer_cord_forum_thread(this.thread, thread);
			else this.#early_thread = to_newer_cord_forum_thread(this.#early_thread, thread);
			this.#take([post], false);
		});
	}

	/**
	 * Put every waiting post that has its place into the tree.
	 *
	 * @returns the ids put in place, in reading order: each post followed by
	 * everything below it
	 */
	show_waiting(): ReadonlyArray<Uuid> {
		return untrack(() => {
			if (!this.loaded) return [];
			const { tree, ids } = cord_forum_tree_release(this.tree);
			this.tree = tree;
			return ids;
		});
	}

	/**
	 * Say whether the space's cord is subscribed on the socket's current
	 * connection, by `CordSubscriptionsState.subscribed_since`'s token: a new
	 * one catches up. Untracked.
	 */
	set_subscribed(since: number | null): void {
		this.#catch_up.set_subscribed(since);
	}

	/** Say whether the page is visible: coming back into view catches up. Untracked. */
	set_visible(visible: boolean): void {
		this.#catch_up.set_visible(visible);
	}

	/**
	 * Read what was written since the thread loaded: every page after the
	 * newest `seq` a page held. Does nothing before the thread has loaded, and
	 * asked while a read is on its way, reads once more after it.
	 *
	 * @returns resolves once no read is running; never rejects
	 */
	catch_up(): Promise<void> {
		return this.#catch_up.run();
	}

	/** Catch up again, once the page has found a space said to be gone is still shown. Untracked. */
	resume(): void {
		untrack(() => {
			this.#space_gone = false;
			this.#catch_up.resume();
		});
	}

	/**
	 * Reply to the post `parent_id` with `text`, as written in the form (the
	 * module doc). Settled as sent, it carries the reply as written.
	 */
	reply(parent_id: Uuid, text: string): CordForumReplySent {
		const { cord_id, space_id, thread_id } = this;
		if (!cord_id || !space_id || !thread_id || !this.loaded) {
			return { ok: false, message: CORD_FORUM_NOT_OPEN_MESSAGE };
		}
		const checked = to_cord_forum_post_body(text);
		if (!checked.ok) return checked;
		const nonce = this.#nonces.take(parent_id, text);
		const settled = new Promise<CordForumReplySettled>((resolve) => {
			// found written before it's answered, that settles it
			this.#sends.set(nonce, (post) => {
				this.#nonces.landed(nonce);
				resolve({ ok: true, post });
			});
			this.#api
				.cord_forum_post_create({ cord_id, space_id, parent_id, body: checked.body, nonce })
				.then(
					({ post }) => {
						if (this.#is_on(cord_id, space_id, thread_id)) {
							this.tree = cord_forum_tree_add_post(this.tree, post);
							this.#sends.delete(nonce);
							this.#nonces.landed(nonce);
							this.#check_short();
						}
						resolve({ ok: true, post });
					},
					(error: unknown) => {
						if (this.#is_on(cord_id, space_id, thread_id)) this.#check_refusal(error, false);
						// found written after this, it's told rather than settled
						if (this.#sends.has(nonce)) {
							this.#sends.set(nonce, (post) => {
								const held = this.#nonces.landed(nonce);
								if (held !== null) this.#on_own_landed?.(post, held);
							});
						}
						resolve({ ok: false, ...to_cord_forum_send_failure(error) });
					}
				);
		});
		return { ok: true, settled, keep: true };
	}

	/** Forget the thread, abort what's loading, and let every nonce go. Untracked. */
	reset(): void {
		untrack(() => {
			this.#forget();
			this.#forget_sends();
			this.cord_id = null;
			this.space_id = null;
			this.thread_id = null;
		});
	}

	#forget(): void {
		this.list.reset();
		this.#catch_up.reset();
		this.#clear_grace();
		this.#reading = false;
		this.thread = null;
		this.tree = CORD_FORUM_TREE_EMPTY;
		this.loaded = false;
		this.not_found = false;
		this.#early_thread = null;
		this.#read_at_activity = 0;
		this.#space_gone = false;
	}

	#forget_sends(): void {
		this.#nonces.clear_all();
		this.#sends.clear();
	}

	#is_on(cord_id: Uuid, space_id: Uuid, thread_id: Uuid): boolean {
		return this.cord_id === cord_id && this.space_id === space_id && this.thread_id === thread_id;
	}

	/** Take posts in: this tab's own shown at once, any other new one waiting (the module doc). */
	#take(posts: ReadonlyArray<CordForumPostJson>, from_page: boolean): void {
		const self = this.#get_self_actor_id();
		const is_own = (post: CordForumPostJson): boolean =>
			self !== null && post.author_id === self && this.#sends.has(post.nonce);
		this.tree = cord_forum_tree_take(this.tree, posts, { from_page, shows: is_own });
		for (const post of posts) {
			if (!is_own(post)) continue;
			const land = this.#sends.get(post.nonce);
			this.#sends.delete(post.nonce);
			land?.(post);
		}
		this.#check_short();
	}

	/** Read every page after the newest `seq` a page held. */
	async #read_new(signal: AbortSignal): Promise<void> {
		const { cord_id, space_id, thread_id } = this;
		if (!cord_id || !space_id || !thread_id) return;
		let has_more: boolean;
		let activity_seq: number;
		// mid-read the thread counts posts its next pages hold
		this.#reading = true;
		try {
			do {
				const page = await this.#api.cord_forum_post_list(
					{
						cord_id,
						space_id,
						thread_id,
						after_seq: this.tree.loaded_through_seq,
						limit: this.#page_size
					},
					{ signal }
				);
				if (signal.aborted || !this.#is_on(cord_id, space_id, thread_id)) return;
				this.thread = to_newer_cord_forum_thread(this.thread, page.thread);
				this.#take(page.posts, true);
				activity_seq = page.thread.activity_seq;
				has_more = page.has_more && page.posts.length > 0;
			} while (has_more);
		} finally {
			this.#reading = false;
		}
		this.#read_at_activity = Math.max(this.#read_at_activity, activity_seq);
		this.#check_short();
	}

	/** Whether posts are missing: fewer held than the thread counts, or one held without its parent. */
	#is_short(): boolean {
		const { thread, tree } = this;
		if (!thread) return false;
		return (
			tree.posts.size + tree.waiting.size < thread.reply_count + 1 ||
			cord_forum_tree_insertable(tree).length < tree.waiting.size
		);
	}

	/** Give a short thread its grace, then read, unless it was as short when last read to its end. */
	#check_short(): void {
		if (!this.loaded || !this.thread || this.#reading) return;
		if (!this.#is_short()) {
			this.#clear_grace();
			return;
		}
		if (this.#grace_timer !== null || this.thread.activity_seq <= this.#read_at_activity) return;
		this.#grace_timer = this.#timers.set_timeout(() => {
			this.#grace_timer = null;
			// a read running checks again as it ends, and one that failed is tried
			// again on its own backoff, which a push must not cut short
			if (this.#reading || this.#catch_up.retrying || !this.#is_short()) return;
			void this.catch_up();
		}, CORD_FORUM_THREAD_SHORT_GRACE);
	}

	#clear_grace(): void {
		if (this.#grace_timer !== null) this.#timers.clear_timeout(this.#grace_timer);
		this.#grace_timer = null;
	}

	/**
	 * Take a refusal that says there's nothing to read: the thread is gone
	 * (`from_read`, since a reply's own refusal is its form's to word), or the
	 * space isn't there for the reader, told once.
	 */
	#check_refusal(error: unknown, from_read = true): void {
		if (from_read && is_thread_not_found(error)) this.not_found = true;
		if (!is_cord_space_gone(error)) return;
		this.#catch_up.stop();
		this.#clear_grace();
		if (this.#space_gone) return;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id) return;
		this.#space_gone = true;
		this.#on_space_gone?.(cord_id, space_id);
	}
}

const is_thread_not_found = (error: unknown): boolean =>
	rpc_error_reason(error) === ERROR_CORD_FORUM_THREAD_NOT_FOUND;
