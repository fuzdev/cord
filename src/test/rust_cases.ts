/**
 * Reads a table of test cases out of the server's Rust source, so a TS twin's
 * test replays the server's own cases. Reading one is strict: a case the
 * pattern can't read, or an escape the literals don't use, fails rather than
 * being left out.
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { assert } from 'vitest';

/** A plain Rust string literal, its contents captured, for a `RegExp` source. */
export const RUST_STRING = String.raw`"((?:[^"\\]|\\.)*)"`;

/** A `("…", bool)` case: the string's contents, then `true` or `false`. */
export const RUST_BOOL_CASE = String.raw`\(\s*${RUST_STRING},\s*(true|false),?\s*\)`;

const ESCAPES: Record<string, string> = {
	n: '\n',
	t: '\t',
	r: '\r',
	'0': '\0',
	'\\': '\\',
	'"': '"'
};

/** The text of a plain Rust string literal, from its contents as written. */
export const unescape_rust_string = (contents: string): string =>
	contents.replace(/\\(?:u\{([0-9A-Fa-f]+)\}|(.))/g, (escape, hex?: string, name?: string) => {
		if (hex) return String.fromCodePoint(parseInt(hex, 16));
		const text = ESCAPES[name!];
		assert.isDefined(text, `an escape this can't read: ${escape} in "${contents}"`);
		return text;
	});

/**
 * Each case of the `const` slice `name`, indented one level (in a module's
 * `tests`), in the file at `path`: `pattern`'s match of it, `pattern` being
 * one tuple, its parentheses included. Fails unless the matches are the whole
 * table.
 */
export const read_rust_cases = (
	path: string,
	name: string,
	pattern: string
): Array<RegExpExecArray> => {
	const source = readFileSync(path, 'utf8');
	const table = new RegExp(`^    const ${name}: [^\\n]* = &\\[\\n([\\s\\S]*?)^    \\];$`, 'm').exec(
		source
	);
	assert.ok(table, `${path} holds ${name}`);
	const entries = table[1]!.replace(/^\s*\/\/.*$/gm, '');
	const reader = new RegExp(pattern, 'g');
	assert.strictEqual(
		entries.replace(reader, '').replace(/[\s,]/g, ''),
		'',
		`the pattern reads every case of ${name}`
	);
	const cases = Array.from(entries.matchAll(reader));
	assert.isNotEmpty(cases, `${name} has cases`);
	return cases;
};
