/**
 * The draft in a text form (`CordMessageForm.svelte`), a line's and a chat
 * space's alike, apart from the component so its round trip can be tested;
 * and the shape every send it hands the draft to answers in
 * (`CordTextSent`), `CordCallState.send_text`'s and `CordChatState.send`'s.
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
}

/** How a text a send took settled: sent, else `failed` or `unknown` with its words. */
export type CordTextSettled = Result<object, CordTextFailure>;

/**
 * What a send answers at once: whether it took the text, and if so, how it
 * will settle.
 */
export type CordTextSent = Result<{ settled: Promise<CordTextSettled> }, CordTextRefusal>;

/** A text form's draft. See the module doc. */
export class CordTextDraft {
	/** What's in the field. */
	text = $state.raw('');
	/** The words for the last submit `send` refused outright, until the next input or submit. */
	refusal: string | null = $state.raw(null);

	/**
	 * Hand the draft to `send`.
	 *
	 * @param send - `CordCallState.send_text`, or `CordChatState.send`
	 * @returns whether `send` took it
	 */
	submit(send: (text: string) => CordTextSent): boolean {
		const { text } = this;
		const sent = send(text);
		if (!sent.ok) {
			this.refusal = sent.message;
			return false;
		}
		this.refusal = null;
		this.text = '';
		void sent.settled.then((settled) => {
			if (!settled.ok && settled.status === 'failed' && this.text === '') this.text = text;
		});
		return true;
	}

	/** Forget a refusal's words, as typing does. */
	clear_refusal(): void {
		this.refusal = null;
	}
}
