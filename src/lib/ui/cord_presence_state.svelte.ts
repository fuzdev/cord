/**
 * The signed-in member's roster setting: whether the members of their cords
 * see them online. A flag (`visible`, off until they turn it on) and, per
 * cord, an override that shows or hides them there whatever the flag says;
 * a cord with none follows the flag.
 *
 * The root layout provides the one `CordPresenceState` through
 * `cord_presence_state_context`, forgotten when the account changes and
 * loaded for whoever signs in. The flag and an override are set through one
 * verb, `cord_presence_set`, whose answer is the whole setting.
 *
 * Joining a roster isn't this state's: when a set shows the member in a
 * cord, the server pushes `cord_presence_changed` to their subscribed
 * sockets, and `CordSubscriptionsState` holds the cord there.
 *
 * **Order.** A socket's requests run concurrently, so two sets on their way
 * at once can answer in either order: each answer is kept as it comes, and
 * once the last is answered the setting loads again, to set it right. A load
 * may predate a set that was on its way during any of it, so it's dropped, and
 * asked again once no set is on its way.
 *
 * A set replaced by a later one of the same flag or cord, or cut off by
 * `reset`, answers `false` with no error, its answer dropped, though it may
 * have landed.
 *
 * Every method reads nothing trackably but `override` and `shown_in`, so a
 * component may call the rest from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { CordPresenceJson } from '../cord_action_specs.ts';

/** A cord's override as chosen: shown there, hidden there, or following the flag. */
export type CordPresenceChoice = 'follow' | 'shown' | 'hidden';

/** The override a choice sets: `null` clears it, so the cord follows the flag. */
export const to_cord_presence_override = (choice: CordPresenceChoice): boolean | null =>
	choice === 'follow' ? null : choice === 'shown';

/** The choice an override reads as. */
export const to_cord_presence_choice = (override: boolean | null): CordPresenceChoice =>
	override === null ? 'follow' : override ? 'shown' : 'hidden';

export interface CordPresenceStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
}

/** The signed-in member's roster setting, and changing it. See the module doc. */
export class CordPresenceState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly load: AsyncSlot = new AsyncSlot();
	/** Setting the flag. */
	readonly save: AsyncSlot<CordPresenceJson> = new AsyncSlot();
	/** Setting a cord's override, by cord id. */
	readonly save_cord: KeyedAsyncSlot<Uuid, CordPresenceJson> = new KeyedAsyncSlot();

	/** The flag, or `null` until the setting loads. */
	visible: boolean | null = $state.raw(null);
	/** The overrides, by cord id: shown there (`true`) or hidden there (`false`). */
	cords: ReadonlyMap<Uuid, boolean> = $state.raw(new Map());

	/** Bumped on each reset, so an answer for an earlier account is dropped. */
	#epoch = 0;
	/** Bumped as each set begins, so a load that may predate one is dropped. */
	#writes_begun = 0;
	/** The sets on their way. */
	#writing = 0;
	/** Whether more than one set was on its way at once since the last settled. */
	#overlapped = false;
	/** Whether a load was dropped for a set, to run once the sets settle. */
	#load_owed = false;

	constructor(options: CordPresenceStateOptions) {
		this.#api = options.api;
	}

	get loaded(): boolean {
		return this.visible !== null;
	}

	/** The override in `cord_id`: `true` shown, `false` hidden, `null` following the flag. */
	override(cord_id: Uuid): boolean | null {
		return this.cords.get(cord_id) ?? null;
	}

	/**
	 * Whether the member is shown in `cord_id` by the setting: its override,
	 * else the flag; `null` until the setting loads.
	 */
	shown_in(cord_id: Uuid): boolean | null {
		if (this.visible === null) return null;
		return this.cords.get(cord_id) ?? this.visible;
	}

	/** Forget the setting, as on an account change. Untracked. */
	reset(): void {
		untrack(() => {
			this.#epoch++;
			this.#writes_begun = 0;
			this.#writing = 0;
			this.#overlapped = false;
			this.#load_owed = false;
			this.visible = null;
			this.cords = new Map();
			this.load.reset();
			this.save.reset();
			this.save_cord.reset();
		});
	}

	async fetch(): Promise<void> {
		const epoch = this.#epoch;
		const writes = this.#writes_begun;
		const writing = this.#writing > 0;
		await this.load.run(async (signal) => {
			const setting = await this.#api.cord_presence_get({}, { signal });
			if (signal.aborted || epoch !== this.#epoch) return;
			if (writing || writes !== this.#writes_begun) {
				// a set was on its way meanwhile: its answer holds the setting, or a load follows it
				if (this.#writing > 0) this.#load_owed = true;
				else void this.fetch();
				return;
			}
			this.#apply(setting);
		});
	}

	/**
	 * Turn the flag on or off.
	 *
	 * @returns whether the set succeeded (a failure's error is on `save`)
	 */
	async set_visible(visible: boolean): Promise<boolean> {
		return this.#write(() => this.save.run(() => this.#api.cord_presence_set({ visible })));
	}

	/**
	 * Set or clear the override in `cord_id`: `null` clears it, so the cord
	 * follows the flag.
	 *
	 * @returns whether the set succeeded (a failure's error is on `save_cord`)
	 */
	async set_cord(cord_id: Uuid, visible: boolean | null): Promise<boolean> {
		return this.#write(() =>
			this.save_cord.run(cord_id, () =>
				this.#api.cord_presence_set({ cords: [{ cord_id, visible }] })
			)
		);
	}

	async #write(run: () => Promise<CordPresenceJson | undefined>): Promise<boolean> {
		const epoch = this.#epoch;
		this.#writes_begun++;
		if (++this.#writing > 1) this.#overlapped = true;
		let setting: CordPresenceJson | undefined;
		try {
			setting = await run();
		} finally {
			if (epoch === this.#epoch) {
				if (setting) this.#apply(setting);
				if (--this.#writing === 0 && (this.#overlapped || this.#load_owed)) {
					this.#overlapped = false;
					this.#load_owed = false;
					void this.fetch();
				}
			}
		}
		return setting !== undefined;
	}

	#apply(setting: CordPresenceJson): void {
		this.visible = setting.visible;
		this.cords = new Map(setting.cords.map((c) => [c.cord_id, c.visible]));
	}
}

/** Svelte context for the one `CordPresenceState`, which the root layout provides. */
export const cord_presence_state_context = create_context<CordPresenceState>();
