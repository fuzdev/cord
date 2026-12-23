/**
 * What the holds the waiting page shows are about (`cord_hold_context_list`):
 * the words a held edit would replace, the post a held reply answers, and the
 * thread a forum hold is in. It's read apart from the holds, so the cord's
 * list and its pushes carry none of it.
 *
 * `ensure` takes the holds shown and reads, in one batch, those not yet read
 * (`CORD_HOLD_CONTEXT_IDS_MAX` to a batch, so more go in several), as the page
 * opens and as a hold is first heard of by push. `context` answers a hold's
 * once read: `null` for one about nothing written, which the server leaves
 * out, as it does one the reader may no longer read, and `undefined` until
 * then. A hold that names no post (a new chat message, a held thread, with
 * no `edits_id`, `parent_id`, or `thread_id`) can be about nothing, so it's
 * never read, and answers `null` as it's first shown.
 *
 * **Kept current.** The words a held edit replaces can't change while it
 * waits, but the post a reply answers can, and a thread's title. A kind's
 * push about that post, or one that changes that title, reads the context
 * again (`note_post`), if it has been read or is being read: one whose
 * first read failed isn't. A title pushed while the context is being read is
 * checked once that read settles, and one that differs from the title then
 * shown reads it again. Each new subscription after the first reads every
 * context again, the failed ones too (`set_subscribed`), since a push may
 * have been missed meanwhile. A read again keeps what was read until it
 * answers; an answer older than a read begun since for the same hold is
 * dropped.
 *
 * **Failure.** A read that fails marks its holds `failed`, leaving each
 * decidable without its context; `retry` reads every failed one again in one
 * batch. The page words the failure itself, the same for any cause, so the
 * state keeps no error.
 *
 * The waiting page builds one per cord and disposes of it as it goes; nothing
 * changes after `dispose`. `ensure`, `note_post`, `set_subscribed`, and
 * `retry` read nothing trackably, so an `$effect` may call them.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_HOLD_CONTEXT_IDS_MAX,
	type CordHoldContextJson,
	type CordHoldJson
} from '../cord_action_specs.ts';

/** What `CordHoldContexts` needs. */
export interface CordHoldContextsOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** The cord whose holds these are. */
	cord_id: Uuid;
}

/** What a hold's context is read for: where its post is. */
type CordHoldContextHold = Pick<CordHoldJson, 'id' | 'parent_id' | 'thread_id' | 'edits_id'>;

/** Whether a hold names a post, so it may be about something written. */
const names_a_post = (hold: CordHoldContextHold): boolean =>
	hold.edits_id !== null || hold.parent_id !== null || hold.thread_id !== null;

/** What the holds shown are about, read in batches. See the module doc. */
export class CordHoldContexts {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly cord_id: Uuid;

	readonly #contexts: SvelteMap<Uuid, CordHoldContextJson | null> = new SvelteMap();
	readonly #failed: SvelteSet<Uuid> = new SvelteSet();
	/** The holds last asked for, by id. */
	#wanted: Map<Uuid, CordHoldContextHold> = new Map();
	/** The number of the newest read begun for each hold. */
	readonly #read_by: Map<Uuid, number> = new Map();
	/** The holds whose newest read hasn't settled, each with its thread's titles pushed since it began. */
	readonly #reading: Map<Uuid, Set<string | null>> = new Map();
	#reads_begun = 0;
	#since: number | null = null;
	readonly #abort: AbortController = new AbortController();

	constructor(options: CordHoldContextsOptions) {
		this.#api = options.api;
		this.cord_id = options.cord_id;
	}

	/** The hold's context once read, `null` for none, `undefined` until then. */
	context(hold_id: Uuid): CordHoldContextJson | null | undefined {
		return this.#contexts.get(hold_id);
	}

	/** Whether the last read of the hold's context failed. */
	failed(hold_id: Uuid): boolean {
		return this.#failed.has(hold_id);
	}

	/**
	 * Read what `holds` are about, those that name a post and aren't yet
	 * read, being read, or failed; one that names none is about nothing.
	 * Untracked.
	 */
	ensure(holds: Iterable<CordHoldContextHold>): void {
		untrack(() => {
			const wanted: Map<Uuid, CordHoldContextHold> = new Map();
			const ids: Array<Uuid> = [];
			for (const hold of holds) {
				wanted.set(hold.id, hold);
				if (!names_a_post(hold)) {
					if (!this.#contexts.has(hold.id)) this.#contexts.set(hold.id, null);
				} else if (!this.#read_by.has(hold.id)) {
					ids.push(hold.id);
				}
			}
			this.#wanted = wanted;
			this.#read(ids);
		});
	}

	/** Read again every hold whose read failed, in one batch. Untracked. */
	retry(): void {
		untrack(() => this.#read([...this.#failed].filter((id) => this.#wanted.has(id))));
	}

	/**
	 * Say whether the cord is subscribed on the current connection, by its
	 * token: a new subscription after the first reads every context shown, or
	 * on its way, again, since a push may have been missed, and every one that
	 * failed, since the connection dropping is the likeliest cause. Untracked.
	 */
	set_subscribed(since: number | null): void {
		untrack(() => {
			if (since === null || since === this.#since) return;
			const again = this.#since !== null;
			this.#since = since;
			if (!again) return;
			this.#read([...this.#wanted.values()].filter(names_a_post).map((h) => h.id));
		});
	}

	/**
	 * A kind's push about the post `post_id` (`null` for a forum's thread
	 * alone, a pin or a lock), and its thread `thread` as it now stands when
	 * it's a forum's: read again each context it may have changed, a reply's
	 * parent's, an edit's post's, or a thread's title. Untracked.
	 */
	note_post(post_id: Uuid | null, thread?: { id: Uuid; title: string }): void {
		untrack(() => {
			const ids: Array<Uuid> = [];
			for (const hold of this.#wanted.values()) {
				const context = this.#contexts.get(hold.id);
				const titles = this.#reading.get(hold.id);
				if (context === undefined && !titles) continue;
				if (post_id !== null && (hold.parent_id === post_id || hold.edits_id === post_id)) {
					// a read on its way may predate the push, so it's read again too
					ids.push(hold.id);
				} else if (thread && hold.thread_id === thread.id) {
					const title = thread.title || null;
					// the title on its way isn't known, so its answer is checked against this one
					if (titles) titles.add(title);
					else if ((context?.thread_title ?? null) !== title) ids.push(hold.id);
				}
			}
			this.#read(ids);
		});
	}

	/** Stop every read, and change nothing after. */
	dispose(): void {
		this.#abort.abort();
	}

	/** Read `hold_ids`, in batches of at most the cap. */
	#read(hold_ids: ReadonlyArray<Uuid>): void {
		if (this.#abort.signal.aborted) return;
		for (let i = 0; i < hold_ids.length; i += CORD_HOLD_CONTEXT_IDS_MAX) {
			void this.#read_batch(hold_ids.slice(i, i + CORD_HOLD_CONTEXT_IDS_MAX));
		}
	}

	async #read_batch(hold_ids: Array<Uuid>): Promise<void> {
		const read = ++this.#reads_begun;
		for (const id of hold_ids) {
			this.#read_by.set(id, read);
			this.#reading.set(id, new Set());
		}
		const signal = this.#abort.signal;
		const { cord_id } = this;
		let contexts: ReadonlyArray<CordHoldContextJson> | null = null;
		try {
			contexts = (await this.#api.cord_hold_context_list({ cord_id, hold_ids }, { signal }))
				.contexts;
		} catch {
			// worded by the page, the same for any cause
		}
		if (signal.aborted) return;
		const again: Array<Uuid> = [];
		for (const id of hold_ids) {
			// a read begun since for this hold answers for it
			if (this.#read_by.get(id) !== read) continue;
			const titles = this.#reading.get(id);
			this.#reading.delete(id);
			if (contexts) {
				this.#contexts.set(id, contexts.find((c) => c.hold_id === id) ?? null);
				this.#failed.delete(id);
			} else {
				this.#failed.add(id);
			}
			// after a failure too, which the page doesn't word while an older context shows
			const context = this.#contexts.get(id);
			if (context === undefined || !titles) continue;
			const shown_title = context?.thread_title ?? null;
			if ([...titles].some((title) => title !== shown_title)) again.push(id);
		}
		this.#read(again);
	}
}
