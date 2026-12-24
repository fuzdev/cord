/**
 * Reactive state for who sees the restricted spaces in view: each space's
 * list (`cord_space_member_find`, the members listed on it), loaded as a view
 * asks for it, and the changes the cord's owners and stewards make to it, by
 * deltas (`cord_space_member_add`, `cord_space_member_remove`).
 *
 * The root layout provides the one `CordSpaceAudienceState` through
 * `cord_space_audience_state_context`, beside `CordSpacesState`, because the
 * rail names a restricted space's audience as well as its page does. The
 * names come from the cord's member list, which the cord layout loads and
 * lends here (`lend_members`), so the rail and the page name the same
 * people; `parts` and `phrase` give the words (`cord_space_audience.ts`).
 *
 * A `cord_spaces_changed` push reaches `reload_cord`, which loads again each
 * list held or asked for (a failed one included, so a load that failed
 * isn't stuck) for that cord, and the lent members, whose roles decide who
 * an owner or steward is: a list change, a role change, and a space closed to
 * the reader (its list refused as not found, and dropped) all arrive that way.
 *
 * Changes run per member (`change`, keyed by `to_cord_space_change_key`).
 * The server answers each with the list as it stands, and a socket's
 * requests run concurrently, so while more than one change of a space is on
 * its way their answers can arrive out of order: each answer is kept as it
 * comes (the changes still on their way draw over it, `is_listed`), and when
 * they overlapped the list is loaded again once the last is answered, to set
 * the order right. A load may predate a change that was on its way during any
 * of it, so it's dropped, and asked again unless a change's answer still to
 * come stands in for it.
 *
 * A component may call `ensure`, `fetch`, `reload_cord`, `lend_members`, and
 * `reset` from an `$effect`: they read nothing trackably.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordMemberJson,
	type CordKnownSpace,
	type CordSpaceMemberFindOutput
} from '../cord_action_specs.ts';
import { rpc_error_reason } from './cord_errors.ts';
import {
	to_cord_space_audience,
	to_cord_space_audience_phrase,
	type CordSpaceAudiencePart
} from './cord_space_audience.ts';

/** A space's list as held: its cord and the actors on it. */
export interface CordSpaceList {
	cord_id: Uuid;
	/** Sorted actor ids, each a live member of the cord. */
	actor_ids: ReadonlyArray<Uuid>;
}

export interface CordSpaceAudienceStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
}

/** The key a change of `actor_id` on `space_id`'s list runs under. */
export const to_cord_space_change_key = (space_id: Uuid, actor_id: Uuid): string =>
	`${space_id}:${actor_id}`;

/** A space's changes on their way. */
interface CordSpaceChanges {
	count: number;
	/** Whether more than one has been on its way at once. */
	overlapped: boolean;
	/** Whether a load was dropped for them, to run again if the last fails. */
	load_owed: boolean;
}

/** Who sees the restricted spaces in view, and changing it. See the module doc. */
export class CordSpaceAudienceState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	/** Lists loading, by space id. */
	readonly load: KeyedAsyncSlot<Uuid, CordSpaceMemberFindOutput> = new KeyedAsyncSlot();
	/** Changes to a list, by `to_cord_space_change_key`. */
	readonly change: KeyedAsyncSlot<string, CordSpaceMemberFindOutput> = new KeyedAsyncSlot();

	/** The lists held, by space id. */
	lists: ReadonlyMap<Uuid, CordSpaceList> = $state.raw(new Map());
	/** The changes on their way, by `to_cord_space_change_key`: whether each puts its member on. */
	changing: ReadonlyMap<string, boolean> = $state.raw(new Map());

	/** The cord whose members are lent, the reader of them, and how to load them again. */
	#lent: {
		cord_id: Uuid;
		get: () => ReadonlyArray<CordMemberJson> | null;
		refetch: (() => Promise<unknown>) | null;
	} | null = $state.raw(null);
	/** Every space a list was asked for, with its cord, until it's found gone. */
	readonly #asked: Map<Uuid, Uuid> = new Map();
	/** Each cord's reload on its way, and whether it's asked again. */
	readonly #reloading: Map<Uuid, { again: boolean; promise: Promise<void> }> = new Map();
	/** Bumped on each reset, so an answer for an earlier account is dropped. */
	#epoch = 0;
	/** Each space's changes on their way. */
	readonly #changes: Map<Uuid, CordSpaceChanges> = new Map();
	/** Bumped per space as each change begins, so a load that may predate it is dropped. */
	readonly #change_counts: Map<Uuid, number> = new Map();

	constructor(options: CordSpaceAudienceStateOptions) {
		this.#api = options.api;
	}

	/** The list of `space_id`, if held. */
	get(space_id: Uuid): CordSpaceList | undefined {
		return this.lists.get(space_id);
	}

	/**
	 * Whether `actor_id` is on `space_id`'s list, as a change on its way will
	 * leave it, so a checkbox shows the change as made until it's answered.
	 */
	is_listed(space_id: Uuid, actor_id: Uuid): boolean {
		return (
			this.changing.get(to_cord_space_change_key(space_id, actor_id)) ??
			!!this.lists.get(space_id)?.actor_ids.includes(actor_id)
		);
	}

	/**
	 * The members of `cord_id`, from whoever lent them (`lend_members`), or
	 * `null` while none are lent for it or they haven't loaded.
	 */
	members_of(cord_id: Uuid): ReadonlyArray<CordMemberJson> | null {
		const lent = this.#lent;
		return lent?.cord_id === cord_id ? lent.get() : null;
	}

	/**
	 * Lend the members of `cord_id` (the cord layout's member list), so the
	 * rail names a space's audience as its page does, with `refetch`, which
	 * `reload_cord` calls to load them again. One cord's are held at a time:
	 * lending again replaces the last.
	 *
	 * @returns a function that takes them back
	 */
	lend_members(
		cord_id: Uuid,
		get: () => ReadonlyArray<CordMemberJson> | null,
		refetch: (() => Promise<unknown>) | null = null
	): () => void {
		const lent = { cord_id, get, refetch };
		untrack(() => (this.#lent = lent));
		return () => {
			untrack(() => {
				if (this.#lent === lent) this.#lent = null;
			});
		};
	}

	/**
	 * Who sees `space`, as the parts of a phrase following "seen by"
	 * (`cord_space_audience.ts`): its names once its list and the cord's
	 * members are loaded.
	 */
	parts(space: CordKnownSpace, self_actor_id: Uuid | null): Array<CordSpaceAudiencePart> {
		return to_cord_space_audience(
			space,
			this.lists.get(space.id)?.actor_ids ?? null,
			this.members_of(space.cord_id),
			self_actor_id
		);
	}

	/**
	 * `parts` as one string; with `isolate`, each name between U+2068 and
	 * U+2069, for an accessible name.
	 */
	phrase(space: CordKnownSpace, self_actor_id: Uuid | null, isolate = false): string {
		return to_cord_space_audience_phrase(this.parts(space, self_actor_id), isolate);
	}

	/** Load `space_id`'s list unless it's held or loading. Untracked. */
	ensure(cord_id: Uuid, space_id: Uuid): void {
		const skip = untrack(() => this.lists.has(space_id) || this.load.loading(space_id));
		if (!skip) void this.fetch(cord_id, space_id);
	}

	/**
	 * Load `space_id`'s list. A space the server doesn't find for the reader
	 * (deleted, or closed to them) drops its list.
	 */
	async fetch(cord_id: Uuid, space_id: Uuid): Promise<void> {
		const epoch = this.#epoch;
		this.#asked.set(space_id, cord_id);
		for (;;) {
			const changing = this.#changes.has(space_id);
			const began = this.#change_counts.get(space_id) ?? 0;
			const output = await this.load.run(space_id, (signal) =>
				this.#api.cord_space_member_find({ cord_id, space_id }, { signal })
			);
			if (epoch !== this.#epoch) return;
			if (output === undefined) {
				// a load superseded by another leaves the answer to that one
				if (this.load.failed(space_id) && is_space_gone(this.load.get(space_id)?.error_data)) {
					this.#drop(space_id);
				}
				return;
			}
			// a change was on its way meanwhile, so this may predate it: its answer, or
			// the load after the changes overlapped or the last failed, holds the list
			if (changing || (this.#change_counts.get(space_id) ?? 0) !== began) {
				const changes = this.#changes.get(space_id);
				if (!changes) continue;
				changes.load_owed = true;
				return;
			}
			this.#put(space_id, { cord_id, actor_ids: output.actor_ids });
			return;
		}
	}

	/**
	 * Load again every list held or asked for `cord_id`, and its lent
	 * members, as on `cord_spaces_changed`. One reload of a cord runs at a
	 * time: however often it's asked again while one runs, it runs once more
	 * after it. Untracked.
	 *
	 * @returns resolves once no reload of `cord_id` is running
	 */
	reload_cord(cord_id: Uuid): Promise<void> {
		const running = this.#reloading.get(cord_id);
		if (running) {
			running.again = true;
			return running.promise;
		}
		const epoch = this.#epoch;
		const entry = { again: false, promise: Promise.resolve() };
		this.#reloading.set(cord_id, entry);
		entry.promise = (async () => {
			try {
				do {
					entry.again = false;
					const space_ids = untrack(() => [
						...new Set([
							...[...this.lists].filter(([, l]) => l.cord_id === cord_id).map(([id]) => id),
							...[...this.#asked].filter(([, c]) => c === cord_id).map(([id]) => id)
						])
					]);
					const lent = untrack(() => this.#lent);
					await Promise.all([
						...space_ids.map((space_id) => this.fetch(cord_id, space_id)),
						lent?.cord_id === cord_id && lent.refetch ? lent.refetch() : null
					]);
				} while (entry.again && epoch === this.#epoch);
			} finally {
				if (this.#reloading.get(cord_id) === entry) this.#reloading.delete(cord_id);
			}
		})();
		return entry.promise;
	}

	/**
	 * Put `actor_id` on `space_id`'s list, or take them off it. Reads what it
	 * writes trackably, so not for an `$effect`.
	 *
	 * @returns whether the change succeeded (a failure's error is on `change`);
	 *   `false` with no error, though it may have landed, when a later change of
	 *   the same member replaced it or a `reset` cut it off
	 */
	async set_listed(
		cord_id: Uuid,
		space_id: Uuid,
		actor_id: Uuid,
		listed: boolean
	): Promise<boolean> {
		const epoch = this.#epoch;
		let changes = this.#changes.get(space_id);
		if (changes) {
			changes.count++;
			changes.overlapped = true;
		} else {
			this.#changes.set(space_id, (changes = { count: 1, overlapped: false, load_owed: false }));
		}
		this.#change_counts.set(space_id, (this.#change_counts.get(space_id) ?? 0) + 1);
		const key = to_cord_space_change_key(space_id, actor_id);
		this.#set_changing(key, listed);
		const input = { cord_id, space_id, actor_ids: [actor_id] };
		const output = await this.change.run(key, () =>
			listed ? this.#api.cord_space_member_add(input) : this.#api.cord_space_member_remove(input)
		);
		if (epoch !== this.#epoch) return false;
		changes.count--;
		const last = changes.count === 0;
		if (last) this.#changes.delete(space_id);
		// a later change of the same member supersedes this one, and clears it
		const superseded = this.change.loading(key);
		if (!superseded) this.#set_changing(key, null);
		if (output === undefined) {
			if (last && (changes.overlapped || changes.load_owed)) void this.fetch(cord_id, space_id);
			if (!superseded && is_space_gone(this.change.get(key)?.error_data)) {
				this.#drop(space_id);
			}
			return false;
		}
		// kept as it comes, the changes still on their way drawn over it; the
		// load after overlapping changes sets their order right
		this.#put(space_id, { cord_id, actor_ids: output.actor_ids });
		if (last && changes.overlapped) void this.fetch(cord_id, space_id);
		return true;
	}

	/** Forget every list, as when the account changes. */
	reset(): void {
		untrack(() => {
			this.#epoch++;
			this.load.reset();
			this.change.reset();
			this.#changes.clear();
			this.#change_counts.clear();
			this.#asked.clear();
			this.#reloading.clear();
			this.lists = new Map();
			this.changing = new Map();
		});
	}

	#set_changing(key: string, listed: boolean | null): void {
		const changing = new Map(this.changing);
		if (listed === null) changing.delete(key);
		else changing.set(key, listed);
		this.changing = changing;
	}

	#put(space_id: Uuid, list: CordSpaceList): void {
		const lists = new Map(this.lists);
		lists.set(space_id, list);
		this.lists = lists;
	}

	#drop(space_id: Uuid): void {
		this.#asked.delete(space_id);
		if (!this.lists.has(space_id)) return;
		const lists = new Map(this.lists);
		lists.delete(space_id);
		this.lists = lists;
	}
}

/** Whether a refusal says the space isn't there for the reader. */
const is_space_gone = (error: unknown): boolean => {
	const reason = rpc_error_reason(error);
	return reason === ERROR_CORD_SPACE_NOT_FOUND || reason === ERROR_CORD_NOT_FOUND;
};

/**
 * Svelte context for the one `CordSpaceAudienceState`, which the root layout
 * provides so the rail and a space's page share it.
 */
export const cord_space_audience_state_context = create_context<CordSpaceAudienceState>();
