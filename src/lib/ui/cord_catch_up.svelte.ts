/**
 * Reading what a view could have missed, and when: the part a forum's thread
 * list and an open thread share (`cord_forum_threads_state.svelte.ts`,
 * `cord_forum_thread_state.svelte.ts`), over a `read` each gives.
 *
 * A push reaches a view only while its cord is subscribed on the socket's
 * current connection, so a new subscription (`set_subscribed`, the token
 * `CordSubscriptionsState.subscribed_since` gives) is followed by a read,
 * unless one made after it was answered already covers it (`covered`, for
 * the view's own load). The page coming back into view reads too
 * (`set_visible`), as does the view asking (`run`).
 *
 * One read runs at a time: asked while one runs, it reads once more after
 * that one ends. A read that fails is tried again on a backoff
 * (`CORD_CATCH_UP_RETRY_DELAY` up to `CORD_CATCH_UP_RETRY_DELAY_MAX`), its
 * failure staying on `slot` until a read succeeds, so its words don't come
 * and go with each try. A failure that says there's nothing left to read for
 * (`stops`, a space gone) ends it: nothing reads again until `resume`.
 *
 * @module
 */

import { untrack } from 'svelte';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';

/** How long after a failed read it's tried again, at first, in milliseconds. */
export const CORD_CATCH_UP_RETRY_DELAY = 2_000;

/** The longest wait between tries of a read that keeps failing, in milliseconds. */
export const CORD_CATCH_UP_RETRY_DELAY_MAX = 60_000;

/** The timers a retry waits on. */
export interface CordCatchUpTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

/** The global timers. */
export const default_cord_catch_up_timers: CordCatchUpTimers = {
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/** What a `CordCatchUp` needs. */
export interface CordCatchUpOptions {
	/** Reads everything missed, page by page, merging as it goes; `signal` aborts as the view moves off. */
	read: (signal: AbortSignal) => Promise<void>;
	/** Whether the view has loaded; until then nothing is read, its load covering it. */
	is_ready: () => boolean;
	/** Whether a failure ends the reads for good. */
	stops: (error: unknown) => boolean;
	/** Called with the failure that ended them. */
	on_stopped?: (error: unknown) => void;
	timers?: CordCatchUpTimers;
}

/** When a view reads what it could have missed. See the module doc. */
export class CordCatchUp {
	readonly #options: CordCatchUpOptions;
	readonly #timers: CordCatchUpTimers;

	/** The read: its failure stays until one succeeds. */
	readonly slot: AsyncSlot = new AsyncSlot({ preserve_error_on_retry: true });

	/** Bumped by `reset`, so a read for what the view has moved off stops. */
	#epoch = 0;
	/** The token of the cord's subscription on the current connection, else `null`. */
	#since: number | null = null;
	/** The subscription token what's held is caught up to. */
	#covered_since: number | null = null;
	/** The subscription token the running read reads for. */
	#reading_since: number | null = null;
	#visible: boolean | null = null;
	#stopped = false;
	#promise: Promise<void> | null = null;
	#again = false;
	#retry_timer: unknown = null;
	#retry_delay = CORD_CATCH_UP_RETRY_DELAY;

	constructor(options: CordCatchUpOptions) {
		this.#options = options;
		this.#timers = options.timers ?? default_cord_catch_up_timers;
	}

	/** The token of the current subscription, for `covered`. */
	get since(): number | null {
		return this.#since;
	}

	/** Whether a failed read waits out its backoff before it's tried again. */
	get retrying(): boolean {
		return this.#retry_timer !== null;
	}

	/**
	 * The view has loaded, by a read begun under the subscription `since`: it
	 * covers that one, and a later one is read for now. It starts the reads
	 * again after a stop, since the load found something to read.
	 */
	covered(since: number | null): void {
		this.#stopped = false;
		if (since !== null && since === this.#since) this.#covered_since = since;
		this.#follow_subscription();
	}

	/** Say whether the cord is subscribed on the current connection, by its token. Untracked. */
	set_subscribed(since: number | null): void {
		untrack(() => {
			this.#since = since;
			this.#follow_subscription();
		});
	}

	/** Say whether the page is visible: coming back into view reads. Untracked. */
	set_visible(visible: boolean): void {
		untrack(() => {
			const was = this.#visible;
			this.#visible = visible;
			if (visible && was === false) void this.run();
		});
	}

	#follow_subscription(): void {
		const since = this.#since;
		if (since === null || since === this.#covered_since) return;
		if (this.#promise && since === this.#reading_since) return;
		void this.run();
	}

	/**
	 * Read what was missed, or once more after the read on its way. Does
	 * nothing before the view has loaded, or once stopped.
	 *
	 * @returns resolves once no read is running; never rejects
	 */
	run(): Promise<void> {
		if (this.#stopped || !this.#options.is_ready()) return Promise.resolve();
		if (this.#promise) {
			this.#again = true;
			return this.#promise;
		}
		this.#clear_retry();
		const promise = this.#read_all(this.#epoch);
		this.#promise = promise;
		return promise;
	}

	async #read_all(epoch: number): Promise<void> {
		do {
			this.#again = false;
			const since = this.#since;
			this.#reading_since = since;
			await this.slot.run((signal) => this.#options.read(signal));
			if (epoch !== this.#epoch) return;
			if (this.slot.status === 'success') {
				if (since !== null) this.#covered_since = since;
			} else if (this.#options.stops(this.slot.error_data)) {
				this.#stopped = true;
				break;
			}
		} while (this.#again);
		this.#promise = null;
		this.#reading_since = null;
		if (this.#stopped) {
			this.#options.on_stopped?.(this.slot.error_data);
		} else if (this.slot.status === 'success') {
			this.#retry_delay = CORD_CATCH_UP_RETRY_DELAY;
		} else {
			const delay = this.#retry_delay;
			this.#retry_delay = Math.min(delay * 2, CORD_CATCH_UP_RETRY_DELAY_MAX);
			this.#retry_timer = this.#timers.set_timeout(() => {
				this.#retry_timer = null;
				void this.run();
			}, delay);
		}
	}

	/** Read nothing more until `resume`, as when the view learns another way that its space is gone. */
	stop(): void {
		this.#stopped = true;
		this.#clear_retry();
	}

	/** Read again after a stop, once the view has found there's something to read after all. Untracked. */
	resume(): void {
		untrack(() => {
			if (!this.#stopped) return;
			this.#stopped = false;
			void this.run();
		});
	}

	/** Forget what the view has moved off: abort a read, and let go of a stop and a retry. */
	reset(): void {
		this.#epoch++;
		this.slot.reset();
		this.#promise = null;
		this.#again = false;
		this.#stopped = false;
		this.#covered_since = null;
		this.#reading_since = null;
		this.#clear_retry();
		this.#retry_delay = CORD_CATCH_UP_RETRY_DELAY;
	}

	#clear_retry(): void {
		if (this.#retry_timer !== null) this.#timers.clear_timeout(this.#retry_timer);
		this.#retry_timer = null;
	}
}
