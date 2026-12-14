import { assert, test } from 'vitest';

import {
	CORD_ACTOR_NAME_YOU,
	CORD_NAME_PLACEHOLDERS,
	to_cord_actor_label,
	to_cord_actor_name,
	to_cord_isolated,
	to_cord_member_name,
	to_cord_placeholder_name
} from '#lib/ui/cord_names.ts';

test('a name is isolated between the first strong isolate and its pop', () => {
	assert.strictEqual(to_cord_isolated('the porch'), '\u2068the porch\u2069');
	assert.strictEqual(to_cord_isolated('\u05D3\u05E0\u05D4'), '\u2068\u05D3\u05E0\u05D4\u2069');
	assert.strictEqual(to_cord_isolated(''), '\u2068\u2069');
});

test("a member's name is their display name, else their username", () => {
	assert.strictEqual(to_cord_member_name({ display_name: 'Ada L', username: 'ada' }), 'Ada L');
	assert.strictEqual(to_cord_member_name({ display_name: null, username: 'ada' }), 'ada');
});

test('a member is named by their display name, else their username, as a name', () => {
	assert.deepEqual(to_cord_actor_name({ display_name: 'Ada L', username: 'ada' }), {
		text: 'Ada L',
		placeholder: null,
		name: true
	});
	assert.deepEqual(to_cord_actor_name({ display_name: null, username: 'ada' }), {
		text: 'ada',
		placeholder: null,
		name: true
	});
});

test("an actor's label isolates a member's name and leaves the app's own words", () => {
	assert.strictEqual(
		to_cord_actor_label({ text: 'ada', placeholder: null, name: true }),
		'\u2068ada\u2069'
	);
	assert.strictEqual(to_cord_actor_label(CORD_ACTOR_NAME_YOU), 'you');
	assert.strictEqual(to_cord_actor_label(to_cord_placeholder_name('former')), 'a former member');
});

test('the stand-ins read in words, one and several', () => {
	assert.deepEqual(CORD_NAME_PLACEHOLDERS, {
		someone: { one: 'someone', many: 'people' },
		former: { one: 'a former member', many: 'former members' },
		deleted: { one: 'a deleted account', many: 'deleted accounts' }
	});
	assert.deepEqual(to_cord_placeholder_name('former'), {
		text: 'a former member',
		placeholder: 'former',
		name: false
	});
});
