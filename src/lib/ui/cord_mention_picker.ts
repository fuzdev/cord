/**
 * The mention picker's rules, apart from the page: where the caret is
 * writing an `@username`, the members to offer for it, and the text once one
 * is picked. `CordMessageForm` drives them, and `CordMentionPicker` shows
 * the choices.
 *
 * - **Where it opens**: the caret ends a run of username characters, none or
 *   up to `USERNAME_LENGTH_MAX`, after an `@` that can start a mention by
 *   `cord_text`'s rule (`cord_text_mention_can_start`), so `ada@x` and a
 *   profile link's `/@` open nothing, as the server reads no mention there.
 * - **What it replaces**: the `@` and the whole run, the part after the caret
 *   included, so picking with the caret mid-word replaces the word.
 * - **Who it offers**: the cord's members, one per username, never yourself,
 *   whose username or any word of whose display name starts with what's
 *   typed, ignoring case; those by username first, then the rest, each by
 *   username.
 *
 * @module
 */

import { USERNAME_LENGTH_MAX } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { cord_text_mention_can_start, is_cord_text_username_char } from '../cord_text.ts';

/** The most members the picker offers at once. */
export const CORD_MENTION_CANDIDATE_MAX = 8;

/** An `@username` the caret is writing. */
export interface CordMentionQuery {
	/** The `@`'s index, in UTF-16 units. */
	start: number;
	/** Just past the run of username characters, the part after the caret included. */
	end: number;
	/** What's typed from the `@` to the caret, without the `@`. */
	query: string;
}

/**
 * The `@username` the caret at `caret` is writing in `text`, or `null` where
 * no mention could start (the module doc's rule).
 */
export const to_cord_mention_query = (text: string, caret: number): CordMentionQuery | null => {
	// username characters are ASCII, one UTF-16 unit each
	let at = caret - 1;
	while (at >= 0 && caret - at <= USERNAME_LENGTH_MAX && is_cord_text_username_char(text[at])) at--;
	if (at < 0 || !cord_text_mention_can_start(text, at)) return null;
	let end = caret;
	while (end < text.length && is_cord_text_username_char(text[end])) end++;
	return { start: at, end, query: text.slice(at + 1, caret) };
};

/** What picking a member does to the text. */
export interface CordMentionInsert {
	/** The text after the pick. */
	text: string;
	/** Where the replacement starts, in UTF-16 units. */
	start: number;
	/** Where the replaced range ends, in UTF-16 units. */
	end: number;
	/** What takes the range's place. */
	replacement: string;
	/** Where the caret goes, past the space after the name. */
	caret: number;
}

/**
 * Pick `username` for the mention at `range`: `@username` and a space take
 * its place, or `@username` alone where a space already follows, the caret
 * past the space either way.
 */
export const cord_mention_insert = (
	text: string,
	range: Pick<CordMentionQuery, 'start' | 'end'>,
	username: string
): CordMentionInsert => {
	const spaced = text[range.end] === ' ';
	const replacement = spaced ? `@${username}` : `@${username} `;
	return {
		text: text.slice(0, range.start) + replacement + text.slice(range.end),
		start: range.start,
		end: range.end,
		replacement,
		caret: range.start + replacement.length + (spaced ? 1 : 0)
	};
};

/** A member as the picker offers them. */
export interface CordMentionCandidate {
	username: string;
	display_name: string | null;
}

const WORD_SPLIT_PATTERN = /\s+/u;

/**
 * The members to offer for `query` (the module doc's rules), at most `max`.
 *
 * @param members - the cord's members
 * @param query - what's typed after the `@`
 * @param self_username - the signed-in person's username, never offered
 * @param max - the most to answer
 */
export const to_cord_mention_candidates = (
	members: ReadonlyArray<CordMentionCandidate>,
	query: string,
	self_username: string | null,
	max: number = CORD_MENTION_CANDIDATE_MAX
): Array<CordMentionCandidate> => {
	const q = query.toLowerCase();
	const self = self_username?.toLowerCase() ?? null;
	const seen: Set<string> = new Set();
	const by_username: Array<CordMentionCandidate> = [];
	const by_name: Array<CordMentionCandidate> = [];
	for (const member of members) {
		const username = member.username.toLowerCase();
		if (username === self || seen.has(username)) continue;
		// an account's later row may match by its own display name, so a row
		// marks its username seen only once it matches
		if (username.startsWith(q)) {
			by_username.push(member);
		} else if (
			member.display_name
				?.toLowerCase()
				.split(WORD_SPLIT_PATTERN)
				.some((word) => word.startsWith(q))
		) {
			by_name.push(member);
		} else {
			continue;
		}
		seen.add(username);
	}
	const by = (a: CordMentionCandidate, b: CordMentionCandidate): number => {
		const x = a.username.toLowerCase();
		const y = b.username.toLowerCase();
		return x < y ? -1 : x > y ? 1 : 0;
	};
	return [...by_username.sort(by), ...by_name.sort(by)].slice(0, max);
};
