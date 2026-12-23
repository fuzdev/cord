/**
 * Reading what a view could have missed, and when: the part an open chat
 * space, a forum's thread list, and an open thread share
 * (`cord_chat_state.svelte.ts`, `cord_forum_threads_state.svelte.ts`,
 * `cord_forum_thread_state.svelte.ts`), over a `read` each gives.
 *
 * A push reaches a view only while its cord is subscribed on the socket's
 * current connection, so a new subscription (`set_subscribed`, the token
 * `CordSubscriptionsState.subscribed_since` gives) is followed by a read,
 * unless one made after it was answered already covers it (`covered`, for
 * the view's own load). The page coming back into view reads too, for a view
 * that says so (`set_visible`), as does the view asking (`run`). Each read is
 * told whether pushes may have been missed since what's held was read
 * (`missed_since`), or it was only asked for.
 *
 * One read runs at a time: asked while one runs, it reads once more after
 * that one ends. A read that fails is tried again on a backoff
 * (`CordBackoff`), its failure staying on `slot` until a read succeeds, so
 * its words don't come and go with each try. Being asked while the read that
 * failed ran doesn't cut the wait short, but a newer subscription does; a
 * view that asks on a push checks `retrying` first. A failure that says
 * there's nothing left to read for (`stops`, a space gone) ends it: nothing
 * reads again until `resume`, whose read counts as after missed pushes, since
 * what's written in a space closed to the reader isn't pushed to them.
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

/**
 * The wait between tries of something that keeps failing:
 * `CORD_CATCH_UP_RETRY_DELAY` at first, twice as long each time, up to
 * `CORD_CATCH_UP_RETRY_DELAY_MAX`, until `reset`.
 */
export class CordBackoff {
	readonly #timers: CordCatchUpTimers;
	#timer: unknown = null;
	#delay = CORD_CATCH_UP_RETRY_DELAY;

	constructor(timers: CordCatchUpTimers = default_cord_catch_up_timers) {
		this.#timers = timers;
	}

	/** Whether a try waits. */
	get waiting(): boolean {
		return this.#timer !== null;
	}

	/** Call `retry` once the wait ends, in place of any try waiting; the next wait is longer. */
	wait(retry: () => void): void {
		this.cancel();
		const delay = this.#delay;
		this.#delay = Math.min(delay * 2, CORD_CATCH_UP_RETRY_DELAY_MAX);
		this.#timer = this.#timers.set_timeout(() => {
			this.#timer = null;
			retry();
		}, delay);
	}

	/** Drop the try waiting, if any; the next wait is as long as it would have been. */
	cancel(): void {
		if (this.#timer !== null) this.#timers.clear_timeout(this.#timer);
		this.#timer = null;
	}

	/** Drop the try waiting, and start over at the first wait, as after a success. */
	reset(): void {
		this.cancel();
		this.#delay = CORD_CATCH_UP_RETRY_DELAY;
	}
}

/** What a `CordCatchUp` needs. */
export interface CordCatchUpOptions {
	/**
	 * Reads everything missed, page by page, merging as it goes; `signal`
	 * aborts as the view closes or starts over. `missed_since` is the current
	 * subscription's token when what's held was read before it, so pushes may
	 * have been missed, and `null` when the read was only asked for.
	 */
	read: (signal: AbortSignal, missed_since: number | null) => Promise<void>;
	/** Whether the view has loaded; until then nothing is read, its load covering it. */
	is_ready: () => boolean;
	/** Whether a failure ends the reads for good. */
	stops: (error: unknown) => boolean;
	/** Called with a read's failure that `stops` accepts, also when that read was still running as `stop` was called. */
	on_stopped?: (error: unknown) => void;
	timers?: CordCatchUpTimers;
}

/** When a view reads what it could have missed. See the module doc. */
export class CordCatchUp {
	readonly #options: CordCatchUpOptions;
	readonly #backoff: CordBackoff;

	/** The read: its failure stays until one succeeds. */
	readonly slot: AsyncSlot = new AsyncSlot({ preserve_error_on_retry: true });

	/** Bumped by `reset`, so a read begun before it stops. */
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

	constructor(options: CordCatchUpOptions) {
		this.#options = options;
		this.#backoff = new CordBackoff(options.timers);
	}

	/** The token of the current subscription, for `covered`. */
	get since(): number | null {
		return this.#since;
	}

	/** Whether a failed read waits out its backoff before it's tried again. */
	get retrying(): boolean {
		return this.#backoff.waiting;
	}

	/** Whether the reads have ended, until `resume` or `covered`. */
	get stopped(): boolean {
		return this.#stopped;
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
		this.#backoff.cancel();
		const promise = this.#read_all(this.#epoch);
		this.#promise = promise;
		return promise;
	}

	async #read_all(epoch: number): Promise<void> {
		let newer: boolean;
		let ended = false;
		do {
			this.#again = false;
			const since = this.#since;
			this.#reading_since = since;
			const missed_since = since === this.#covered_since ? null : since;
			await this.slot.run((signal) => this.#options.read(signal, missed_since));
			if (epoch !== this.#epoch) return;
			if (this.slot.status === 'success') {
				if (since !== null && since === this.#reading_since) this.#covered_since = since;
			} else if (this.#options.stops(this.slot.error_data)) {
				this.stop();
				ended = true;
				break;
			}
			newer = this.#since !== null && this.#since !== since;
		} while (this.#again && (this.slot.status === 'success' || newer));
		this.#promise = null;
		this.#reading_since = null;
		if (this.#stopped) {
			if (ended) this.#options.on_stopped?.(this.slot.error_data);
		} else if (this.slot.status === 'success') {
			this.#backoff.reset();
		} else {
			this.#backoff.wait(() => void this.run());
		}
	}

	/** Read nothing more until `resume`, as when the view learns another way that its space is gone. */
	stop(): void {
		this.#stopped = true;
		this.#again = false;
		this.#covered_since = null;
		this.#reading_since = null;
		this.#backoff.cancel();
	}

	/** Read again after a stop, once the view has found there's something to read after all. Untracked. */
	resume(): void {
		untrack(() => {
			if (!this.#stopped) return;
			this.#stopped = false;
			void this.run();
		});
	}

	/** Start over, as the view closes or loads afresh: abort a read, let go of a stop and a retry. */
	reset(): void {
		this.#epoch++;
		this.slot.reset();
		this.#promise = null;
		this.#again = false;
		this.#stopped = false;
		this.#covered_since = null;
		this.#reading_since = null;
		this.#backoff.reset();
	}
}
