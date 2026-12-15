/**
 * Reactive state for one cord's spaces: the list, and adding, renaming,
 * restricting or opening, and deleting a space.
 *
 * The root layout provides the one `CordSpacesState` through
 * `cord_spaces_state_context`, rather than the cord layout owning it beside
 * `CordPageState`, because the rail sits in the root layout and nests the
 * spaces of the cord you're on. The cord layout drives its fetches for the
 * route's cord, and its readers ask for a cord by id (`loaded_spaces`,
 * `get_space`, `list_error_for`), so a list left from another cord answers
 * for none.
 *
 * Only the spaces of the kinds the build knows and mounts (`mounts`) are
 * kept, typed `CordKnownSpace` (`is_cord_known_space`): one of a kind left
 * out reads as no space, as the server reads a kind it doesn't mount, and so
 * does one of a kind this build doesn't know at all, which a server's answer
 * carries as any string. So no view meets a kind the build doesn't mount or
 * know, even from a server that mounts more or knows kinds the build
 * doesn't; a kind it mounts but can't show yet
 * (`CORD_SPACE_KIND_DESCRIPTIONS` `null`) still reaches the rail and the
 * space page.
 *
 * `fetch` reads no reactive state trackably, so a page may call it from an
 * `$effect`. A response for a cord the state has since moved off is
 * dropped, as is a write's result. A `cord_spaces_changed` push (any change
 * to the cord's spaces or to who sees them) reaches `reload`, which loads
 * the list again only when it's the cord the state holds, so a space closed
 * to the reader leaves the list, and its page shows it as not found. An open
 * space whose read was refused as if the space were gone asks
 * `recheck_space` whether it's still shown, which keeps trying until a load
 * of the list can say.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CordSpaceKind,
	ERROR_CORD_SPACE_NOT_FOUND,
	is_cord_known_space,
	type CordKnownSpace,
	type CordSpaceApproval,
	type CordSpaceApprovalSetOutput,
	type CordSpaceCreateOutput,
	type CordSpaceJson,
	type CordSpaceDeleteOutput,
	type CordKindMounts,
	type CordSpaceUpdateOutput
} from '../cord_action_specs.ts';
import { CordBackoff, type CordCatchUpTimers } from './cord_catch_up.svelte.ts';
import { is_cord_space_gone, rpc_error_reason } from './cord_errors.ts';
import type { CordsStateOptions } from './cords_state.svelte.ts';

export interface CordSpacesStateOptions extends CordsStateOptions {
	/** The space kinds the build mounts; a space of another kind, or of one it doesn't know, is left out. */
	mounts: CordKindMounts;
	/** What `recheck_space`'s next try waits on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** One cord's spaces, and the changes its owners and stewards make to them. */
export class CordSpacesState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #mounts: CordKindMounts;
	readonly #timers: CordCatchUpTimers | undefined;

	/** The list's load: its failure stays until one succeeds, so a retry doesn't blink its words. */
	readonly list: AsyncSlot = new AsyncSlot({ preserve_error_on_retry: true });
	readonly create: AsyncSlot<CordSpaceCreateOutput> = new AsyncSlot();
	/** Renames, by space id. */
	readonly rename: KeyedAsyncSlot<Uuid, CordSpaceUpdateOutput> = new KeyedAsyncSlot();
	/** Restricting or opening a space, by space id. */
	readonly restrict: KeyedAsyncSlot<Uuid, CordSpaceUpdateOutput> = new KeyedAsyncSlot();
	/** Deletions, by space id. */
	readonly delete: KeyedAsyncSlot<Uuid, CordSpaceDeleteOutput> = new KeyedAsyncSlot();
	/** Changes to a space's approval switch, its cord's owners', by space id. */
	readonly approval: KeyedAsyncSlot<Uuid, CordSpaceApprovalSetOutput> = new KeyedAsyncSlot();

	/** The cord whose spaces the state is for, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/**
	 * The cord `spaces` came from, once a fetch has succeeded for it; `null`
	 * before then. A failed refresh keeps it, since the list it loaded stands.
	 */
	loaded_cord_id: Uuid | null = $state.raw(null);
	/** The spaces of the kinds the build knows and mounts, oldest first. */
	spaces: ReadonlyArray<CordKnownSpace> = $state.raw([]);

	/** The reload on its way, and whether it's asked again (`reload`). */
	#reloading: { cord_id: Uuid; again: boolean; promise: Promise<void> } | null = null;
	/** Aborted by each reset, so a recheck for an earlier account ends. */
	#account = new AbortController();

	constructor(options: CordSpacesStateOptions) {
		this.#api = options.api;
		this.#mounts = options.mounts;
		this.#timers = options.timers;
	}

	/**
	 * Load the spaces of `cord_id`, forgetting another cord's, along with
	 * the results and errors of its writes.
	 */
	async fetch(cord_id: Uuid): Promise<void> {
		// untracked: an effect calling this must not depend on the `cord_id` it writes
		untrack(() => {
			if (this.cord_id !== cord_id) {
				this.spaces = [];
				this.loaded_cord_id = null;
				this.list.reset();
				this.create.reset();
				this.rename.reset();
				this.restrict.reset();
				this.delete.reset();
				this.approval.reset();
			}
			this.cord_id = cord_id;
		});
		await this.list.run(async (signal) => {
			const { spaces } = await this.#api.cord_space_list({ cord_id }, { signal });
			// a superseded fetch (another cord's, or an older one) keeps out
			if (signal.aborted || this.cord_id !== cord_id) return;
			this.spaces = spaces.filter((space) => is_cord_known_space(space, this.#mounts));
			this.loaded_cord_id = cord_id;
		});
	}

	/**
	 * Load the spaces of `cord_id`, unless a load of them is already
	 * running, so the cord layout and a page opening together send one
	 * request. A load for the cord the list already holds keeps it up while
	 * it runs. Reads nothing trackably.
	 */
	async refresh(cord_id: Uuid): Promise<void> {
		const running = untrack(() => this.cord_id === cord_id && this.list.loading);
		if (running) return;
		await this.fetch(cord_id);
	}

	/**
	 * Load the spaces of `cord_id` again when the state holds that cord,
	 * superseding a load on its way, which may have read the list before the
	 * change that asked for this (`cord_spaces_changed`). One reload runs at
	 * a time: asked again while one runs, it loads once more after it, so a
	 * burst of pushes costs at most two loads. Another cord's changes are left
	 * alone: its list loads when it's opened. Reads nothing trackably.
	 *
	 * @returns resolves once no reload of `cord_id` is running
	 */
	reload(cord_id: Uuid): Promise<void> {
		if (untrack(() => this.cord_id !== cord_id)) return Promise.resolve();
		const running = this.#reloading;
		if (running?.cord_id === cord_id) {
			running.again = true;
			return running.promise;
		}
		const entry = { cord_id, again: false, promise: Promise.resolve() };
		this.#reloading = entry;
		entry.promise = (async () => {
			try {
				do {
					entry.again = false;
					await this.fetch(cord_id);
				} while (entry.again && untrack(() => this.cord_id === cord_id));
			} finally {
				if (this.#reloading === entry) this.#reloading = null;
			}
		})();
		return entry.promise;
	}

	/**
	 * Find out whether the space `space_id` of `cord_id` is still shown to the
	 * reader, after a read was refused as if it were gone: load the cord's
	 * spaces again, trying again on a backoff until a load can say. A refusal
	 * that says the reader is out of the cord is an answer too.
	 *
	 * @param signal - aborted as whoever asked closes
	 * @returns whether the space is still shown, `false` too once `signal` is
	 *   aborted, the account changes, or the state moves to another cord
	 */
	async recheck_space(cord_id: Uuid, space_id: Uuid, signal: AbortSignal): Promise<boolean> {
		const ended = AbortSignal.any([signal, this.#account.signal]);
		const backoff = new CordBackoff(this.#timers);
		for (;;) {
			await this.reload(cord_id);
			if (ended.aborted || this.cord_id !== cord_id) return false;
			// a load that failed can't say, nor can one a newer load has superseded
			if (this.list.succeeded) return this.get_space(cord_id, space_id) !== undefined;
			if (this.list.failed && is_cord_space_gone(this.list.error_data)) return false;
			await new Promise<void>((resolve) => {
				backoff.wait(resolve);
				ended.addEventListener('abort', () => resolve(), { once: true });
			});
			backoff.cancel();
			if (ended.aborted) return false;
		}
	}

	/** Forget every cord's spaces, as when the account changes. */
	reset(): void {
		this.#account.abort();
		this.#account = new AbortController();
		this.list.reset();
		this.create.reset();
		this.rename.reset();
		this.restrict.reset();
		this.delete.reset();
		this.approval.reset();
		this.cord_id = null;
		this.loaded_cord_id = null;
		this.spaces = [];
		this.#reloading = null;
	}

	/** The spaces of `cord_id` once loaded, else `null`. */
	loaded_spaces(cord_id: Uuid): ReadonlyArray<CordKnownSpace> | null {
		return this.loaded_cord_id === cord_id ? this.spaces : null;
	}

	/**
	 * The list's error for `cord_id`, `null` when there's none or the list is
	 * another cord's. A failed refresh keeps the loaded list, so the error
	 * may show beside it.
	 */
	list_error_for(cord_id: Uuid): RequestError | null {
		return this.cord_id === cord_id ? this.list.error : null;
	}

	/**
	 * The space `space_id` in whichever cord's list is loaded, if it has it.
	 * Space ids are unique across cords, so this names a space a room names
	 * (a seat's `moved_to`, which may be another cord's line) without knowing
	 * its cord.
	 */
	find_loaded_space(space_id: string): CordKnownSpace | undefined {
		return this.loaded_cord_id ? this.spaces.find((s) => s.id === space_id) : undefined;
	}

	/** The space `space_id` of `cord_id`, if the loaded list has it. */
	get_space(cord_id: Uuid, space_id: Uuid): CordKnownSpace | undefined {
		return this.loaded_spaces(cord_id)?.find((s) => s.id === space_id);
	}

	/**
	 * Add a space to the cord the state is for, at the end of the list, open
	 * to everyone in the cord, or with `audience`, restricted to the members
	 * it names and the cord's owners and stewards.
	 *
	 * @returns the new space, or `undefined` when adding failed (the error is on `create`) or
	 *   the server answered a kind the build doesn't know or mount, which the add form never
	 *   reaches since it offers only the kinds both mounted and shown here
	 */
	async create_space(
		kind: CordSpaceKind,
		name: string,
		audience: CordSpaceAudienceChoice = CORD_SPACE_AUDIENCE_EVERYONE
	): Promise<CordKnownSpace | undefined> {
		const cord_id = this.cord_id;
		if (!cord_id) return undefined;
		const input = audience.restricted
			? {
					cord_id,
					kind,
					name,
					restricted: true,
					// an empty list is the managers' alone, and needs no field
					...(audience.actor_ids.length ? { actor_ids: [...audience.actor_ids] } : {})
				}
			: { cord_id, kind, name };
		const result = await this.create.run(() => this.#api.cord_space_create(input));
		if (result === undefined || this.cord_id !== cord_id) return undefined;
		const { space } = result;
		// a refresh in flight may have read the list before this space existed
		if (this.list.loading) void this.fetch(cord_id);
		if (!is_cord_known_space(space, this.#mounts)) return undefined;
		if (this.loaded_cord_id === cord_id && !this.spaces.some((s) => s.id === space.id)) {
			this.spaces = [...this.spaces, space];
		}
		return space;
	}

	/**
	 * Rename the space `space_id`.
	 *
	 * @returns whether the rename succeeded (the error is on `rename`)
	 */
	async rename_space(space_id: Uuid, name: string): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const result = await this.rename.run(space_id, () =>
			this.#api.cord_space_update({ cord_id, space_id, name })
		);
		if (this.cord_id !== cord_id) return false;
		if (result === undefined) {
			// a space the server no longer has means the list is stale
			const reason = rpc_error_reason(this.rename.get(space_id)?.error_data);
			if (reason === ERROR_CORD_SPACE_NOT_FOUND) void this.fetch(cord_id);
			return false;
		}
		this.#replace(result.space);
		// a refresh in flight may have read the list before the rename
		if (this.list.loading) void this.fetch(cord_id);
		return true;
	}

	/**
	 * Restrict the space `space_id` to its listed members and the cord's
	 * owners and stewards, or open it to everyone in the cord. Its list stays
	 * either way.
	 *
	 * @returns whether the change succeeded (the error is on `restrict`)
	 */
	async set_restricted(space_id: Uuid, restricted: boolean): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const result = await this.restrict.run(space_id, () =>
			this.#api.cord_space_update({ cord_id, space_id, restricted })
		);
		if (this.cord_id !== cord_id) return false;
		if (result === undefined) {
			const reason = rpc_error_reason(this.restrict.get(space_id)?.error_data);
			if (reason === ERROR_CORD_SPACE_NOT_FOUND) void this.fetch(cord_id);
			return false;
		}
		this.#replace(result.space);
		if (this.list.loading) void this.fetch(cord_id);
		return true;
	}

	/**
	 * Set the space `space_id`'s approval switch: `cord`, following the
	 * cord's, or `always`. The cord's owners' alone.
	 *
	 * @returns whether the change succeeded (the error is on `approval`)
	 */
	async set_approval(space_id: Uuid, approval: CordSpaceApproval): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const result = await this.approval.run(space_id, () =>
			this.#api.cord_space_approval_set({ cord_id, space_id, approval })
		);
		if (this.cord_id !== cord_id) return false;
		if (result === undefined) {
			const reason = rpc_error_reason(this.approval.get(space_id)?.error_data);
			if (reason === ERROR_CORD_SPACE_NOT_FOUND) void this.fetch(cord_id);
			return false;
		}
		this.#replace(result.space);
		if (this.list.loading) void this.fetch(cord_id);
		return true;
	}

	/** Put `space`, as a write answered it, in place of the list's copy, if it shows. */
	#replace(space: CordSpaceJson): void {
		this.spaces = this.spaces.flatMap((s) =>
			s.id !== space.id ? [s] : is_cord_known_space(space, this.#mounts) ? [space] : []
		);
	}

	/**
	 * Delete the space `space_id`. A space the server no longer has counts
	 * as deleted: it's gone either way, so it leaves the list.
	 *
	 * @returns whether the space is gone (the error is on `delete` otherwise)
	 */
	async delete_space(space_id: Uuid): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id) return false;
		const result = await this.delete.run(space_id, () =>
			this.#api.cord_space_delete({ cord_id, space_id })
		);
		if (this.cord_id !== cord_id) return false;
		const gone =
			result !== undefined ||
			rpc_error_reason(this.delete.get(space_id)?.error_data) === ERROR_CORD_SPACE_NOT_FOUND;
		if (!gone) return false;
		this.delete.delete(space_id);
		this.spaces = this.spaces.filter((s) => s.id !== space_id);
		// a refresh in flight may have read the list before the delete
		if (this.list.loading) void this.fetch(cord_id);
		return true;
	}
}

/** Who a new space is for: everyone in the cord, or the members chosen (and the managers). */
export type CordSpaceAudienceChoice =
	{ restricted: false } | { restricted: true; actor_ids: ReadonlyArray<Uuid> };

/** A new space open to everyone in the cord, the add form's default. */
export const CORD_SPACE_AUDIENCE_EVERYONE: CordSpaceAudienceChoice = Object.freeze({
	restricted: false
});

/**
 * Each kind's words in the add form, or `null` for a kind this frontend
 * can't show yet, so isn't offered; keyed by every kind so a new one can't
 * go unconsidered.
 */
export const CORD_SPACE_KIND_DESCRIPTIONS: Readonly<Record<CordSpaceKind, string | null>> = {
	line: 'a live room for voice, video, and screenshare, with text that isn’t kept',
	chat: 'messages that are kept, for everyone who sees it to read back through',
	forum: 'threads that are kept, each with replies nested under what they answer'
};

/**
 * The kinds a space can be added as in a build over `mounts`: those it
 * mounts and this frontend can show (`CORD_SPACE_KIND_DESCRIPTIONS`), in
 * `CordSpaceKind`'s order. Empty when there's none, and then nothing offers
 * to add a space.
 *
 * @param mounts - the space kinds the build mounts
 * @param descriptions - each kind's words, `null` for one not shown yet
 * @returns the kinds to offer
 */
export const cord_space_addable_kinds = (
	mounts: CordKindMounts,
	descriptions: Readonly<Record<CordSpaceKind, string | null>> = CORD_SPACE_KIND_DESCRIPTIONS
): Array<CordSpaceKind> =>
	CordSpaceKind.def.filter((kind) => mounts[kind] && descriptions[kind] !== null);

/**
 * Svelte context for the one `CordSpacesState`, which the root layout
 * provides so the rail and the cord's pages share it.
 */
export const cord_spaces_state_context = create_context<CordSpacesState>();
