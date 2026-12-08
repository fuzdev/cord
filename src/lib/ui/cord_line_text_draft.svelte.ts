/**
 * The draft in a line's text form (`CordLineText.svelte`), apart from the
 * component so its round trip can be tested.
 *
 * A submit hands the draft to `CordCallState.send_text`, which answers at
 * once: a text it took is in the log, so the draft clears then and the next
 * Enter starts the next message, with no wait on the server; a text it
 * refused (blank, too long, not seated) never reached the log, so the draft
 * stays, with the words for why in `refusal`. A taken text that then fails
 * comes back to the draft, but only while the draft is still empty, so it
 * never overwrites what you've typed since; the failed entry keeps its text
 * in the log either way. One whose outcome is `unknown` (the connection
 * dropped on its way) doesn't come back, since it may have reached the line.
 *
 * @module
 */

import type { CordLineTextSent } from './cord_call_state.svelte.ts';

/** A line's text draft. See the module doc. */
export class CordLineTextDraft {
	/** What's in the field. */
	text = $state.raw('');
	/** The words for the last submit `send_text` refused outright, until the next input or submit. */
	refusal: string | null = $state.raw(null);

	/**
	 * Hand the draft to `send`.
	 *
	 * @param send - `CordCallState.send_text`
	 * @returns whether `send` took it
	 */
	submit(send: (text: string) => CordLineTextSent): boolean {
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
