/**
 * Reactive state for one open forum space's thread list, and starting a
 * thread.
 *
 * A forum space's page (`CordForumSpace.svelte`) builds one. `fetch` loads
 * the first page in an order, `activity` (pinned threads first, then the
 * most recently active, as the server answers) or `new` (the newest first),
 * and `load_more` the page after the last thread loaded, by the order's
 * keyset cursor: the last thread's `pinned` and `activity_seq`, or its
 * `seq`. A thread seen twice (a page that overlaps one before it, a thread
 * started here that a page also holds) is one entry, keeping its place and
 * the copy with the higher `activity_seq`. In the activity order a thread
 * bumped between two pages can be missed by the second (it moved above the
 * cursor); a later `fetch` finds it.
 *
 * Changing the space or the order forgets the threads loaded, and an answer
 * for a space or order the state has moved off is dropped. A read refused
 * because the space isn't there for the reader (`is_cord_space_gone`) is
 * told once (`on_space_gone`), so the page can load the cord's spaces again
 * and show the space as gone.
 *
 * `start_thread` answers at once whether it took a title and an opening
 * post (`CordTextSent`), refusing with words what the server would refuse
 * (`CordForumThreadTitle`, `CordForumPostBody`): a blank title or post, a
 * post over `CORD_FORUM_POST_MAX`, and anything else either rule refuses.
 * A taken one waits for the server, answering `keep`, so the form keeps
 * what was written until it lands (`CordTextSent`'s `keep`). Each is sent
 * under a nonce kept while the form holds the same title and post
 * (`CordForumNonces`): a send that failed or whose outcome is unknown,
 * sent again unchanged, repeats its nonce, so the server answers the
 * thread it first started rather than starting a second; once one lands,
 * the next starts fresh.
 * The thread started joins the list at its head (after the pinned ones, in
 * the activity order).
 *
 * `fetch` and `reset` read nothing trackably, so a component may call them
 * from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_FORUM_POST_MAX,
	CordForumPostBody,
	CordForumThreadTitle,
	type CordForumThreadJson,
	type CordForumThreadListInput,
	type CordForumThreadOrder
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CORD_FORUM_NOT_OPEN_MESSAGE,
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_RULE,
	CORD_FORUM_POST_TOO_LONG_MESSAGE,
	CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE,
	CORD_FORUM_THREAD_TITLE_RULE,
	is_cord_space_gone,
	to_cord_forum_send_failure
} from './cord_errors.ts';
import type { CordTextFailure, CordTextRefusal } from './cord_text_draft.svelte.ts';

/**
 * The nonces a forum's forms send under, each kept with the text it was
 * first sent with: asked again for the same key and text (a retry), the
 * same nonce; for other text, or after `clear` (a send that landed), a
 * fresh one. So a send that failed or whose outcome is unknown repeats its
 * key, and the server answers what it first wrote; a form changed since
 * sends as something new.
 */
export class CordForumNonces {
	readonly #create: () => string;
	readonly #held: Map<string, { nonce: string; text: string }> = new Map();

	/** @param create - mints a nonce; `crypto.randomUUID` by default */
	constructor(create: () => string = () => crypto.randomUUID()) {
		this.#create = create;
	}

	/**
	 * The nonce to send `text` under for `key` (a form: the thread form, or a
	 * reply's parent).
	 */
	take(key: string, text: string): string {
		const held = this.#held.get(key);
		if (held && held.text === text) return held.nonce;
		const nonce = this.#create();
		this.#held.set(key, { nonce, text });
		return nonce;
	}

	/** Let `key`'s nonce go, once what it was sent for has landed. */
	clear(key: string): void {
		this.#held.delete(key);
	}

	/** Let every nonce go. */
	clear_all(): void {
		this.#held.clear();
	}
}

/**
 * A post's body as the server would take it, or the words for why not:
 * blank, over `CORD_FORUM_POST_MAX`, or anything else `CordForumPostBody`
 * refuses.
 */
export const to_cord_forum_post_body = (
	text: string
): Result<{ body: string }, CordTextRefusal> => {
	const trimmed = cord_text_trim(text);
	if (cord_text_is_blank(trimmed)) return { ok: false, message: CORD_FORUM_POST_EMPTY_MESSAGE };
	if (cord_text_length(trimmed) > CORD_FORUM_POST_MAX) {
		return { ok: false, message: CORD_FORUM_POST_TOO_LONG_MESSAGE };
	}
	const parsed = parse(CordForumPostBody, text);
	return parsed.ok
		? { ok: true, body: parsed.value }
		: { ok: false, message: CORD_FORUM_POST_RULE };
};

/** A thread's title as the server would take it, or the words for why not. */
export const to_cord_forum_thread_title = (
	text: string
): Result<{ title: string }, CordTextRefusal> => {
	if (cord_text_trim(text) === '') {
		return { ok: false, message: CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE };
	}
	const parsed = parse(CordForumThreadTitle, text);
	return parsed.ok
		? { ok: true, title: parsed.value }
		: { ok: false, message: CORD_FORUM_THREAD_TITLE_RULE };
};

/** How a thread's start settled: the thread, or a failure with words. */
export type CordForumStartSettled = Result<{ thread: CordForumThreadJson }, CordTextFailure>;

/**
 * What `start_thread` answers at once: refused with words, or taken, with
 * how it will settle. Assignable to `CordTextSent`, for a `CordTextDraft`.
 */
export type CordForumStartSent = Result<
	{ settled: Promise<CordForumStartSettled>; keep: true },
	CordTextRefusal
>;

/** What `CordForumThreadsState` needs. */
export interface CordForumThreadsStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** Mints a nonce; `crypto.randomUUID` by default. */
	create_nonce?: () => string;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore, so the page can load the cord's spaces again; omitted, nothing
	 * is told.
	 */
	on_space_gone?: (cord_id: Uuid, space_id: Uuid) => void;
}

/** The key `start_thread` holds its nonce under. */
const THREAD_NONCE_KEY = 'thread';

/** An open forum space's threads, and starting one. See the module doc. */
export class CordForumThreadsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #on_space_gone: ((cord_id: Uuid, space_id: Uuid) => void) | null;
	readonly #nonces: CordForumNonces;

	/** The first page's load. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** A later page's load. */
	readonly more: AsyncSlot = new AsyncSlot();

	/** The cord of the space, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The space, or `null` before the first fetch. */
	space_id: Uuid | null = $state.raw(null);
	/** The order the threads are listed in. */
	order: CordForumThreadOrder = $state.raw('activity');
	/** Whether the first page of the space, in the order, has loaded. */
	loaded = $state.raw(false);
	/** The threads loaded, in the order's order. */
	threads: ReadonlyArray<CordForumThreadJson> = $state.raw([]);
	/** Whether more threads lie past the last one loaded. */
	has_more = $state.raw(false);

	/** A read found the space isn't there for the reader, and said so. */
	#space_gone = false;

	constructor(options: CordForumThreadsStateOptions) {
		this.#api = options.api;
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#nonces = new CordForumNonces(options.create_nonce);
	}

	/**
	 * Load the first page of `space_id`'s threads in `order`, forgetting what
	 * another space or order loaded.
	 */
	async fetch(cord_id: Uuid, space_id: Uuid, order: CordForumThreadOrder): Promise<void> {
		untrack(() => {
			if (this.cord_id !== cord_id || this.space_id !== space_id) {
				this.#forget();
				this.#nonces.clear_all();
				this.#space_gone = false;
			} else if (this.order !== order) {
				this.#forget();
			}
			this.cord_id = cord_id;
			this.space_id = space_id;
			this.order = order;
			// a later page read against the page this replaces would follow the wrong cursor
			this.more.reset();
		});
		await this.list.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list({ cord_id, space_id, order }, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id, order)) return;
			this.threads = to_unique_threads([], page.threads);
			this.has_more = page.has_more;
			this.loaded = true;
		});
		if (this.#is_on(cord_id, space_id, order)) this.#check_gone(this.list.error_data);
	}

	/** Load the page after the last thread loaded, unless one is loading or there's none. */
	async load_more(): Promise<void> {
		const { cord_id, space_id, order } = this;
		if (!cord_id || !space_id || !this.loaded || !this.has_more || this.more.loading) return;
		const last = this.threads.at(-1);
		if (!last) return;
		const input: CordForumThreadListInput =
			order === 'activity'
				? {
						cord_id,
						space_id,
						order,
						before_pinned: last.pinned,
						before_activity_seq: last.activity_seq
					}
				: { cord_id, space_id, order, before_seq: last.seq };
		await this.more.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list(input, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id, order)) return;
			this.threads = to_unique_threads(this.threads, page.threads);
			this.has_more = page.has_more;
		});
		if (this.#is_on(cord_id, space_id, order)) this.#check_gone(this.more.error_data);
	}

	/**
	 * Start a thread with `title` and its opening post `body`, as written in
	 * the form (the module doc).
	 */
	start_thread(title: string, body: string): CordForumStartSent {
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id) return { ok: false, message: CORD_FORUM_NOT_OPEN_MESSAGE };
		const checked_title = to_cord_forum_thread_title(title);
		if (!checked_title.ok) return checked_title;
		const checked_body = to_cord_forum_post_body(body);
		if (!checked_body.ok) return checked_body;
		// a title holds no line break, so this joins the two unambiguously
		const nonce = this.#nonces.take(THREAD_NONCE_KEY, `${title}\n${body}`);
		const settled = (async (): Promise<CordForumStartSettled> => {
			try {
				const { thread } = await this.#api.cord_forum_thread_create({
					cord_id,
					space_id,
					title: checked_title.title,
					body: checked_body.body,
					nonce
				});
				if (this.cord_id === cord_id && this.space_id === space_id) {
					this.#nonces.clear(THREAD_NONCE_KEY);
					if (this.loaded) this.threads = to_threads_with_started(this.threads, thread, this.order);
				}
				return { ok: true, thread };
			} catch (error) {
				if (this.cord_id === cord_id && this.space_id === space_id) this.#check_gone(error);
				return { ok: false, ...to_cord_forum_send_failure(error) };
			}
		})();
		return { ok: true, settled, keep: true };
	}

	/** Forget the space, abort what's loading, and let every nonce go. Untracked. */
	reset(): void {
		untrack(() => {
			this.#forget();
			this.#nonces.clear_all();
			this.#space_gone = false;
			this.cord_id = null;
			this.space_id = null;
			this.order = 'activity';
		});
	}

	#forget(): void {
		this.list.reset();
		this.more.reset();
		this.threads = [];
		this.has_more = false;
		this.loaded = false;
	}

	#is_on(cord_id: Uuid, space_id: Uuid, order: CordForumThreadOrder): boolean {
		return this.cord_id === cord_id && this.space_id === space_id && this.order === order;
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

/**
 * `held` with `incoming` after it, each thread once: a thread already held
 * keeps its place, taking the incoming copy when its `activity_seq` is
 * higher.
 */
const to_unique_threads = (
	held: ReadonlyArray<CordForumThreadJson>,
	incoming: ReadonlyArray<CordForumThreadJson>
): Array<CordForumThreadJson> => {
	const out = [...held];
	const index = new Map(out.map((t, i) => [t.id, i]));
	for (const thread of incoming) {
		const at = index.get(thread.id);
		if (at === undefined) {
			index.set(thread.id, out.length);
			out.push(thread);
			continue;
		}
		const kept = out[at];
		if (kept && thread.activity_seq > kept.activity_seq) out[at] = thread;
	}
	return out;
};

/**
 * `threads` with one just started where it lists: first in the new order,
 * and after the pinned threads in the activity order, a new thread never
 * being pinned.
 */
const to_threads_with_started = (
	threads: ReadonlyArray<CordForumThreadJson>,
	started: CordForumThreadJson,
	order: CordForumThreadOrder
): Array<CordForumThreadJson> => {
	if (threads.some((t) => t.id === started.id)) return [...threads];
	const unpinned = order === 'activity' ? threads.findIndex((t) => !t.pinned) : 0;
	const index = unpinned === -1 ? threads.length : unpinned;
	return [...threads.slice(0, index), started, ...threads.slice(index)];
};
