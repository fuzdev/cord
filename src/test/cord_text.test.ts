import { readFileSync } from 'node:fs';
import { assert, describe, test } from 'vitest';

import {
	CORD_TEXT_INVISIBLE_CHAR_RANGES,
	cord_text_is_blank,
	cord_text_length,
	cord_text_trim,
	is_cord_text_invisible_char
} from '#lib/cord_text.ts';

describe('the invisible characters', () => {
	test('match the server and the Unicode property', () => {
		// the server's list, copied: keep the two in step
		const rust_source = readFileSync('crates/cord_server/src/cord_text.rs', 'utf8');
		const start = rust_source.indexOf('pub const CORD_TEXT_INVISIBLE_CHAR_RANGES');
		const list = rust_source.slice(start, rust_source.indexOf('];', start));
		const rust_ranges = Array.from(
			list.matchAll(/\('\\u\{([0-9A-F]+)\}', '\\u\{([0-9A-F]+)\}'\)/g),
			(m) => [parseInt(m[1]!, 16), parseInt(m[2]!, 16)]
		);
		assert.deepEqual(
			rust_ranges,
			CORD_TEXT_INVISIBLE_CHAR_RANGES.map((r) => [...r])
		);
		// both directions at once: a listed code point is exactly a
		// default-ignorable one, so a missing or over-broad range fails here;
		// the property comes from Node's ICU, so a Node upgrade that adds one
		// fails this on purpose until both twins' lists are updated
		const mismatches: Array<string> = [];
		for (let code = 0; code <= 0x10ffff; code++) {
			if (code >= 0xd800 && code <= 0xdfff) continue;
			const c = String.fromCodePoint(code);
			if (is_cord_text_invisible_char(c) !== /\p{Default_Ignorable_Code_Point}/u.test(c)) {
				mismatches.push(code.toString(16));
			}
		}
		assert.deepEqual(mismatches, []);
	});
});

describe('white space', () => {
	test("is the Unicode property, the same list the server's test pins", () => {
		const white_space: Array<number> = [];
		for (let code = 0; code <= 0x10ffff; code++) {
			if (code >= 0xd800 && code <= 0xdfff) continue;
			if (/\p{White_Space}/u.test(String.fromCodePoint(code))) white_space.push(code);
		}
		assert.deepEqual(
			white_space,
			[
				0x9, 0xa, 0xb, 0xc, 0xd, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
				0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000
			]
		);
	});
});

describe('cord_text_trim', () => {
	test('trims white space and the byte order mark, as the server does', () => {
		assert.strictEqual(cord_text_trim('  hi there \n'), 'hi there');
		// JS's own trim keeps U+0085 and Rust's keeps U+FEFF; this keeps neither
		assert.strictEqual(cord_text_trim('\uFEFF\u0085hi\u3000\uFEFF'), 'hi');
		assert.strictEqual(cord_text_trim('\u200Bhi'), '\u200Bhi');
		assert.strictEqual(cord_text_trim('a\n\nb'), 'a\n\nb');
	});
});

describe('cord_text_length', () => {
	test('counts code points', () => {
		assert.strictEqual(cord_text_length('🌊🌊'), 2);
		assert.strictEqual(cord_text_length('é'), 1);
		assert.strictEqual(cord_text_length(''), 0);
	});
});

describe('cord_text_is_blank', () => {
	test('is only white space and invisible characters', () => {
		for (const blank of ['', ' ', '\n\t', '\u200B\u3000\u00AD', '\uFE0F\u200D']) {
			assert.isTrue(cord_text_is_blank(blank), JSON.stringify(blank));
		}
		for (const shown of ['x', '\u200Bx', '🌊', '\u0600', '.']) {
			assert.isFalse(cord_text_is_blank(shown), JSON.stringify(shown));
		}
	});
});
