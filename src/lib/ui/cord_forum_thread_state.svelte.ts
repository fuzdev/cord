/**
 * Reactive state for one open forum thread: its posts as a tree, and
 * replying.
 *
 * A thread's page (`s/[space_id]/t/[thread_id]`) builds one. `fetch` reads
 * every page of the thread's posts before showing any (`loaded`), so the
 * tree is never shown partial: the pages come oldest first by `seq`, a
 * parent before its replies, each read after the last one's newest `seq`
 * (`cord_forum_tree.ts`'s `loaded_through_seq`) until the server says there
 * are no more. A thread the space doesn't hold (missing, or another
 * space's) is `not_found`; a space that isn't there for the reader
 * (`is_cord_space_gone`) is told once (`on_space_gone`), so the page can
 * load the cord's spaces again and show the space as gone.
 *
 * The state doesn't take the server's pushes (`cord_forum_event`) yet, so
 * the thread reads what was written since it loaded as the page comes back
 * into view (`set_visible`, a change from hidden to visible), and on
 * `catch_up`: every page after the newest `seq` a page held, merged as each
 * arrives, the posts already held kept once.
 *
 * `reply` answers at once whether it took a reply to a post
 * (`CordTextSent`), refusing with words what the server would refuse
 * (`CordForumPostBody`). A taken one waits for the server, answering
 * `keep`, so the form keeps it until it lands (`CordTextSent`'s `keep`);
 * the reply the server answers joins the tree then, without moving where
 * the next page reads from, so posts written before it by others still
 * load. Each reply is sent under a nonce kept per parent while the form
 * holds the same text (`CordForumNonces`): one that failed or whose
 * outcome is unknown, sent again unchanged, repeats it, and the server
 * answers the reply it first wrote; once one lands, the next starts fresh.
 *
 * Moving to another thread forgets this one, and an answer for a thread the
 * state has moved off is dropped. `fetch` and `reset` read nothing
 * trackably, so a component may call them from an `$effect`.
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
	CORD_FORUM_TREE_EMPTY,
	cord_forum_tree_add_page,
	cord_forum_tree_add_post,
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

/** What `CordForumThreadState` needs. */
export interface CordForumThreadStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** Mints a nonce; `crypto.randomUUID` by default. */
	create_nonce?: () => string;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore, so the page can load the cord's spaces again; omitted, nothing
	 * is told.
	 */
	on_space_gone?: (cord_id: Uuid, space_id: Uuid) => void;
	/** The most posts a page asks for; `CORD_FORUM_POST_LIST_LIMIT_MAX` by default. */
	page_size?: number;
}

/** An open forum thread's posts, and replying. See the module doc. */
export class CordForumThreadState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #on_space_gone: ((cord_id: Uuid, space_id: Uuid) => void) | null;
	readonly #nonces: CordForumNonces;
	readonly #page_size: number;

	/** The thread's load, every page of it. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** A read of what was written since the thread loaded. */
	readonly catching_up: AsyncSlot = new AsyncSlot();

	/** The cord of the thread, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The thread's space, or `null` before the first fetch. */
	space_id: Uuid | null = $state.raw(null);
	/** The thread, or `null` before the first fetch. */
	thread_id: Uuid | null = $state.raw(null);
	/** The thread as the newest page answered it, once loaded. */
	thread: CordForumThreadJson | null = $state.raw(null);
	/** The posts held. */
	tree: CordForumTree = $state.raw(CORD_FORUM_TREE_EMPTY);
	/** Whether every page of the thread has loaded. */
	loaded = $state.raw(false);
	/** Whether the space holds no thread with the id. */
	not_found = $state.raw(false);

	/** A read found the space isn't there for the reader, and said so. */
	#space_gone = false;
	#visible: boolean | null = null;

	constructor(options: CordForumThreadStateOptions) {
		this.#api = options.api;
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#nonces = new CordForumNonces(options.create_nonce);
		this.#page_size = options.page_size ?? CORD_FORUM_POST_LIST_LIMIT_MAX;
	}

	/** The opening post, once loaded. */
	get opening(): CordForumPostJson | null {
		const id = this.tree.opening_id;
		return id === null ? null : (this.tree.posts.get(id) ?? null);
	}

	/** Load every page of `thread_id`'s posts, forgetting another thread's. */
	async fetch(cord_id: Uuid, space_id: Uuid, thread_id: Uuid): Promise<void> {
		untrack(() => {
			if (!this.#is_on(cord_id, space_id, thread_id)) {
				this.#forget();
				this.#nonces.clear_all();
				this.#space_gone = false;
			}
			this.cord_id = cord_id;
			this.space_id = space_id;
			this.thread_id = thread_id;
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
			this.tree = tree;
			this.thread = thread;
			this.not_found = false;
			this.loaded = true;
		});
		if (!this.#is_on(cord_id, space_id, thread_id)) return;
		const error = this.list.error_data;
		if (rpc_error_reason(error) === ERROR_CORD_FORUM_THREAD_NOT_FOUND) this.not_found = true;
		this.#check_gone(error);
	}

	/**
	 * Read what was written since the thread loaded: every page after the
	 * newest `seq` a page held. Does nothing before the thread has loaded, or
	 * while a read is on its way.
	 */
	async catch_up(): Promise<void> {
		const { cord_id, space_id, thread_id } = this;
		if (!cord_id || !space_id || !thread_id || !this.loaded) return;
		if (this.list.loading || this.catching_up.loading) return;
		await this.catching_up.run(async (signal) => {
			let has_more: boolean;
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
				this.tree = cord_forum_tree_add_page(this.tree, page.posts);
				this.thread = page.thread;
				has_more = page.has_more && page.posts.length > 0;
			} while (has_more);
		});
		if (!this.#is_on(cord_id, space_id, thread_id)) return;
		const error = this.catching_up.error_data;
		if (rpc_error_reason(error) === ERROR_CORD_FORUM_THREAD_NOT_FOUND) this.not_found = true;
		this.#check_gone(error);
	}

	/**
	 * Say whether the page is visible: coming back into view reads what was
	 * written meanwhile. Untracked, so a component may call it from an
	 * `$effect`.
	 */
	set_visible(visible: boolean): void {
		untrack(() => {
			const was = this.#visible;
			this.#visible = visible;
			if (visible && was === false) void this.catch_up();
		});
	}

	/**
	 * Reply to the post `parent_id` with `text`, as written in the form (the
	 * module doc). Settled as sent, it carries the reply the server answered.
	 */
	reply(parent_id: Uuid, text: string): CordForumReplySent {
		const { cord_id, space_id, thread_id } = this;
		if (!cord_id || !space_id || !thread_id || !this.loaded) {
			return { ok: false, message: CORD_FORUM_NOT_OPEN_MESSAGE };
		}
		const checked = to_cord_forum_post_body(text);
		if (!checked.ok) return checked;
		const nonce = this.#nonces.take(parent_id, text);
		const settled = (async (): Promise<CordForumReplySettled> => {
			try {
				const { post } = await this.#api.cord_forum_post_create({
					cord_id,
					space_id,
					parent_id,
					body: checked.body,
					nonce
				});
				if (this.#is_on(cord_id, space_id, thread_id)) {
					this.#nonces.clear(parent_id);
					this.tree = cord_forum_tree_add_post(this.tree, post);
				}
				return { ok: true, post };
			} catch (error) {
				if (this.#is_on(cord_id, space_id, thread_id)) this.#check_gone(error);
				return { ok: false, ...to_cord_forum_send_failure(error) };
			}
		})();
		return { ok: true, settled, keep: true };
	}

	/** Forget the thread, abort what's loading, and let every nonce go. Untracked. */
	reset(): void {
		untrack(() => {
			this.#forget();
			this.#nonces.clear_all();
			this.#space_gone = false;
			this.cord_id = null;
			this.space_id = null;
			this.thread_id = null;
		});
	}

	#forget(): void {
		this.list.reset();
		this.catching_up.reset();
		this.thread = null;
		this.tree = CORD_FORUM_TREE_EMPTY;
		this.loaded = false;
		this.not_found = false;
	}

	#is_on(cord_id: Uuid, space_id: Uuid, thread_id: Uuid): boolean {
		return this.cord_id === cord_id && this.space_id === space_id && this.thread_id === thread_id;
	}

	/** Say once that the space isn't there for the reader, when `error` says so. */
	#check_gone(error: unknown): void {
		if (this.#space_gone || !is_cord_space_gone(error)) return;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id) return;
		this.#space_gone = true;
		this.#on_space_gone?.(cord_id, space_id);
	}
}
