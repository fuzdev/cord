/**
 * Reactive state for one open forum space's thread list, and starting a
 * thread.
 *
 * A forum space's page (`CordForumSpace.svelte`) builds one. `fetch` loads
 * the first page in an order, `activity` (pinned threads first, then the
 * most recently active) or `new` (the newest first), and `load_more` the
 * page after the last one, by the order's keyset cursor: the place of the
 * last thread a page answered, as it answered it, whatever has been pushed
 * about that thread since. So a thread bumped between two pages isn't
 * listed twice, and the one a later page then lacks, having moved above the
 * cursor, is known by its push or a catch-up and waits (below).
 *
 * **Rows change in place and never move.** The state keeps the newest copy
 * of every thread it hears of (`cord_forum_thread_list.ts`'s rule), from a
 * page, a push (`receive`, a `cord_forum_event`), or a catch-up, so a row
 * shown (`threads`) has the latest reply count and time as they come. A
 * thread new to the list, and the order new activity gives, wait:
 * `changed` names the threads `apply_order` would add or move, none when
 * it would change nothing, and `apply_order` puts the list in order. Of
 * those, `changed_new` names the brand new ones: not shown yet, and started
 * since the list's first page was read, by the space's `seq`, which numbers
 * threads and replies alike. Whatever the page answered last is at or past
 * every thread there was, so an old one bumped up from below the pages
 * loaded isn't new, and a new one is however many replies it has. A
 * thread further down than the list has loaded isn't among them; a later
 * page brings it. Until the first page has loaded nothing is shown, so what
 * was pushed meanwhile takes its place with it.
 *
 * **Catching up** (`CordCatchUp`): on a new subscription to the cord
 * (`set_subscribed`) and as the page comes back into view (`set_visible`),
 * the state reads the activity order from the top, whichever order is
 * shown, since a reply changes a row of either. The pinned threads come
 * first there, so it stops at the first page holding an unpinned thread no
 * more active than everything it had read through before: every thread past
 * that one has had nothing new.
 *
 * Changing the space or the order forgets the threads loaded, and an answer
 * for a space or order the state has moved off is dropped. A read refused
 * because the space isn't there for the reader (`is_cord_space_gone`) ends
 * the catching up and is told once (`on_space_gone`), so the page can load
 * the cord's spaces again and show the space as gone, or, when it's still
 * shown, `resume`.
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
 * The thread started lists at once, by its answer or its push, whichever
 * comes first, ahead of the first row it sorts before: the head, below the
 * pinned ones and any row with newer activity. A push is this tab's own when
 * the signed-in actor wrote it under a nonce this state sent. Every reader
 * sees the nonces, so no one else's counts.
 * A thread list carries no nonces, so a thread whose outcome was unknown and
 * that only a catch-up finds waits as anyone's does; sent again, it lists.
 *
 * `fetch`, `reset`, `receive`, and the `set_*` methods read nothing
 * trackably, so a component may call them from an `$effect`.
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
	CORD_FORUM_THREAD_LIST_LIMIT_MAX,
	type CordForumEventParams,
	type CordForumThreadJson,
	type CordForumThreadListInput,
	type CordForumThreadListOutput,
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
import { CordCatchUp, type CordCatchUpTimers } from './cord_catch_up.svelte.ts';
import {
	compare_cord_forum_threads,
	to_cord_forum_threads_changed,
	to_cord_forum_threads_in_order,
	to_newer_cord_forum_thread,
	type CordForumThreadPlace
} from './cord_forum_thread_list.ts';
import type { CordTextFailure, CordTextRefusal } from './cord_text_draft.svelte.ts';

/**
 * The nonces a forum's forms send under, each kept with the text it was
 * first sent with: asked again for the same key and text (a retry), the
 * same nonce; for other text, or after `landed` (a send that landed), a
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

	/**
	 * Let `nonce` go, once what it was sent for has landed.
	 *
	 * @returns the text it was held with, or `null` when no key holds it
	 * anymore (its form has since sent something else)
	 */
	landed(nonce: string): string | null {
		for (const [key, held] of this.#held) {
			if (held.nonce !== nonce) continue;
			this.#held.delete(key);
			return held.text;
		}
		return null;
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
	 * The signed-in actor, whose threads alone are this tab's by their nonce.
	 * `null` while unknown; then no push is.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore, so the page can load the cord's spaces again; omitted, nothing
	 * is told.
	 */
	on_space_gone?: (cord_id: Uuid, space_id: Uuid) => void;
	/** What a failed catch-up's retry waits on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** The key `start_thread` holds its nonce under. */
const THREAD_NONCE_KEY = 'thread';

/** An open forum space's threads, and starting one. See the module doc. */
export class CordForumThreadsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #on_space_gone: ((cord_id: Uuid, space_id: Uuid) => void) | null;
	readonly #nonces: CordForumNonces;
	readonly #catch_up: CordCatchUp;

	/** The first page's load. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** A later page's load. */
	readonly more: AsyncSlot = new AsyncSlot();
	/** A read of the activity since the list loaded; a failure stays until one succeeds. */
	readonly catching_up: AsyncSlot;

	/** The cord of the space, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The space, or `null` before the first fetch. */
	space_id: Uuid | null = $state.raw(null);
	/** The order the threads are listed in. */
	order: CordForumThreadOrder = $state.raw('activity');
	/** Whether the first page of the space, in the order, has loaded. */
	loaded = $state.raw(false);
	/** Whether more threads lie past the last page loaded. */
	has_more = $state.raw(false);

	/** The newest copy of every thread known, shown or not, by id. */
	#known: ReadonlyMap<Uuid, CordForumThreadJson> = $state.raw(new Map());
	/** The ids shown, in the order shown. */
	#shown: ReadonlyArray<Uuid> = $state.raw([]);
	/** The last thread's place as the last page answered it: where the next page reads from. */
	#cursor: CordForumThreadPlace | null = $state.raw(null);

	/** The threads shown, in the order shown, each in its newest copy. */
	readonly threads: ReadonlyArray<CordForumThreadJson> = $derived(
		this.#shown.flatMap((id) => this.#known.get(id) ?? [])
	);
	/** The ids the list would hold in order, what's waiting among them. */
	readonly #ordered: ReadonlyArray<Uuid> = $derived(
		to_cord_forum_threads_in_order(
			this.#known,
			this.#shown,
			this.has_more ? this.#cursor : null,
			this.order
		)
	);
	/** The threads `apply_order` would add or move, in the order it would give. */
	readonly changed: ReadonlyArray<Uuid> = $derived(
		this.loaded ? to_cord_forum_threads_changed(this.#shown, this.#ordered) : []
	);

	/** The newest `seq` the first page held: a thread past it was started since. */
	#first_page_seq = $state.raw(0);
	/** The ones of `changed` that are brand new to the reader; the rest have new replies (the module doc). */
	readonly changed_new: ReadonlySet<Uuid> = $derived(
		new Set(
			this.changed.filter(
				(id) => !this.#shown.includes(id) && (this.#known.get(id)?.seq ?? 0) > this.#first_page_seq
			)
		)
	);

	/** Who started the threads known, the waiting ones included, `null` for a purged account. */
	readonly author_ids: ReadonlySet<Uuid | null> = $derived(
		new Set([...this.#known.values()].map((t) => t.author_id))
	);

	/**
	 * The activity the state has read through: every thread last active at or
	 * before it has had nothing new since it was read. Only a read moves it,
	 * never a push, which can arrive with an earlier one missed.
	 */
	#read_through = 0;
	/** The copies pushed while the first page is on its way, which it may predate. */
	#pushed_since_fetch: Array<CordForumThreadJson> = [];
	/** This tab's starts, by nonce, each with what settles it. */
	readonly #starts: Map<string, (settled: CordForumStartSettled) => void> = new Map();
	/** A read found the space isn't there for the reader, and said so. */
	#space_gone = false;

	constructor(options: CordForumThreadsStateOptions) {
		this.#api = options.api;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#nonces = new CordForumNonces(options.create_nonce);
		this.#catch_up = new CordCatchUp({
			read: (signal) => this.#read_activity(signal),
			is_ready: () => this.loaded,
			stops: is_cord_space_gone,
			on_stopped: (error) => this.#check_gone(error),
			timers: options.timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	/**
	 * Load the first page of `space_id`'s threads in `order`, forgetting what
	 * another space or order loaded.
	 */
	async fetch(cord_id: Uuid, space_id: Uuid, order: CordForumThreadOrder): Promise<void> {
		// the subscription this page is read under: one read after it covers it
		const since = untrack(() => {
			if (this.cord_id !== cord_id || this.space_id !== space_id) {
				this.#forget();
				this.#forget_space();
			} else if (this.order !== order) {
				this.#forget();
			}
			this.cord_id = cord_id;
			this.space_id = space_id;
			this.order = order;
			// a later page read against the page this replaces would follow the wrong cursor
			this.more.reset();
			this.#pushed_since_fetch = [];
			return this.#catch_up.since;
		});
		await this.list.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list({ cord_id, space_id, order }, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id, order)) return;
			const before = this.#known;
			// what it holds, less anything it has dropped since it was last read
			this.#known = new Map();
			this.#learn(page.threads);
			this.#learn(this.#pushed_since_fetch);
			this.#learn(page.threads.flatMap((t) => before.get(t.id) ?? []));
			this.#pushed_since_fetch = [];
			this.#end_at(page.threads, page.has_more);
			this.#shown = to_cord_forum_threads_in_order(
				this.#known,
				page.threads.map((t) => t.id),
				page.has_more ? this.#cursor : null,
				order
			);
			this.#first_page_seq = Math.max(0, ...page.threads.map((t) => t.activity_seq));
			this.#read_to(page.threads);
			this.#space_gone = false;
			this.loaded = true;
			this.#catch_up.covered(since);
		});
		if (this.#is_on(cord_id, space_id, order)) this.#check_gone(this.list.error_data);
	}

	/** Load the page after the last one, unless one is loading or there's none. */
	async load_more(): Promise<void> {
		const { cord_id, space_id, order } = this;
		if (!cord_id || !space_id || !this.loaded || !this.has_more || this.more.loading) return;
		const cursor = this.#cursor;
		if (!cursor) return;
		const input: CordForumThreadListInput =
			order === 'activity'
				? { cord_id, space_id, order, ...to_activity_cursor(cursor) }
				: { cord_id, space_id, order, before_seq: cursor.seq };
		await this.more.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list(input, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id, order)) return;
			this.#learn(page.threads);
			this.#end_at(page.threads, page.has_more);
			this.#shown = [...new Set([...this.#shown, ...page.threads.map((t) => t.id)])];
		});
		if (this.#is_on(cord_id, space_id, order)) this.#check_gone(this.more.error_data);
	}

	/**
	 * Take a thread or reply pushed as it was written (`cord_forum_event`),
	 * for its thread as it then stood. One for another space is dropped.
	 * Untracked.
	 */
	receive(params: CordForumEventParams): void {
		untrack(() => {
			const { thread, post } = params;
			if (this.cord_id !== params.cord_id || this.space_id !== params.space_id) return;
			if (thread.space_id !== params.space_id) return;
			this.#learn([thread]);
			if (this.list.loading) this.#pushed_since_fetch.push(thread);
			const self = this.#get_self_actor_id();
			if (post.parent_id !== null || self === null || post.author_id !== self) return;
			const settle = this.#starts.get(post.nonce);
			if (!settle) return;
			this.#list_started(thread);
			settle({ ok: true, thread });
		});
	}

	/**
	 * Put the list in order, what's waiting taking its place.
	 *
	 * @returns the threads it added or moved, in the list's order
	 */
	apply_order(): ReadonlyArray<Uuid> {
		return untrack(() => {
			const { changed } = this;
			if (changed.length) this.#shown = this.#ordered;
			return changed;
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
	 * Read the activity since the list was last read, taking it as `receive`
	 * takes a push. Does nothing before the list has loaded.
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
		const is_here = (): boolean => this.cord_id === cord_id && this.space_id === space_id;
		const settled = new Promise<CordForumStartSettled>((resolve) => {
			// its push settles it too, when that comes first
			this.#starts.set(nonce, (outcome) => {
				this.#starts.delete(nonce);
				this.#nonces.landed(nonce);
				resolve(outcome);
			});
			this.#api
				.cord_forum_thread_create({
					cord_id,
					space_id,
					title: checked_title.title,
					body: checked_body.body,
					nonce
				})
				.then(
					({ thread }) => {
						if (is_here()) {
							this.#learn([thread]);
							if (this.list.loading) this.#pushed_since_fetch.push(thread);
							this.#list_started(thread);
							this.#starts.delete(nonce);
							this.#nonces.landed(nonce);
						}
						resolve({ ok: true, thread });
					},
					(error: unknown) => {
						if (is_here()) this.#check_gone(error);
						// sent again unchanged, it finds the thread if it was written, so
						// a push that comes later only lists it
						if (this.#starts.has(nonce)) this.#starts.set(nonce, () => this.#starts.delete(nonce));
						resolve({ ok: false, ...to_cord_forum_send_failure(error) });
					}
				);
		});
		return { ok: true, settled, keep: true };
	}

	/** Forget the space, abort what's loading, and let every nonce go. Untracked. */
	reset(): void {
		untrack(() => {
			this.#forget();
			this.#forget_space();
			this.cord_id = null;
			this.space_id = null;
			this.order = 'activity';
		});
	}

	#forget(): void {
		this.list.reset();
		this.more.reset();
		this.#catch_up.reset();
		this.#known = new Map();
		this.#shown = [];
		this.#cursor = null;
		this.#first_page_seq = 0;
		this.#pushed_since_fetch = [];
		this.has_more = false;
		this.loaded = false;
	}

	#forget_space(): void {
		this.#nonces.clear_all();
		this.#starts.clear();
		this.#read_through = 0;
		this.#space_gone = false;
	}

	#is_on(cord_id: Uuid, space_id: Uuid, order: CordForumThreadOrder): boolean {
		return this.cord_id === cord_id && this.space_id === space_id && this.order === order;
	}

	/** Keep the newer copy of each thread, moving nothing. */
	#learn(threads: ReadonlyArray<CordForumThreadJson>): void {
		if (!threads.length) return;
		const known = new Map(this.#known);
		for (const thread of threads) {
			known.set(thread.id, to_newer_cord_forum_thread(known.get(thread.id), thread));
		}
		this.#known = known;
	}

	/** The list now ends where `page` does. */
	#end_at(page: ReadonlyArray<CordForumThreadJson>, has_more: boolean): void {
		const last = page.at(-1);
		if (last) this.#cursor = last;
		this.has_more = has_more;
	}

	/**
	 * A read from the top answered `page` first: nothing it left out has more
	 * activity than the most it holds, but what a later page of it answers.
	 */
	#read_to(page: ReadonlyArray<CordForumThreadJson>): void {
		for (const thread of page) {
			if (thread.activity_seq > this.#read_through) this.#read_through = thread.activity_seq;
		}
	}

	/** Read the activity order from the top down to what was read through before (the module doc). */
	async #read_activity(signal: AbortSignal): Promise<void> {
		const { cord_id, space_id, order } = this;
		if (!cord_id || !space_id) return;
		const read_through = this.#read_through;
		let first: ReadonlyArray<CordForumThreadJson> | null = null;
		let cursor: CordForumThreadPlace | null = null;
		for (;;) {
			const page: CordForumThreadListOutput = await this.#api.cord_forum_thread_list(
				{
					cord_id,
					space_id,
					order: 'activity',
					...(cursor && to_activity_cursor(cursor)),
					limit: CORD_FORUM_THREAD_LIST_LIMIT_MAX
				},
				{ signal }
			);
			if (signal.aborted || !this.#is_on(cord_id, space_id, order)) return;
			first ??= page.threads;
			this.#learn(page.threads);
			const last = page.threads.at(-1);
			if (!page.has_more || !last) break;
			// the pinned ones come first whatever their activity, so only an
			// unpinned one says where the rest stand
			if (page.threads.some((t) => !t.pinned && t.activity_seq <= read_through)) break;
			// a page that went no further would be read for good
			if (cursor && compare_cord_forum_threads('activity', cursor, last) >= 0) break;
			cursor = last;
		}
		this.#read_to(first);
	}

	/** List a thread this tab started where it goes, when it isn't shown yet. */
	#list_started(thread: CordForumThreadJson): void {
		const shown = this.#shown;
		// before the first page, it takes its place with it
		if (!this.loaded || shown.includes(thread.id)) return;
		// ahead of the first row it sorts before: the head, after the pinned ones
		// and any row with newer activity still
		const before = shown.findIndex((id) => {
			const row = this.#known.get(id);
			return !!row && compare_cord_forum_threads(this.order, thread, row) < 0;
		});
		const index = before === -1 ? shown.length : before;
		this.#shown = [...shown.slice(0, index), thread.id, ...shown.slice(index)];
	}

	/** End the catching up and say once that the space isn't there for the reader, when `error` says so. */
	#check_gone(error: unknown): void {
		if (!is_cord_space_gone(error)) return;
		this.#catch_up.stop();
		if (this.#space_gone) return;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id) return;
		this.#space_gone = true;
		this.#on_space_gone?.(cord_id, space_id);
	}
}

/** The activity order's cursor past the thread at `place`. */
const to_activity_cursor = (
	place: CordForumThreadPlace
): { before_pinned: boolean; before_activity_seq: number } => ({
	before_pinned: place.pinned,
	before_activity_seq: place.activity_seq
});
