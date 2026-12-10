import { assert, test } from 'vitest';

import { to_cord_isolated, to_cord_member_name } from '#lib/ui/cord_names.ts';

test('a name is isolated between the first strong isolate and its pop', () => {
	assert.strictEqual(to_cord_isolated('the porch'), '\u2068the porch\u2069');
	assert.strictEqual(to_cord_isolated('\u05D3\u05E0\u05D4'), '\u2068\u05D3\u05E0\u05D4\u2069');
	assert.strictEqual(to_cord_isolated(''), '\u2068\u2069');
});

test("a member's name is their display name, else their username", () => {
	assert.strictEqual(to_cord_member_name({ display_name: 'Ada L', username: 'ada' }), 'Ada L');
	assert.strictEqual(to_cord_member_name({ display_name: null, username: 'ada' }), 'ada');
});
