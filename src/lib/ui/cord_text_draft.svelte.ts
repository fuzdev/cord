/**
 * The draft in a text form (`CordMessageForm.svelte`,
 * `CordForumThreadForm.svelte`), apart from the component so its round trip
 * can be tested, and the shape every send it hands the draft to answers in
 * (`CordTextSent`).
 *
 * A submit hands the text to `send`, which answers at once. One it refuses
 * (blank, too long, a line you're not seated on) stays in the draft, with the
 * words for why in `refusal`. One it takes is handled in one of two ways:
 *
 * - **Cleared**, by default: the draft empties at once, so the next Enter
 *   starts the next message with no wait on the server. A text that then fails
 *   comes back, but only while the draft is empty, so it never overwrites what
 *   you've typed since. One whose outcome is `unknown` (the connection dropped
 *   on its way) doesn't come back, since it may have gone through. The words
 *   for either are the log's to show, not `refusal`'s.
 * - **Kept**, for a draft built with `keep` or a send whose answer says `keep`:
 *   the text stays, and the draft is `pending` until the send settles, refusing
 *   another submit meanwhile. A failure's words, `unknown` included, become its
 *   `refusal`, the text still there to try again. Once the text lands, a draft
 *   built with `keep` still holds it, for the form to close. Any other clears,
 *   unless it was changed meanwhile.
 *
 * @module
 */

import type { Result } from '@fuzdev/fuz_util/result.ts';

/** Why a send refused a text, or why one it took didn't settle as sent, in words. */
export interface CordTextRefusal {
	message: string;
}

/**
 * Why a text a send took didn't settle as sent: `failed` (this try was
 * refused, or never went out) or `unknown` (the connection dropped before the
 * server answered, so it may or may not have gone through).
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
 * will settle, and whether the draft keeps its text until it lands (`keep`, as
 * a chat message carrying files does, since it shows nowhere else until then).
 *
 * `settled` must never reject: a failure is a value, and a rejection leaves a
 * kept draft `pending` for good.
 */
export type CordTextSent = Result<
	{ settled: Promise<CordTextSettled>; keep?: boolean },
	CordTextRefusal
>;

/** What a `CordTextDraft` needs. */
export interface CordTextDraftOptions {
	/** Keep the text through a submit and once it lands, as an edit does (the module doc). */
	keep?: boolean;
	/** What's in the field at first. */
	text?: string;
}

/** A text form's draft. See the module doc. */
export class CordTextDraft {
	/** What's in the field. */
	text = $state.raw('');
	/**
	 * The words for the last submit `send` refused outright, or for the last one
	 * that kept the text and then failed, `unknown` included. They stay until
	 * `send` takes a text, or a call to `clear_refusal` or `landed`.
	 */
	refusal: string | null = $state.raw(null);
	/** Whether a submit that kept the text is still settling. */
	pending = $state.raw(false);

	readonly #keep: boolean;

	constructor(options: CordTextDraftOptions = {}) {
		this.#keep = options.keep ?? false;
		this.text = options.text ?? '';
	}

	/**
	 * Hand the draft to `send`.
	 *
	 * @returns whether `send` took it; `false` too while `pending`, without calling `send`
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
	 * sent, and the refusal's words go either way. Does nothing while `pending`.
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
