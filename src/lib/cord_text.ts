/**
 * The rules for text a member writes: where it's trimmed, how its length
 * counts, and when it's blank. A line's text and a chat message follow the
 * same rules, so a text one accepts the other does too. The twin of the
 * server's `cord_text.rs`.
 *
 * - **Trim**: white space (Unicode `White_Space`) and U+FEFF, the byte order
 *   mark, at either end. JS's `trim` keeps U+0085 and Rust's keeps U+FEFF, so
 *   both twins trim by this rule instead, and agree exactly.
 * - **Length**: code points, never UTF-16 units.
 * - **Blank**: nothing but white space and invisible characters
 *   (`CORD_TEXT_INVISIBLE_CHAR_RANGES`).
 *
 * @module
 */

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

const TRIM_PATTERN = /^[\p{White_Space}\u{FEFF}]+|[\p{White_Space}\u{FEFF}]+$/gu;

/** `text` without white space or U+FEFF at either end; the twin of the server's `cord_text_trim`. */
export const cord_text_trim = (text: string): string => text.replace(TRIM_PATTERN, '');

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
