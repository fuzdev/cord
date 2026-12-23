/**
 * When a kind's read state loads what each cord has left to read: the part
 * `CordChatReadState` and `CordForumReadState` share, over a `load` and an
 * `apply` each gives. What's counted, and how what's read is marked, is each
 * kind's own.
 *
 * It follows three things (`sync`, which the state's effect calls): the cords
 * the rail holds (`get_cord_ids`; one that leaves is forgotten, and told,
 * `on_dropped`), each cord's subscription on the socket's current connection
 * (`get_subscribed`, the subscriptions' tokens), and whether the page is
 * visible. A cord loads each time its subscription is answered, on every
 * connection, so a reconnect catches up on what it missed while pushes
 * couldn't reach it. Every cord whose subscription has been answered loads
 * again when the page comes back into view, since another tab or device may
 * have read meanwhile and no push says so.
 *
 * One load per cord runs at a time (`load`). One that fails is tried again on a
 * backoff (`CordBackoff`), since nothing else would bring what was missed at a
 * reconnect. A new subscription doesn't wait for that try, nor does the page
 * coming back into view, unless it came back while the failed load still ran. A
 * refusal saying the reader is out of the cord isn't tried again.
 *
 * A load's answer can be older than a push that came while it was on its way,
 * so what's pushed meanwhile is kept (`hear`) and handed to `apply` with the
 * answer, to be taken again over it.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { CordBackoff, type CordCatchUpTimers } from './cord_catch_up.svelte.ts';
import { is_cord_space_gone } from './cord_errors.ts';
import type { CordVisibility } from './cord_page_visibility.svelte.ts';

/** What a kind's read state follows, which its loader reads. */
export interface CordUnreadSources {
	/** The cords to load: the rail's. Read in the state's effect, so reactive. */
	get_cord_ids: () => ReadonlyArray<Uuid>;
	/** Each cord's subscription token (`CordSubscriptionsState.subscribed`). Reactive. */
	get_subscribed: () => ReadonlyMap<Uuid, number>;
	/** Whether the page is visible; coming back into view loads again (the module doc). Reactive. */
	visibility: CordVisibility;
	/** Where a failed load goes; `null` or omitted, nowhere. */
	log?: Logger | null;
	/** What a failed load's retry waits on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** What a `CordUnreadLoader` needs: `TOutput` a load's answer, `THeard` a push's params. */
export interface CordUnreadLoaderOptions<TOutput, THeard> extends CordUnreadSources {
	/** What the log calls it. */
	name: string;
	load: (cord_id: Uuid) => Promise<TOutput>;
	/**
	 * Take an answer, and over it what was pushed while it was on its way.
	 *
	 * @returns whether to load once more, for what the two can't settle
	 */
	apply: (cord_id: Uuid, output: TOutput, heard: ReadonlyArray<THeard>) => boolean;
	/** Forget the cords that left the rail. */
	on_dropped: (cord_ids: ReadonlySet<Uuid>) => void;
}

/** A cord loaded for, and the pushes heard while a load is on its way. */
interface CordUnreadCord<THeard> {
	/** The newest subscription token synced, `null` before one. */
	token: number | null;
	loading: boolean;
	/** Asked to load while one was on its way: load once more after it. */
	again: boolean;
	heard: Array<THeard>;
	/** What a failed load waits out before it's tried again. */
	backoff: CordBackoff;
}

/** When what each cord has left to read loads. See the module doc. */
export class CordUnreadLoader<TOutput, THeard> {
	readonly #options: CordUnreadLoaderOptions<TOutput, THeard>;
	readonly #cords: Map<Uuid, CordUnreadCord<THeard>> = new Map();
	#visible = false;

	constructor(options: CordUnreadLoaderOptions<TOutput, THeard>) {
		this.#options = options;
	}

	/** Whether the rail holds `cord_id`, as last synced. */
	has(cord_id: Uuid): boolean {
		return this.#cords.has(cord_id);
	}

	/** Whether a load for `cord_id` is on its way. */
	loading(cord_id: Uuid): boolean {
		return this.#cords.get(cord_id)?.loading ?? false;
	}

	/**
	 * Read the rail's cords, their subscriptions, and the page's visibility,
	 * the only reads tracked, and load whatever they call for.
	 */
	sync(): void {
		const cord_ids = this.#options.get_cord_ids();
		const subscribed = this.#options.get_subscribed();
		const { visible } = this.#options.visibility;
		untrack(() => {
			const wanted = new Set(cord_ids);
			const dropped = new Set([...this.#cords.keys()].filter((id) => !wanted.has(id)));
			for (const cord_id of dropped) {
				this.#cords.get(cord_id)?.backoff.cancel();
				this.#cords.delete(cord_id);
			}
			if (dropped.size) this.#options.on_dropped(dropped);
			const shown = visible && !this.#visible;
			this.#visible = visible;
			for (const cord_id of wanted) {
				const cord = this.#cord(cord_id);
				const token = subscribed.get(cord_id) ?? null;
				if (token !== null && token !== cord.token) {
					cord.token = token;
					this.load(cord_id, true);
				} else if (shown && cord.token !== null) {
					// another tab or device may have read while this one was hidden
					this.load(cord_id, true);
				}
			}
		});
	}

	/**
	 * Forget every cord without calling `on_dropped`, dropping any answer on its
	 * way, and load afresh. It reads trackably, as `sync` does.
	 */
	reset(): void {
		for (const cord of this.#cords.values()) cord.backoff.cancel();
		this.#cords.clear();
		this.sync();
	}

	/**
	 * Keep a push for the load on its way, if any.
	 *
	 * @returns whether the rail holds its cord
	 */
	hear(cord_id: Uuid, params: THeard): boolean {
		const cord = this.#cords.get(cord_id);
		if (cord?.loading) cord.heard.push(params);
		return !!cord;
	}

	/**
	 * Load for `cord_id`, subscribed or not; a cord the rail doesn't hold is left
	 * alone. While a load is on its way, it loads once more after that one
	 * succeeds; if that one fails, its retry, if any, serves instead. While a
	 * failed load waits out its backoff, only `at_once` loads sooner.
	 */
	load(cord_id: Uuid, at_once = false): void {
		const cord = this.#cords.get(cord_id);
		if (!cord) return;
		if (cord.loading) {
			cord.again = true;
			return;
		}
		if (cord.backoff.waiting && !at_once) return;
		cord.backoff.cancel();
		cord.loading = true;
		void this.#load_all(cord_id, cord);
	}

	async #load_all(cord_id: Uuid, cord: CordUnreadCord<THeard>): Promise<void> {
		const { load, apply, log, name } = this.#options;
		do {
			cord.again = false;
			cord.heard = [];
			const { token } = cord;
			let output: TOutput;
			try {
				output = await load(cord_id);
			} catch (error) {
				// a reset or the rail has let the cord go
				if (this.#cords.get(cord_id) !== cord) return;
				log?.warn(`[${name}] loading what's unread failed:`, error);
				// a connection since the failed one loads now
				if (cord.token !== token) {
					cord.again = true;
					continue;
				}
				if (!is_cord_space_gone(error)) cord.backoff.wait(() => this.load(cord_id));
				break;
			}
			if (this.#cords.get(cord_id) !== cord) return;
			cord.backoff.reset();
			if (apply(cord_id, output, cord.heard)) cord.again = true;
		} while (cord.again);
		cord.loading = false;
		cord.heard = [];
	}

	#cord(cord_id: Uuid): CordUnreadCord<THeard> {
		let cord = this.#cords.get(cord_id);
		if (!cord) {
			cord = {
				token: null,
				loading: false,
				again: false,
				heard: [],
				backoff: new CordBackoff(this.#options.timers)
			};
			this.#cords.set(cord_id, cord);
		}
		return cord;
	}
}
