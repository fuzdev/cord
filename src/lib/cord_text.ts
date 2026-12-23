/**
 * The rules for text a member writes: where it's trimmed, how its length
 * counts, and when it's blank. A line's text, a chat message, and a forum
 * post follow the same rules, so a text one accepts the others do too, up to
 * each one's longest (`create_cord_text_body_schema`). The twin of the
 * server's `cord_text.rs`.
 *
 * - **Trim**: white space (Unicode `White_Space`) and U+FEFF, the byte order
 *   mark, at either end. JS's `trim` keeps U+0085 and Rust's keeps U+FEFF, so
 *   both twins trim by this rule instead, and agree exactly.
 * - **Length**: code points, never UTF-16 units.
 * - **Blank**: nothing but white space and invisible characters
 *   (`CORD_TEXT_INVISIBLE_CHAR_RANGES`).
 * - **Mentions**: an `@username` names an account (`cord_text_mentions`);
 *   the text stays plain. A mention is an `@` that starts the text or
 *   follows a character that can't sit beside a username (anything but an
 *   ASCII letter, digit, `_`, or `-`, a Unicode letter, mark, or digit, as
 *   `cord_text_word_chars.ts` lists them, or a `/`), so the `@` of
 *   `ada@example.com`, `café@ada.com`, or a profile link
 *   (`https://mastodon.social/@ada`) starts none. The name is the longest
 *   run of username characters after it, less any `_` and `-` at its end,
 *   lowercased. A run followed by a Unicode letter, mark, or digit (`@josé`)
 *   or by an `@` (`@ada@mastodon.social`) is no mention, nor is one that
 *   isn't a username by the creation rules (3 to 39 characters, a letter
 *   first, a letter or digit last), never cut down to one. The server's test
 *   cases (`MENTION_CASES` in `cord_text.rs`) are replayed here.
 *
 * @module
 */

import { check, message, pipe, string, transform, type Schema } from '@fuzdev/fuz_schema/schema.ts';
import { USERNAME_LENGTH_MAX, USERNAME_LENGTH_MIN } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { CORD_TEXT_WORD_CHAR_RANGES } from './cord_text_word_chars.ts';

/**
 * The invisible characters: Unicode's `Default_Ignorable_Code_Point`, as of
 * Unicode 17, as inclusive code point ranges.
 *
 * Every character Unicode says to render invisibly when unsupported:
 * zero-width spaces and joiners, bidi marks, overrides and isolates,
 * fillers, variation selectors, tags, the byte order mark, and the
 * unassigned default-ignorables.
 *
 * Explicit rather than a property escape so it can't drift with the JS
 * engine's Unicode version. It must stay identical to
 * `CORD_TEXT_INVISIBLE_CHAR_RANGES` in the server's `cord_text.rs`; a unit
 * test checks that, and checks the list against the property in both
 * directions.
 */
export const CORD_TEXT_INVISIBLE_CHAR_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x00ad, 0x00ad], // soft hyphen
	[0x034f, 0x034f], // combining grapheme joiner
	[0x061c, 0x061c], // Arabic letter mark
	[0x115f, 0x1160], // Hangul choseong and jungseong fillers
	[0x17b4, 0x17b5], // Khmer inherent vowels
	[0x180b, 0x180f], // Mongolian variation selectors and vowel separator
	[0x200b, 0x200f], // zero-width space, joiners, and directional marks
	[0x202a, 0x202e], // bidirectional embeddings and overrides
	[0x2060, 0x206f], // word joiner, invisible operators, bidi isolates
	[0x3164, 0x3164], // Hangul filler
	[0xfe00, 0xfe0f], // variation selectors
	[0xfeff, 0xfeff], // byte order mark
	[0xffa0, 0xffa0], // halfwidth Hangul filler
	[0xfff0, 0xfff8], // unassigned, default-ignorable
	[0x1bca0, 0x1bca3], // shorthand format controls
	[0x1d173, 0x1d17a], // musical symbol format controls
	[0xe0000, 0xe0fff] // tags and supplementary variation selectors
];

/** Whether a character is one of `CORD_TEXT_INVISIBLE_CHAR_RANGES`. */
export const is_cord_text_invisible_char = (c: string): boolean => {
	const code = c.codePointAt(0);
	if (code === undefined) return false;
	return CORD_TEXT_INVISIBLE_CHAR_RANGES.some(([start, end]) => code >= start && code <= end);
};

const WHITE_SPACE_PATTERN = /^\p{White_Space}$/u;

const TRIM_CHAR_PATTERN = /^[\p{White_Space}\u{FEFF}]$/u;

/** `text` without white space or U+FEFF at either end; the twin of the server's `cord_text_trim`. */
export const cord_text_trim = (text: string): string => {
	// scanned in from each end, since a `+$` pattern takes quadratic time on a
	// long run inside the text; every character trimmed is one UTF-16 unit
	let start = 0;
	let end = text.length;
	while (start < end && TRIM_CHAR_PATTERN.test(text[start]!)) start++;
	while (end > start && TRIM_CHAR_PATTERN.test(text[end - 1]!)) end--;
	return text.slice(start, end);
};

/** `text`'s length in code points; the twin of the server's `cord_text_length`. */
export const cord_text_length = (text: string): number => {
	let length = 0;
	for (const _ of text) length++;
	return length;
};

/**
 * Whether `text` has nothing to show: only white space and invisible
 * characters, or nothing at all. The twin of the server's
 * `cord_text_is_blank`.
 */
export const cord_text_is_blank = (text: string): boolean => {
	for (const c of text) {
		if (!WHITE_SPACE_PATTERN.test(c) && !is_cord_text_invisible_char(c)) return false;
	}
	return true;
};

const USERNAME_CHAR_PATTERN = /^[A-Za-z0-9_-]$/;

/** Whether a character can sit in a username: an ASCII letter, digit, `_`, or `-`. */
export const is_cord_text_username_char = (c: string | undefined): boolean =>
	c !== undefined && USERNAME_CHAR_PATTERN.test(c);

/**
 * Whether a character is a Unicode letter, mark, or digit beyond ASCII
 * (`CORD_TEXT_WORD_CHAR_RANGES`); the twin of the server's
 * `is_cord_text_word_char`.
 */
export const is_cord_text_word_char = (c: string): boolean => {
	const code = c.codePointAt(0);
	if (code === undefined || code < 0x80) return false;
	let low = 0;
	let high = CORD_TEXT_WORD_CHAR_RANGES.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const [start, end] = CORD_TEXT_WORD_CHAR_RANGES[mid]!;
		if (code < start) high = mid - 1;
		else if (code > end) low = mid + 1;
		else return true;
	}
	return false;
};

/** Whether a character keeps an `@` after it from starting a mention. */
const blocks_mention_start = (c: string): boolean =>
	is_cord_text_username_char(c) || is_cord_text_word_char(c) || c === '/';

/**
 * Whether the `@` at `index` (in UTF-16 units) can start a mention: it starts
 * the text or follows a character that can't sit beside a username (the
 * module doc's rule). Reads the code point before it, so a character outside
 * the Basic Multilingual Plane counts as one, as `cord_text_mentions` scans.
 */
export const cord_text_mention_can_start = (text: string, index: number): boolean => {
	if (text[index] !== '@') return false;
	if (index === 0) return true;
	// a low surrogate after a high one is the second half of the character before
	const low = text.charCodeAt(index - 1);
	const high = index >= 2 ? text.charCodeAt(index - 2) : 0;
	const paired = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
	return !blocks_mention_start(text.slice(paired ? index - 2 : index - 1, index));
};

/** One `@username` in a text: where it is, `@` included, and its name. */
export interface CordTextMention {
	/** The `@`'s index, in UTF-16 units. */
	start: number;
	/** Just past the name's last character, in UTF-16 units. */
	end: number;
	/** The name, lowercased, as usernames are stored. */
	username: string;
}

/**
 * The `@username`s in `text`, in the order written, a name written twice
 * listed twice (the module doc's rules). The twin of the server's
 * `cord_text_mention_usernames`, which answers the names alone. Scanned by
 * code point, as the server scans by `char`, so a character outside the
 * Basic Multilingual Plane is one character beside an `@`, as there.
 */
export const cord_text_mentions = (text: string): Array<CordTextMention> => {
	const chars = Array.from(text);
	// each code point's index in UTF-16 units
	const offsets: Array<number> = [];
	let offset = 0;
	for (const c of chars) {
		offsets.push(offset);
		offset += c.length;
	}
	const mentions: Array<CordTextMention> = [];
	let i = 0;
	while (i < chars.length) {
		if (chars[i] !== '@' || (i > 0 && blocks_mention_start(chars[i - 1]!))) {
			i++;
			continue;
		}
		let end = i + 1;
		while (end < chars.length && is_cord_text_username_char(chars[end])) end++;
		const next = chars[end];
		const joined = next !== undefined && (next === '@' || is_cord_text_word_char(next));
		let name_end = end;
		while (name_end > i + 1 && (chars[name_end - 1] === '_' || chars[name_end - 1] === '-')) {
			name_end--;
		}
		const name = chars.slice(i + 1, name_end).join('');
		if (
			!joined &&
			name.length >= USERNAME_LENGTH_MIN &&
			name.length <= USERNAME_LENGTH_MAX &&
			/^[A-Za-z]/.test(name)
		) {
			mentions.push({
				start: offsets[i]!,
				end: offsets[i]! + 1 + name.length,
				username: name.toLowerCase()
			});
		}
		i = Math.max(end, i + 1);
	}
	return mentions;
};

/**
 * A text a member writes, whatever the kind, validated as the server does and
 * in the same order: no lone surrogate (the server's JSON parser can't
 * receive one), then trimmed (`cord_text_trim`), the empty string when blank
 * (`cord_text_is_blank`), then at most `length_max` code points. The twin of
 * the server's `validate_cord_text_body` where a blank text is allowed: it's
 * kept as the empty string here, and a kind that refuses one says so in its
 * own schema (`CordForumPostBody`) or its input's check
 * (`CordChatMessageCreateInput`). U+0000 is refused before either runs, as
 * `params_nul`, by both spines' dispatchers.
 *
 * @param length_max - the longest the kind takes, in code points once trimmed
 * @param noun - what the text is, in its refusals' words (`'a message'`)
 * @returns the schema
 */
export const create_cord_text_body_schema = (length_max: number, noun: string): Schema<string> =>
	pipe(
		pipe(
			string,
			message(
				check((s: string) =>
					Array.from(s).every((c) => {
						const code = c.codePointAt(0)!;
						return code < 0xd800 || code > 0xdfff;
					})
				),
				`${noun} must not contain a lone surrogate`
			),
			transform((s: string) => {
				const trimmed = cord_text_trim(s);
				return cord_text_is_blank(trimmed) ? '' : trimmed;
			})
		),
		message(
			check((s: string) => cord_text_length(s) <= length_max),
			`${noun} must be at most ${length_max} characters`
		)
	);
