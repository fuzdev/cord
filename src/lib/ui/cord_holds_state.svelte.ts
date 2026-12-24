/**
 * Reactive state for what waits for approval in one cord (`cord_hold_find`):
 * the holds the caller may read, every one for the cord's owners and
 * stewards and their own for anyone else, kept live, and the verbs on them.
 * Copies of a hold merge, drop, and give way to the written post by
 * `cord_holds.ts`'s rules.
 *
 * It holds one cord at a time: `fetch` for another forgets the last one's
 * holds, and an answer or a push for a cord it has moved off is dropped.
 *
 * **Live.** Beside the reads and the verbs' answers it takes every hold's
 * pushes (`receive`), the answer to a send of this tab's own (`held`), so its
 * hold shows before the push arrives, and the kinds' own pushes
 * (`note_written`). A push reaches the tab only while the cord is subscribed
 * on the current connection, so a new subscription reads the holds again,
 * unless `fetch` began its read under it (`set_subscribed`). A read is the
 * whole list, so a hold it lacks is dropped, unless it was pushed while the
 * read was on its way. A read answered after one begun later is ignored.
 *
 * What drops a hold without a push (such as a ban or a space's delete) leaves
 * it here until a read or a verb finds it gone, so a view filters by the
 * spaces and members it knows (`to_cord_holds_known`).
 *
 * **The verbs.** Each runs on a slot keyed by the hold's id and merges what it
 * answers. `cord_hold_not_found` means the hold is gone, or no longer the
 * caller's to act on: it's dropped, and the slot keeps no error. Expiry
 * pushes nothing, so a verb can be the first to find a hold gone.
 *
 * `fetch`, `receive`, `held`, `note_written`, and `set_subscribed` read
 * nothing trackably, so a component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	ERROR_CORD_HOLD_CHANGED,
	ERROR_CORD_HOLD_NOT_FOUND,
	type CordHoldEventParams,
	type CordHoldJson,
	type CordHoldOutput
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CordCatchUp,
	default_cord_catch_up_timers,
	type CordCatchUpTimers
} from './cord_catch_up.svelte.ts';
import {
	CORD_HOLD_EMPTY_MESSAGE,
	CORD_HOLD_GONE_MESSAGE,
	rpc_error_reason,
	to_cord_edit_failure,
	to_cord_hold_too_long_message
} from './cord_errors.ts';
import {
	compare_cord_holds,
	cord_hold_entry_open,
	cord_hold_entry_shows,
	cord_hold_is_written_by,
	is_cord_hold_gone,
	to_merged_cord_hold,
	type CordHoldEntry,
	type CordHoldWrittenPost
} from './cord_holds.ts';
import type { CordTextFailure, CordTextRefusal } from './cord_text_draft.svelte.ts';

export interface CordHoldsStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	timers?: CordCatchUpTimers;
}

/** How `update` checks a hold's new words. */
export interface CordHoldUpdateRules {
	/** The kind's longest post, in code points. */
	max: number;
	/** Whether the post may have no words, as a chat message that carries files. */
	allow_blank: boolean;
	/** The new title, for a held thread or a held edit of an opening post; absent, it stays as held. */
	title?: string;
}

/**
 * How an update of a hold settled: as `CordTextSettled`, and `gone` when the
 * hold had gone before it arrived (not found), so its words went nowhere.
 */
export type CordHoldUpdateSettled = Result<{ gone?: boolean }, CordTextFailure>;

/** What `update` answers at once, as `CordTextSent`, settling as `CordHoldUpdateSettled`. */
export type CordHoldUpdateSent = Result<
	{ settled: Promise<CordHoldUpdateSettled>; keep?: boolean },
	CordTextRefusal
>;

/** One cord's holds, kept live, and the verbs on them. See the module doc. */
export class CordHoldsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #catch_up: CordCatchUp;

	/** `fetch`'s read of the cord's holds. */
	readonly list: AsyncSlot = new AsyncSlot();
	/**
	 * The reads after a new subscription, or after a decision on a hold that had
	 * changed. A failed one is retried, its failure staying until one succeeds.
	 */
	readonly catching_up: AsyncSlot;
	/** Changes to a hold's words, by its id. */
	readonly hold_update: KeyedAsyncSlot<Uuid, CordHoldOutput> = new KeyedAsyncSlot();
	/** Withdrawals and dismissals, by the hold's id. */
	readonly hold_withdraw: KeyedAsyncSlot<Uuid, CordHoldOutput> = new KeyedAsyncSlot();
	/** Approvals, by the hold's id. */
	readonly hold_approve: KeyedAsyncSlot<Uuid, CordHoldOutput> = new KeyedAsyncSlot();
	/** Refusals, by the hold's id. */
	readonly hold_refuse: KeyedAsyncSlot<Uuid, CordHoldOutput> = new KeyedAsyncSlot();

	/** The cord whose holds these are, `null` until a `fetch`. */
	cord_id: Uuid | null = $state.raw(null);
	/** The cord whose holds have been read, once a read has succeeded for it. */
	loaded_cord_id: Uuid | null = $state.raw(null);
	/** Every hold heard of in the cord, gone and dropped ones included, by id. */
	entries: ReadonlyMap<Uuid, CordHoldEntry> = $state.raw(new Map());

	/** The holds that show where their post would be (`cord_hold_entry_shows`), oldest first. */
	readonly shown: ReadonlyArray<CordHoldJson> = $derived.by(() =>
		this.#select(cord_hold_entry_shows)
	);
	/** The holds still waiting or refused, oldest first, for the queue page. */
	readonly open: ReadonlyArray<CordHoldJson> = $derived.by(() =>
		this.#select(cord_hold_entry_open)
	);

	/** For each read on its way, the ids of the holds pushed meanwhile, which it may predate. */
	readonly #pushed_during_reads: Set<Set<Uuid>> = new Set();
	/** The number of the last read begun, counting up. */
	#reads_begun = 0;
	/** The number of the last read taken; one begun before it is answered too late to take. */
	#read_taken = 0;

	constructor(options: CordHoldsStateOptions) {
		this.#api = options.api;
		this.#catch_up = new CordCatchUp({
			read: (signal) => this.#read(signal),
			is_ready: () => this.loaded_cord_id !== null && this.loaded_cord_id === this.cord_id,
			stops: () => false,
			timers: options.timers ?? default_cord_catch_up_timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	#select(rule: (entry: CordHoldEntry) => boolean): Array<CordHoldJson> {
		const holds: Array<CordHoldJson> = [];
		for (const entry of this.entries.values()) if (rule(entry)) holds.push(entry.hold);
		return holds.sort(compare_cord_holds);
	}

	/**
	 * Whether a hold heard of here, in any state, is of the new post `post`: same
	 * author and nonce. A decider's holds include others' posts, so check the
	 * author before taking it as the viewer's own. Untracked.
	 */
	held_create(post: { author_id: Uuid | null; nonce: string }): boolean {
		return untrack(() => {
			for (const { hold } of this.entries.values()) {
				if (
					hold.act === 'create' &&
					hold.nonce === post.nonce &&
					hold.author_id === post.author_id
				) {
					return true;
				}
			}
			return false;
		});
	}

	/** The hold `hold_id`'s newest copy, if it's been heard of. */
	get(hold_id: Uuid): CordHoldJson | undefined {
		return this.entries.get(hold_id)?.hold;
	}

	/**
	 * Load the holds of `cord_id`, forgetting another cord's (`reset`).
	 *
	 * @returns resolves once the read settles; its failure is on `list`
	 */
	async fetch(cord_id: Uuid): Promise<void> {
		const since = this.#catch_up.since;
		// the read's first steps run here, so nothing of it is read trackably
		await untrack(() => {
			if (this.cord_id !== cord_id) {
				this.reset();
				this.cord_id = cord_id;
			}
			return this.list.run((signal) => this.#read(signal));
		});
		if (this.cord_id === cord_id && this.list.status === 'success') {
			this.loaded_cord_id = cord_id;
			this.#catch_up.covered(since);
		}
	}

	/**
	 * Forget every hold and the cord, as when another account signs in. A verb
	 * still on its way loses its answer: whatever the server did, `withdraw`
	 * answers `true`, and `approve` and `refuse` answer `false`. An `update` that
	 * landed settles as failed. Untracked.
	 */
	reset(): void {
		untrack(() => {
			this.cord_id = null;
			this.loaded_cord_id = null;
			this.entries = new Map();
			this.#pushed_during_reads.clear();
			this.#catch_up.reset();
			this.list.reset();
			for (const slot of [
				this.hold_update,
				this.hold_withdraw,
				this.hold_approve,
				this.hold_refuse
			]) {
				slot.reset();
			}
		});
	}

	/** Read the cord's holds and take them as the whole list. */
	async #read(signal: AbortSignal): Promise<void> {
		const cord_id = this.cord_id;
		if (!cord_id) return;
		const read = ++this.#reads_begun;
		const pushed: Set<Uuid> = new Set();
		this.#pushed_during_reads.add(pushed);
		try {
			const { holds } = await this.#api.cord_hold_find({ cord_id }, { signal });
			if (signal.aborted || this.cord_id !== cord_id || read < this.#read_taken) return;
			this.#read_taken = read;
			this.#take_list(holds, pushed, read);
		} finally {
			this.#pushed_during_reads.delete(pushed);
		}
	}

	/**
	 * Merge a read's holds, and drop the ones it lacks that weren't pushed
	 * while it was on its way: those are gone, the read being the whole list
	 * (`CordHoldEntry.dropped_as_of_read`).
	 */
	#take_list(holds: ReadonlyArray<CordHoldJson>, pushed: ReadonlySet<Uuid>, read: number): void {
		const entries = new Map(this.entries);
		const listed: Set<Uuid> = new Set();
		for (const hold of holds) {
			listed.add(hold.id);
			const merged = to_merged_cord_hold(entries.get(hold.id), hold, read);
			if (merged) entries.set(hold.id, merged);
		}
		for (const [id, entry] of entries) {
			if (listed.has(id) || pushed.has(id)) continue;
			// gone without a push: dropped, its copy kept to merge as pushes come
			// a verb may have dropped it since this read began, by a later number, which stands
			const dropped_as_of_read = Math.max(read, entry.dropped_as_of_read ?? 0);
			entries.set(id, { ...entry, awaiting_write: false, dropped_as_of_read });
		}
		this.entries = entries;
	}

	/**
	 * Take the token of the cord's subscription on the current connection
	 * (`CordSubscriptionsState.subscribed_since`), `null` without one. Once the
	 * holds have loaded, a new token reads them again, unless `fetch` began its
	 * read under it. Untracked.
	 */
	set_subscribed(since: number | null): void {
		this.#catch_up.set_subscribed(since);
	}

	/** Take a pushed copy of a hold (`cord_hold_event`). Untracked. */
	receive(params: CordHoldEventParams): void {
		untrack(() => {
			if (params.cord_id !== this.cord_id) return;
			for (const pushed of this.#pushed_during_reads) pushed.add(params.hold.id);
			this.#merge(params.hold);
		});
	}

	/** Take the hold a send of this tab's own was answered with, `waiting`. Untracked. */
	held(hold: CordHoldJson): void {
		this.receive({ cord_id: hold.cord_id, space_id: hold.space_id, hold });
	}

	/**
	 * Take a kind's copy of a post in the cord `cord_id`, as pushed: a hold it
	 * answers is written, and shows no more. Untracked.
	 */
	note_written(cord_id: Uuid, post: CordHoldWrittenPost): void {
		untrack(() => {
			if (cord_id !== this.cord_id) return;
			let entries: Map<Uuid, CordHoldEntry> | null = null;
			for (const [id, entry] of this.entries) {
				if (entry.written || !cord_hold_is_written_by(entry.hold, post)) continue;
				entries ??= new Map(this.entries);
				entries.set(id, { ...entry, written: true });
			}
			if (entries) this.entries = entries;
		});
	}

	#merge(hold: CordHoldJson): void {
		const merged = to_merged_cord_hold(this.entries.get(hold.id), hold);
		if (!merged) return;
		const entries = new Map(this.entries);
		entries.set(hold.id, merged);
		this.entries = entries;
	}

	/**
	 * Drop a hold the server no longer has for the caller to act on, as a
	 * read lacking it would: hidden until a read begun later lists it.
	 */
	#drop(hold_id: Uuid): void {
		const entry = this.entries.get(hold_id);
		if (!entry) return;
		const entries = new Map(this.entries);
		entries.set(hold_id, {
			...entry,
			awaiting_write: false,
			dropped_as_of_read: this.#reads_begun
		});
		this.entries = entries;
	}

	/** Run a verb on `hold`, on `slot`, and take its answer (the module doc). */
	async #act(
		slot: KeyedAsyncSlot<Uuid, CordHoldOutput>,
		hold: CordHoldJson,
		call: (signal: AbortSignal) => Promise<CordHoldOutput>
	): Promise<CordHoldOutput | undefined> {
		const cord_id = this.cord_id;
		const output = await slot.run(hold.id, call);
		if (this.cord_id !== cord_id) return undefined;
		if (output) {
			this.#merge(output.hold);
		} else if (rpc_error_reason(slot.get(hold.id)?.error_data) === ERROR_CORD_HOLD_NOT_FOUND) {
			this.#drop(hold.id);
			slot.delete(hold.id);
		}
		return output;
	}

	/**
	 * Change the words of the caller's hold `hold_id`, which sends a refused one
	 * again. Refused at once when the hold is gone, or when the words are blank or
	 * too long by `rules`. Not optimistic: the hold keeps its words until the
	 * server answers. The words a waiting hold already has settle `ok` with
	 * nothing sent. A held edit changed back to its post's own words is withdrawn.
	 */
	update(hold_id: Uuid, text: string, rules: CordHoldUpdateRules): CordHoldUpdateSent {
		return untrack((): CordHoldUpdateSent => {
			const entry = this.entries.get(hold_id);
			const hold = entry?.hold;
			const { cord_id } = this;
			if (!hold || !cord_id || entry.dropped_as_of_read !== null || is_cord_hold_gone(hold.state)) {
				return { ok: false, message: CORD_HOLD_GONE_MESSAGE };
			}
			const trimmed = cord_text_trim(text);
			const blank = cord_text_is_blank(trimmed);
			if (blank && !rules.allow_blank) return { ok: false, message: CORD_HOLD_EMPTY_MESSAGE };
			const body = blank ? '' : trimmed;
			if (cord_text_length(body) > rules.max) {
				return { ok: false, message: to_cord_hold_too_long_message(rules.max) };
			}
			const { title } = rules;
			// the same words change nothing, unless it's refused, when sending them is the point
			if (
				hold.state === 'waiting' &&
				body === hold.body &&
				(title === undefined || title === hold.title)
			) {
				return { ok: true, settled: Promise.resolve({ ok: true }) };
			}
			let thrown: unknown;
			const settled = this.#act(this.hold_update, hold, async (signal) => {
				try {
					return await this.#api.cord_hold_update(
						title === undefined
							? { cord_id, space_id: hold.space_id, hold_id, body }
							: { cord_id, space_id: hold.space_id, hold_id, body, title },
						{ signal }
					);
				} catch (error) {
					thrown = error;
					throw error;
				}
			}).then((output): CordHoldUpdateSettled => {
				if (output) return { ok: true };
				// gone meanwhile: dropped, and there's nothing left to edit
				if (rpc_error_reason(thrown) === ERROR_CORD_HOLD_NOT_FOUND) return { ok: true, gone: true };
				return { ok: false, ...to_cord_edit_failure(thrown) };
			});
			return { ok: true, settled };
		});
	}

	/**
	 * Withdraw the caller's hold waiting, or dismiss one refused: its words
	 * are erased.
	 *
	 * @returns whether it's gone, `true` too when the server had no such hold for
	 * the caller; a failure is on `hold_withdraw`
	 */
	async withdraw(hold: CordHoldJson): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const output = await this.#act(this.hold_withdraw, hold, (signal) =>
			this.#api.cord_hold_withdraw(
				{ cord_id, space_id: hold.space_id, hold_id: hold.id },
				{ signal }
			)
		);
		return !!output || !this.hold_withdraw.failed(hold.id);
	}

	/**
	 * Approve a hold at the `revision` of the copy given. When it has changed
	 * since, as by new words or another decider's refusal, the server turns the
	 * approval down (`cord_hold_changed`) and the holds are read again.
	 *
	 * @returns whether it was approved; a failure is on `hold_approve`, except a
	 * hold not found, which is dropped
	 */
	async approve(hold: CordHoldJson): Promise<boolean> {
		return this.#decide(this.hold_approve, hold, (cord_id, signal) =>
			this.#api.cord_hold_approve(
				{ cord_id, space_id: hold.space_id, hold_id: hold.id, revision: hold.revision },
				{ signal }
			)
		);
	}

	/**
	 * Refuse a waiting hold at the `revision` of the copy given: its author keeps
	 * its words a while. When it has changed since, as by new words or another
	 * decider's refusal, the server turns this one down (`cord_hold_changed`) and
	 * the holds are read again.
	 *
	 * @returns whether it was refused; a failure is on `hold_refuse`, except a
	 * hold not found, which is dropped
	 */
	async refuse(hold: CordHoldJson): Promise<boolean> {
		return this.#decide(this.hold_refuse, hold, (cord_id, signal) =>
			this.#api.cord_hold_refuse(
				{ cord_id, space_id: hold.space_id, hold_id: hold.id, revision: hold.revision },
				{ signal }
			)
		);
	}

	/** A decision on `slot`: refused as `cord_hold_changed`, the holds are read again. */
	async #decide(
		slot: KeyedAsyncSlot<Uuid, CordHoldOutput>,
		hold: CordHoldJson,
		call: (cord_id: Uuid, signal: AbortSignal) => Promise<CordHoldOutput>
	): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const output = await this.#act(slot, hold, (signal) => call(cord_id, signal));
		if (
			!output &&
			this.cord_id === cord_id &&
			rpc_error_reason(slot.get(hold.id)?.error_data) === ERROR_CORD_HOLD_CHANGED
		) {
			void this.#catch_up.run();
		}
		return !!output;
	}
}

/** The open cord's holds, from its layout; absent in a build with neither chat nor the forum. */
export const cord_holds_state_context = create_context<CordHoldsState>();
