/**
 * What a forum's forms send, shared by starting a thread
 * (`cord_forum_threads_state.svelte.ts`) and by replying and editing
 * (`cord_forum_thread_state.svelte.ts`): the checks a title and a post pass
 * first, with words for what the server would refuse, and the nonces a start
 * and a reply are sent under.
 *
 * @module
 */

import { parse } from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import {
	CORD_FORUM_POST_MAX,
	CordForumPostBody,
	CordForumThreadTitle
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_RULE,
	CORD_FORUM_POST_TOO_LONG_MESSAGE,
	CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE,
	CORD_FORUM_THREAD_TITLE_RULE
} from './cord_errors.ts';
import type { CordTextRefusal } from './cord_text_draft.svelte.ts';

/**
 * The nonces a forum's forms send under. Each form's last one is kept with
 * its text: asked again for the same text (a retry), it's the same nonce; for
 * other text, or after `landed`, a fresh one. So a send that failed or whose
 * outcome is unknown, sent again unchanged, repeats its nonce, and the server
 * answers what it wrote the first time, if it did, rather than writing twice.
 */
export class CordForumNonces {
	readonly #create: () => string;
	readonly #held: Map<string, { nonce: string; text: string }> = new Map();

	/** @param create - mints a nonce; `crypto.randomUUID` by default */
	constructor(create: () => string = () => crypto.randomUUID()) {
		this.#create = create;
	}

	/**
	 * The nonce to send `text` under for `key` (a form: the thread form, or a
	 * reply's parent).
	 */
	take(key: string, text: string): string {
		const held = this.#held.get(key);
		if (held && held.text === text) return held.nonce;
		const nonce = this.#create();
		this.#held.set(key, { nonce, text });
		return nonce;
	}

	/**
	 * Let `nonce` go, once what it was sent for has landed.
	 *
	 * @returns the text it was held with, or `null` when no key holds it
	 * anymore, such as when its form has since sent something else
	 */
	landed(nonce: string): string | null {
		for (const [key, held] of this.#held) {
			if (held.nonce !== nonce) continue;
			this.#held.delete(key);
			return held.text;
		}
		return null;
	}
}

/**
 * A post's body as the server would take it, or the words for why not:
 * blank, over `CORD_FORUM_POST_MAX`, or anything else `CordForumPostBody`
 * refuses.
 */
export const to_cord_forum_post_body = (
	text: string
): Result<{ body: string }, CordTextRefusal> => {
	const trimmed = cord_text_trim(text);
	if (cord_text_is_blank(trimmed)) return { ok: false, message: CORD_FORUM_POST_EMPTY_MESSAGE };
	if (cord_text_length(trimmed) > CORD_FORUM_POST_MAX) {
		return { ok: false, message: CORD_FORUM_POST_TOO_LONG_MESSAGE };
	}
	const parsed = parse(CordForumPostBody, text);
	return parsed.ok
		? { ok: true, body: parsed.value }
		: { ok: false, message: CORD_FORUM_POST_RULE };
};

/** A thread's title as the server would take it, or the words for why not. */
export const to_cord_forum_thread_title = (
	text: string
): Result<{ title: string }, CordTextRefusal> => {
	if (cord_text_trim(text) === '') {
		return { ok: false, message: CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE };
	}
	const parsed = parse(CordForumThreadTitle, text);
	return parsed.ok
		? { ok: true, title: parsed.value }
		: { ok: false, message: CORD_FORUM_THREAD_TITLE_RULE };
};
