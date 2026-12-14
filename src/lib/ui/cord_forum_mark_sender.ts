/**
 * Telling the server which forum posts this tab has seen
 * (`cord_forum_read_set`), without a request for each.
 *
 * Posts come into view a few at a time, so what's added waits
 * `CORD_FORUM_MARK_INTERVAL` and goes together: one thread's posts to a call,
 * at most `CORD_FORUM_READ_SEQS_MAX`, one call on its way, the next no sooner
 * than that interval after it's answered. So reading, however fast, spends
 * well under the per-account mutation budget it shares with everything else
 * written.
 *
 * `flush`, as the page hides or closes, sends all that waits at once, since
 * there may be no later. It sends only what hasn't been sent, so hiding
 * again costs nothing.
 *
 * A call that fails, or whose outcome is unknown, goes back to wait, and is
 * tried again on a `CordBackoff`: a post marked twice is marked once. One
 * refused because its thread or its space isn't there for the reader is let
 * go, with whatever else waits for it.
 *
 * @module
 */

import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_FORUM_READ_SEQS_MAX,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND
} from '../cord_action_specs.ts';
import {
	CordBackoff,
	default_cord_catch_up_timers,
	type CordCatchUpTimers
} from './cord_catch_up.svelte.ts';
import { is_cord_space_gone, rpc_error_reason } from './cord_errors.ts';

/** The least time between one call's answer and the next call, and before the first, in milliseconds. */
export const CORD_FORUM_MARK_INTERVAL = 1_000;

/** Where a thread is. */
export interface CordForumThreadPath {
	cord_id: Uuid;
	space_id: Uuid;
	thread_id: Uuid;
}

/** What `CordForumMarkSender` needs. */
export interface CordForumMarkSenderOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** Called once the server holds a call's marks. */
	on_sent?: (path: CordForumThreadPath) => void;
	/** Where a failed call goes; `null` or omitted, nowhere. */
	log?: Logger | null;
	timers?: CordCatchUpTimers;
}

/** A thread's posts waiting to be sent. */
interface CordForumMarksWaiting {
	path: CordForumThreadPath;
	seqs: Set<number>;
}

/** The posts this tab has seen, on their way to the server. See the module doc. */
export class CordForumMarkSender {
	readonly #options: CordForumMarkSenderOptions;
	readonly #timers: CordCatchUpTimers;
	readonly #backoff: CordBackoff;

	/** By thread, the one waiting longest first. */
	readonly #waiting: Map<Uuid, CordForumMarksWaiting> = new Map();
	/** What paces the next call. */
	#timer: unknown = null;
	/** Calls on their way: one, and any a flush sent beside it. */
	#sending = 0;
	/** Bumped on each reset, so an answer for an earlier account is dropped. */
	#epoch = 0;

	constructor(options: CordForumMarkSenderOptions) {
		this.#options = options;
		this.#timers = options.timers ?? default_cord_catch_up_timers;
		this.#backoff = new CordBackoff(this.#timers);
	}

	/** Send the posts numbered `seqs` of the thread at `path`, soon. */
	add(path: CordForumThreadPath, seqs: Iterable<number>): void {
		let waiting = this.#waiting.get(path.thread_id);
		if (!waiting) this.#waiting.set(path.thread_id, (waiting = { path, seqs: new Set() }));
		for (const seq of seqs) waiting.seqs.add(seq);
		if (!waiting.seqs.size) this.#waiting.delete(path.thread_id);
		this.#schedule();
	}

	/** Let go of what waits that `is_moot` says needn't be sent, as once it's been marked another way. */
	drop(is_moot: (path: CordForumThreadPath, seq: number) => boolean): void {
		for (const [thread_id, { path, seqs }] of this.#waiting) {
			for (const seq of seqs) if (is_moot(path, seq)) seqs.delete(seq);
			if (!seqs.size) this.#waiting.delete(thread_id);
		}
	}

	/** Send everything that waits now, as the page hides or closes. */
	flush(): void {
		if (!this.#waiting.size) return;
		this.#clear_timer();
		this.#backoff.cancel();
		while (this.#waiting.size) void this.#send();
	}

	/** Forget what waits, as on an account change. */
	reset(): void {
		this.#epoch++;
		this.#waiting.clear();
		this.#clear_timer();
		this.#backoff.reset();
		this.#sending = 0;
	}

	#clear_timer(): void {
		if (this.#timer !== null) this.#timers.clear_timeout(this.#timer);
		this.#timer = null;
	}

	/** Send the next call after the interval, unless one is on its way or a try waits. */
	#schedule(): void {
		if (!this.#waiting.size || this.#timer !== null) return;
		if (this.#sending > 0 || this.#backoff.waiting) return;
		this.#timer = this.#timers.set_timeout(() => {
			this.#timer = null;
			void this.#send();
		}, CORD_FORUM_MARK_INTERVAL);
	}

	/** Send one call of the thread waiting longest, what's left of it waiting behind the rest. */
	async #send(): Promise<void> {
		const [waiting] = this.#waiting.values();
		if (!waiting) return;
		const epoch = this.#epoch;
		const { path } = waiting;
		const seqs = [...waiting.seqs].slice(0, CORD_FORUM_READ_SEQS_MAX);
		this.#waiting.delete(path.thread_id);
		const rest = [...waiting.seqs].slice(CORD_FORUM_READ_SEQS_MAX);
		if (rest.length) this.#waiting.set(path.thread_id, { path, seqs: new Set(rest) });
		this.#sending++;
		let failure: { error: unknown } | null = null;
		try {
			await this.#options.api.cord_forum_read_set({ ...path, seqs });
		} catch (error) {
			failure = { error };
		}
		if (epoch !== this.#epoch) return;
		this.#sending--;
		if (!failure) {
			this.#backoff.reset();
			this.#schedule();
			this.#options.on_sent?.(path);
			return;
		}
		const { error } = failure;
		if (is_cord_space_gone(error)) {
			this.drop((other) => other.space_id === path.space_id);
		} else if (rpc_error_reason(error) === ERROR_CORD_FORUM_THREAD_NOT_FOUND) {
			this.drop((other) => other.thread_id === path.thread_id);
		} else {
			this.#options.log?.debug('[cord_forum_marks] marking posts read failed:', error);
			this.add(path, seqs);
			this.#clear_timer();
			this.#backoff.wait(() => void this.#send());
			return;
		}
		this.#schedule();
	}
}
