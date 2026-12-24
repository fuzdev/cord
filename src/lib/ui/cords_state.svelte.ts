/**
 * Reactive state for cords: the signed-in account's cord list with the
 * create form behind it, one cord, and the instance admins' ops list.
 *
 * Each class holds `AsyncSlot`s from fuz_app, one per operation, and calls
 * the throwing RPC proxy (`CordRpc.api`). A slot keeps its failure as fuz_app's
 * `RequestError`, which a page words through `use_format_cord_error`
 * (`ui/cord_errors.ts`).
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import type {
	CordAdminJson,
	CordApprovalSetOutput,
	CordCreateOutput,
	CordJson,
	CordUpdateOutput
} from '../cord_action_specs.ts';

/** Options shared by the cord state classes. */
export interface CordsStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
}

/** The signed-in account's cords, and creating one. */
export class CordsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	/** Keeps its error through a retry, so a retry control stays mounted. */
	readonly load: AsyncSlot = new AsyncSlot({ preserve_error_on_retry: true });
	readonly create: AsyncSlot<CordCreateOutput> = new AsyncSlot();

	/**
	 * The caller's cords, by when they were given their role there, oldest first,
	 * so a role change moves a cord to the end at the next fetch.
	 */
	cords: Array<CordJson> = $state.raw([]);
	/**
	 * Whether `cords` is a loaded list: set by a fetch that succeeds and
	 * cleared by `reset`, so a refresh in flight or failed keeps the list up.
	 */
	loaded: boolean = $state.raw(false);

	constructor(options: CordsStateOptions) {
		this.#api = options.api;
	}

	/** Load the caller's cords. */
	async fetch(): Promise<void> {
		await this.load.run(async (signal) => {
			const { cords } = await this.#api.cord_find({}, { signal });
			// a superseded fetch, or one a reset cut off, keeps out
			if (signal.aborted) return;
			this.cords = cords;
			this.loaded = true;
		});
	}

	/** Forget the loaded cords, as when the account signs out. */
	reset(): void {
		this.load.reset();
		this.create.reset();
		this.cords = [];
		this.loaded = false;
	}

	/**
	 * Create a cord and add it to the end of the list, where the newest
	 * membership goes, unless a read lists it already.
	 *
	 * @returns the new cord, or `undefined` when creation failed (the error is on
	 * `create`), or when a `reset` or a later create came before the answer, with
	 * no error though the cord may exist
	 */
	async create_cord(name: string): Promise<CordJson | undefined> {
		const result = await this.create.run(() => this.#api.cord_create({ name }));
		if (result === undefined) return undefined;
		// a read since the create may list it already, as a copy no older than this one
		if (!this.cords.some((c) => c.id === result.cord.id)) {
			this.cords = [...this.cords, result.cord];
		}
		// a refresh in flight may have read the list before this cord existed
		if (this.load.loading) void this.fetch();
		return result.cord;
	}

	/**
	 * Replace the loaded cord with its id; a cord the list doesn't hold is
	 * left for the next fetch.
	 */
	put_cord(cord: CordJson): void {
		const index = this.cords.findIndex((c) => c.id === cord.id);
		if (index === -1) return;
		this.cords = this.cords.map((c, i) => (i === index ? cord : c));
	}

	/**
	 * Drop the cord `cord_id` from the list, as after leaving it; a no-op,
	 * without reassigning the list, when the list doesn't hold it.
	 */
	remove_cord(cord_id: Uuid): void {
		if (!this.cords.some((c) => c.id === cord_id)) return;
		this.cords = this.cords.filter((c) => c.id !== cord_id);
	}
}

/**
 * Svelte context for the signed-in account's one `CordsState`, which the root
 * layout provides, resets whenever the account changes, and fetches when one
 * signs in.
 */
export const cords_state_context = create_context<CordsState>();

export interface CordStateOptions extends CordsStateOptions {
	/**
	 * Called with a renamed cord the server answers while `CordState.cord` isn't
	 * that cord, because a `fetch` moved to another or cleared it, so a list kept
	 * elsewhere (the rail's) still learns the new name. For the cord still shown,
	 * read `cord` instead.
	 */
	on_renamed?: (cord: CordJson) => void;
}

/**
 * One cord, as its pages show it, renaming it, and turning its approval on
 * or off.
 *
 * **Kept fresh.** Another tab's or person's change to the cord's approval
 * switch or the viewer's role reaches an open page through `reload`, which the
 * cord layout calls on each `cord_spaces_changed`, and on each new subscription
 * after the first, which may have missed one. A rename pushes nothing, so
 * another's shows only at the next `reload` or `fetch`. A write of this tab's
 * own answered meanwhile supersedes a reload on its way, which may have read the
 * cord before it.
 */
export class CordState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #on_renamed: ((cord: CordJson) => void) | undefined;

	readonly load: AsyncSlot = new AsyncSlot();
	readonly rename: AsyncSlot<CordUpdateOutput> = new AsyncSlot();
	/** Turning the cord's approval on or off. */
	readonly approval: AsyncSlot<CordApprovalSetOutput> = new AsyncSlot();
	/** A quiet read again of the cord shown (`reload`); nothing shows its failure. */
	readonly reloading: AsyncSlot = new AsyncSlot();

	/** The cord the last fetch asked for, or `null` before the first. */
	cord_id: Uuid | null = $state.raw(null);
	/** The cord, `null` while it isn't loaded: from the start of each `fetch`, and after one that fails. */
	cord: CordJson | null = $state.raw(null);

	constructor(options: CordStateOptions) {
		this.#api = options.api;
		this.#on_renamed = options.on_renamed;
	}

	/**
	 * Load the cord `cord_id`, clearing any cord shown before. Moving to
	 * another cord also resets `rename` and `approval`, running or done, so
	 * neither's result or error shows on the new one.
	 */
	async fetch(cord_id: Uuid): Promise<void> {
		// untracked: an effect calling this must not depend on the `cord_id` it writes
		untrack(() => {
			if (this.cord_id !== cord_id) {
				this.rename.reset();
				this.approval.reset();
			}
			this.reloading.abort();
			this.cord_id = cord_id;
			this.cord = null;
		});
		await this.load.run(async (signal) => {
			const { cord } = await this.#api.cord_get({ cord_id }, { signal });
			// a superseded fetch (another cord's, or an older one) keeps out
			if (signal.aborted) return;
			this.cord = cord;
		});
	}

	/**
	 * Rename the loaded cord.
	 *
	 * @returns whether the rename succeeded (the error is on `rename`). It can be
	 * `false` with no error: no cord was loaded, so nothing was sent, or a move to
	 * another cord or a later rename came before the answer, though this one may
	 * have landed.
	 */
	async rename_cord(name: string): Promise<boolean> {
		const cord = this.cord;
		if (!cord) return false;
		const result = await this.rename.run(async () => {
			const output = await this.#api.cord_update({ cord_id: cord.id, name });
			// a result for the cord still shown reaches lists through its
			// `cord` (and an older one the slot drops must not overwrite a newer
			// one there); once the state has moved on, nothing else carries it
			if (this.cord?.id !== cord.id) this.#on_renamed?.(output.cord);
			return output;
		});
		if (result === undefined) return false;
		this.reloading.abort();
		this.cord = result.cord;
		return true;
	}

	/**
	 * Turn the loaded cord's approval on or off, as one of its owners.
	 *
	 * @returns whether the change succeeded (the error is on `approval`). It can be
	 * `false` with no error: no cord was loaded, so nothing was sent, or a `fetch`
	 * or a later change came before the answer, though this one may have landed.
	 */
	async set_approval(approval_required: boolean): Promise<boolean> {
		const cord = this.cord;
		if (!cord) return false;
		const result = await this.approval.run(() =>
			this.#api.cord_approval_set({ cord_id: cord.id, approval_required })
		);
		if (result === undefined || this.cord?.id !== cord.id) return false;
		this.reloading.abort();
		this.cord = result.cord;
		return true;
	}

	/**
	 * Read the cord `cord_id` again quietly, when it's the one shown: the
	 * cord stays shown while the read is on its way, and a failure changes
	 * nothing. Does nothing while a load is on its way. A newer reload
	 * supersedes an older one. Reads nothing trackably, so an `$effect` or a
	 * push's handler may call it.
	 */
	async reload(cord_id: Uuid): Promise<void> {
		const shown = untrack(() => this.cord?.id === cord_id && !this.load.loading);
		if (!shown) return;
		await this.reloading.run(async (signal) => {
			const { cord } = await this.#api.cord_get({ cord_id }, { signal });
			if (signal.aborted || this.cord?.id !== cord_id) return;
			this.cord = cord;
		});
	}
}

/** Every cord on the instance, for instance admins' operations. */
export class AdminCordsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	readonly load: AsyncSlot = new AsyncSlot();

	/** Every cord, newest first. */
	cords: Array<CordAdminJson> = $state.raw([]);

	constructor(options: CordsStateOptions) {
		this.#api = options.api;
	}

	async fetch(): Promise<void> {
		await this.load.run(async (signal) => {
			const { cords } = await this.#api.cord_admin_find({}, { signal });
			// a superseded fetch keeps out
			if (signal.aborted) return;
			this.cords = cords;
		});
	}
}
