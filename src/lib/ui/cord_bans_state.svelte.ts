/**
 * Reactive state for one cord's bans, for its owners and stewards: the list,
 * and lifting a ban. Banning is `CordMembersState`'s, since it removes a
 * member.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { CordBanDeleteOutput, CordBanJson } from '../cord_action_specs.ts';
import type { CordsStateOptions } from './cords_state.svelte.ts';

/** One cord's bans, and lifting them. */
export class CordBansState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly list: AsyncSlot = new AsyncSlot();
	/** The calls that lift a ban, by the actor id it names. */
	readonly unban: KeyedAsyncSlot<Uuid, CordBanDeleteOutput> = new KeyedAsyncSlot();

	/** The cord last fetched for, set as its fetch starts, or `null` before the first. */
	cord_id: Uuid | null = $state.raw(null);
	/** The cord `bans` came from, once a fetch has succeeded for it. */
	loaded_cord_id: Uuid | null = $state.raw(null);
	/** The bans, newest first. */
	bans: Array<CordBanJson> = $state.raw([]);

	/** The bans being lifted, through the reload after, each with its call's token. */
	readonly #unbanning: SvelteMap<Uuid, symbol> = new SvelteMap();

	constructor(options: CordsStateOptions) {
		this.#api = options.api;
	}

	/**
	 * Load the bans of `cord_id`, forgetting another cord's. A failure is on
	 * `list`, and leaves the bans already held. Untracked, so a page may call it
	 * from an `$effect`.
	 */
	async fetch(cord_id: Uuid): Promise<void> {
		untrack(() => {
			if (this.cord_id !== cord_id) {
				this.bans = [];
				this.loaded_cord_id = null;
				this.unban.reset();
				this.#unbanning.clear();
			}
			this.cord_id = cord_id;
		});
		await this.list.run(async (signal) => {
			const { bans } = await this.#api.cord_ban_list({ cord_id }, { signal });
			if (signal.aborted || this.cord_id !== cord_id) return;
			this.bans = bans;
			this.loaded_cord_id = cord_id;
		});
	}

	/** Whether lifting the ban on `actor_id` is running, through the reload after it. */
	unbanning(actor_id: Uuid): boolean {
		return this.#unbanning.has(actor_id);
	}

	/**
	 * Lift the ban on `actor_id`, then reload the list, after a failure too. Does
	 * nothing before the first `fetch`, or while lifting it is already running.
	 *
	 * @returns `true` when the ban is gone, by this call or before it. A failure's
	 * error is on `unban`, which a `fetch` of another cord clears. Such a fetch
	 * before the server answers makes this `false`, though the ban may be lifted.
	 */
	async lift(actor_id: Uuid): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id || this.#unbanning.has(actor_id)) return false;
		const token = Symbol('unban');
		this.#unbanning.set(actor_id, token);
		try {
			const result = await this.unban.run(actor_id, () =>
				this.#api.cord_ban_delete({ cord_id, actor_id })
			);
			if (this.cord_id === cord_id) await this.fetch(cord_id);
			return result !== undefined;
		} finally {
			if (this.#unbanning.get(actor_id) === token) this.#unbanning.delete(actor_id);
		}
	}
}
