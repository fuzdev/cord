/**
 * Reactive state for one cord's former members, for its owners and
 * stewards: the list, and banning one, so leaving first doesn't keep someone
 * out of a ban's reach.
 *
 * `fetch` reads no reactive state trackably, so a page may call it from an
 * `$effect`. A response for a cord the state has since moved off is
 * dropped, and a ban's follow-up reload is skipped once the state has moved
 * to another cord.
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
import type { CordFormerMemberJson, CordMemberBanOutput } from '../cord_action_specs.ts';
import { to_cord_error_message } from './cord_errors.ts';
import type { CordsStateOptions } from './cords_state.svelte.ts';

/** One cord's former members, and banning them. */
export class CordFormerMembersState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly list: AsyncSlot = new AsyncSlot({ map_error: to_cord_error_message });
	/** Bans, by the former member's actor id. */
	readonly ban: KeyedAsyncSlot<Uuid, CordMemberBanOutput> = new KeyedAsyncSlot({
		map_error: to_cord_error_message
	});

	/** The cord whose former members are loaded, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The cord `former_members` came from, once a fetch has succeeded for it. */
	loaded_cord_id: Uuid | null = $state.raw(null);
	/** The former members, the most recent leaver first. */
	former_members: Array<CordFormerMemberJson> = $state.raw([]);

	// the former members being banned, through the reload after, each with its call's token
	readonly #banning: SvelteMap<Uuid, symbol> = new SvelteMap();

	constructor(options: CordsStateOptions) {
		this.#api = options.api;
	}

	/** Load the former members of `cord_id`, forgetting another cord's. */
	async fetch(cord_id: Uuid): Promise<void> {
		untrack(() => {
			if (this.cord_id !== cord_id) {
				this.former_members = [];
				this.loaded_cord_id = null;
				this.ban.reset();
				this.#banning.clear();
			}
			this.cord_id = cord_id;
		});
		await this.list.run(async (signal) => {
			const { former_members } = await this.#api.cord_former_member_list({ cord_id }, { signal });
			if (signal.aborted || this.cord_id !== cord_id) return;
			this.former_members = former_members;
			this.loaded_cord_id = cord_id;
		});
	}

	/** Whether banning `actor_id` is running, through the reload after it. */
	banning(actor_id: Uuid): boolean {
		return this.#banning.has(actor_id);
	}

	/**
	 * Ban the former member `actor_id`, then reload the list, which no longer
	 * shows them. Does nothing while banning them is already running.
	 *
	 * @returns whether the ban succeeded (the error is on `ban`)
	 */
	async ban_former_member(actor_id: Uuid): Promise<boolean> {
		const cord_id = this.cord_id;
		if (!cord_id || this.#banning.has(actor_id)) return false;
		const token = Symbol('ban');
		this.#banning.set(actor_id, token);
		try {
			const result = await this.ban.run(actor_id, () =>
				this.#api.cord_member_ban({ cord_id, actor_id })
			);
			if (this.cord_id === cord_id) await this.fetch(cord_id);
			return result !== undefined;
		} finally {
			if (this.#banning.get(actor_id) === token) this.#banning.delete(actor_id);
		}
	}
}
