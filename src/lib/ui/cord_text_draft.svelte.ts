/**
 * The draft in a text form (`CordMessageForm.svelte`), a line's, a chat
 * space's, and a forum reply's alike (and the post of a forum's thread form,
 * `CordForumThreadForm.svelte`), apart from the component so its round trip
 * can be tested; and the shape every send it hands the draft to answers in
 * (`CordTextSent`), `CordCallState.send_text`'s, `CordChatState.send`'s, and
 * the forum's `CordForumThreadState.reply` and
 * `CordForumThreadsState.start_thread`.
 *
 * A submit hands the draft to `send`, which answers at once: a text it took
 * is in the log, so the draft clears then and the next Enter starts the next
 * message, with no wait on the server; a text it refused (blank, too long, a
 * line you're not seated on) never reached the log, so the draft stays, with
 * the words for why in `refusal`. A taken text that then fails comes back
 * to the draft, but only while the draft is still empty, so it never
 * overwrites what you've typed since; the failed entry keeps its text in the
 * log either way. One whose outcome is `unknown` (the connection dropped on
 * its way) doesn't come back, since it may have gone through.
 *
 * A draft built with `keep` (an edit's, which isn't shown in the log until
 * the server answers) keeps its text through a submit instead: it's
 * `pending` until the send settles, refusing another submit meanwhile, and
 * a failure's words, `unknown` included, become its `refusal`, the text
 * still there to try again. A send may ask the same of one submit (its
 * answer's `keep`, as a chat message carrying files and a forum reply do):
 * the draft is kept and `pending` the same way, and once it lands the text
 * clears, unless it was changed meanwhile.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

/** Why a send refused a text, or why one it took didn't settle as sent, in words. */
export interface CordTextRefusal {
	message: string;
}

/**
 * Why a text a send took didn't settle as sent: `failed` (refused, so it
 * never went through) or `unknown` (the connection dropped before the
 * server answered, so it may or may not have).
 */
export interface CordTextFailure extends CordTextRefusal {
	status: 'failed' | 'unknown';
	/** The server's reason, where the sender acts on it (a chat message's file not held). */
	reason?: string;
}

/** How a text a send took settled: sent, else `failed` or `unknown` with its words. */
export type CordTextSettled = Result<object, CordTextFailure>;

/**
 * What a send answers at once: whether it took the text, and if so, how it
 * will settle, and whether the draft keeps its text until then (`keep`, as
 * a chat message carrying files does, since it shows nowhere else until it
 * lands).
 */
export type CordTextSent = Result<
	{ settled: Promise<CordTextSettled>; keep?: boolean },
	CordTextRefusal
>;

/** What a `CordTextDraft` needs. */
export interface CordTextDraftOptions {
	/** Keep the text through a submit until it settles, as an edit does (the module doc). */
	keep?: boolean;
	/** What's in the field at first. */
	text?: string;
}

/** A text form's draft. See the module doc. */
export class CordTextDraft {
	/** What's in the field. */
	text = $state.raw('');
	/**
	 * The words for the last submit `send` refused outright, or, for a draft
	 * that keeps its text, the last one that failed, until the next input or
	 * submit.
	 */
	refusal: string | null = $state.raw(null);
	/** Whether a kept draft's submit is still settling; always `false` for one that clears. */
	pending = $state.raw(false);

	readonly #keep: boolean;

	constructor(options: CordTextDraftOptions = {}) {
		this.#keep = options.keep ?? false;
		this.text = options.text ?? '';
	}

	/**
	 * Hand the draft to `send`.
	 *
	 * @param send - `CordCallState.send_text`, `CordChatState.send`, or a
	 * forum's reply or thread start
	 * @returns whether `send` took it; `false` too while a kept draft's last submit is pending
	 */
	submit(send: (text: string) => CordTextSent): boolean {
		if (this.pending) return false;
		const { text } = this;
		const sent = send(text);
		if (!sent.ok) {
			this.refusal = sent.message;
			return false;
		}
		this.refusal = null;
		if (this.#keep || sent.keep) {
			this.pending = true;
			const kept_for_send = !this.#keep;
			void sent.settled.then((settled) => {
				this.pending = false;
				if (!settled.ok) this.refusal = settled.message;
				// a send that kept the text clears it once it lands, unless it's
				// been changed since
				else if (kept_for_send && this.text === text) this.text = '';
			});
			return true;
		}
		this.text = '';
		void sent.settled.then((settled) => {
			if (!settled.ok && settled.status === 'failed' && this.text === '') this.text = text;
		});
		return true;
	}

	/**
	 * A kept send that didn't settle as sent turned out to have landed (its
	 * message found written since): the text clears if it's still what was
	 * sent, and the refusal's words go either way.
	 *
	 * @param sent_text - the text that send took
	 */
	landed(sent_text: string): void {
		if (this.pending) return;
		if (this.text === sent_text) this.text = '';
		this.refusal = null;
	}

	/** Forget a refusal's words, as typing does. */
	clear_refusal(): void {
		this.refusal = null;
	}
}
