/**
 * Which of a page's items are marked, and until when. A page marks items
 * that a reader may have to look for: those that have just taken their place
 * (a thread's replies, a list's threads), and a thread's unread posts; each
 * mark stands until its item has been in view for `CORD_MARK_DURATION` while
 * the page is visible, then fades. The clock starts on being seen, not on
 * being marked, and starts over if the item leaves the view, or the page
 * does, before it's up.
 * A mark whose reason has gone fades at once (`fade`).
 *
 * It knows nothing of why an item is marked or how a mark looks:
 * `CordMark.svelte` draws one, and says whether it's in view.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';

/** How long a marked item is in view before its mark fades, in milliseconds. */
export const CORD_MARK_DURATION = 4_000;

/** The timers the marks' clocks wait on. */
export interface CordMarksTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

const default_timers: CordMarksTimers = {
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/** A mark: standing, or faded, once its item was seen or by `CordMarks.fade`. */
export type CordMarkStatus = 'standing' | 'faded';

/** A page's marks, by the key of the item marked. See the module doc. */
export class CordMarks {
	readonly #timers: CordMarksTimers;

	readonly #marks: SvelteMap<string, CordMarkStatus> = new SvelteMap();
	readonly #in_view: Set<string> = new Set();
	/** The clocks of the marks being seen. */
	readonly #clocks: Map<string, unknown> = new Map();
	#visible = false;

	constructor(options: { timers?: CordMarksTimers } = {}) {
		this.#timers = options.timers ?? default_timers;
	}

	/** The item's mark, `undefined` for one never marked. */
	status(key: string): CordMarkStatus | undefined {
		return this.#marks.get(key);
	}

	/** Mark items, one marked already starting over. Untracked. */
	mark(keys: Iterable<string>): void {
		untrack(() => {
			for (const key of keys) {
				this.#stop_clock(key);
				this.#marks.set(key, 'standing');
				this.#start_clock(key);
			}
		});
	}

	/** Fade items' standing marks now, seen or not, as when what they say stops being so. Untracked. */
	fade(keys: Iterable<string>): void {
		untrack(() => {
			for (const key of keys) {
				if (this.#marks.get(key) !== 'standing') continue;
				this.#stop_clock(key);
				this.#in_view.delete(key);
				this.#marks.set(key, 'faded');
			}
		});
	}

	/** Say whether a marked item is in view. Untracked. */
	set_in_view(key: string, in_view: boolean): void {
		untrack(() => {
			if (in_view) {
				this.#in_view.add(key);
				this.#start_clock(key);
			} else {
				this.#in_view.delete(key);
				this.#stop_clock(key);
			}
		});
	}

	/** Say whether the page is visible. It counts as hidden until this says otherwise. Untracked. */
	set_visible(visible: boolean): void {
		untrack(() => {
			this.#visible = visible;
			for (const key of this.#in_view) {
				if (visible) this.#start_clock(key);
				else this.#stop_clock(key);
			}
		});
	}

	/** Forget every mark, stopping the clocks, as when the page closes. Untracked. */
	reset(): void {
		untrack(() => {
			for (const key of [...this.#clocks.keys()]) this.#stop_clock(key);
			this.#in_view.clear();
			this.#marks.clear();
		});
	}

	#start_clock(key: string): void {
		if (!this.#visible || !this.#in_view.has(key) || this.#clocks.has(key)) return;
		if (this.#marks.get(key) !== 'standing') return;
		const clock = this.#timers.set_timeout(() => {
			this.#clocks.delete(key);
			// no one watches a faded item, so one marked again is seen afresh
			this.#in_view.delete(key);
			this.#marks.set(key, 'faded');
		}, CORD_MARK_DURATION);
		this.#clocks.set(key, clock);
	}

	#stop_clock(key: string): void {
		if (!this.#clocks.has(key)) return;
		this.#timers.clear_timeout(this.#clocks.get(key));
		this.#clocks.delete(key);
	}
}
