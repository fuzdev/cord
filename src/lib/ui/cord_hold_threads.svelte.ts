/**
 * The titles of the threads a cord's held replies and edits are in, for the
 * waiting page, which names each ("a reply in …"): a hold names its thread
 * by id alone (`CordHoldJson.thread_id`).
 *
 * `ensure` reads a thread once, by its first post (`cord_forum_post_list`,
 * one post, which answers the thread), on a slot keyed by the thread's id;
 * `title` answers its title once read, `null` for a thread with none left
 * (a deleted opening post's) or one the read couldn't find, and `undefined`
 * until then. A thread is read again only after a read that failed. The
 * waiting page builds one for its cord, so nothing outlives the page.
 *
 * `ensure` reads nothing trackably, so a component may call it from an
 * `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import { ERROR_CORD_FORUM_THREAD_NOT_FOUND } from '../cord_action_specs.ts';
import { rpc_error_reason } from './cord_errors.ts';

/** What `CordHoldThreads` needs. */
export interface CordHoldThreadsOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** The cord whose threads these are. */
	cord_id: Uuid;
}

/** The titles of held posts' threads. See the module doc. */
export class CordHoldThreads {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly cord_id: Uuid;

	/** The reads, by the thread's id. */
	readonly read: KeyedAsyncSlot<Uuid> = new KeyedAsyncSlot();

	readonly #titles: SvelteMap<Uuid, string | null> = new SvelteMap();

	constructor(options: CordHoldThreadsOptions) {
		this.#api = options.api;
		this.cord_id = options.cord_id;
	}

	/** The thread's title once read, `null` for none, `undefined` until then. */
	title(thread_id: Uuid): string | null | undefined {
		return this.#titles.get(thread_id);
	}

	/** Read the thread `thread_id` of the space `space_id`, unless it's read or on its way. Untracked. */
	ensure(space_id: Uuid, thread_id: Uuid): void {
		untrack(() => {
			if (
				this.#titles.has(thread_id) ||
				this.read.loading(thread_id) ||
				this.read.succeeded(thread_id)
			) {
				return;
			}
			const { cord_id } = this;
			void this.read.run(thread_id, async (signal) => {
				try {
					const { thread } = await this.#api.cord_forum_post_list(
						{ cord_id, space_id, thread_id, limit: 1 },
						{ signal }
					);
					this.#titles.set(thread_id, thread.title || null);
				} catch (error) {
					if (rpc_error_reason(error) !== ERROR_CORD_FORUM_THREAD_NOT_FOUND) throw error;
					this.#titles.set(thread_id, null);
				}
			});
		});
	}
}
