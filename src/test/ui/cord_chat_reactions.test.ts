import { assert, test } from 'vitest';

import { CORD_CHAT_REACTION_EMOJIS } from '#lib/cord_action_specs.ts';
import {
	CORD_CHAT_REACTION_NAMES,
	to_cord_chat_reaction_label,
	CORD_NAME_PLACEHOLDERS,
	to_cord_name_list,
	to_cord_names_collapsed,
	to_cord_placeholder_name,
	type CordActorName
} from '#lib/ui/cord_chat_reactions.ts';

test('every palette emoji has a plain name, in the palette order', () => {
	assert.deepEqual(Object.keys(CORD_CHAT_REACTION_NAMES), [...CORD_CHAT_REACTION_EMOJIS]);
	assert.deepEqual(Object.values(CORD_CHAT_REACTION_NAMES), [
		'thumbs up',
		'red heart',
		'face with tears of joy',
		'face with open mouth',
		'crying face',
		'party popper',
		'eyes'
	]);
});

test('a list of names reads as words', () => {
	assert.strictEqual(to_cord_name_list(['ada']), 'ada');
	assert.strictEqual(to_cord_name_list(['ada', 'you']), 'ada and you');
	assert.strictEqual(to_cord_name_list(['ada', 'bea', 'you']), 'ada, bea, and you');
	assert.strictEqual(
		to_cord_name_list(['ada', 'a former member', 'a deleted account', 'you']),
		'ada, a former member, a deleted account, and you'
	);
});

test("a reaction's label names the emoji and who reacted, in order", () => {
	assert.strictEqual(
		to_cord_chat_reaction_label('\u{1F44D}', [named('ada'), named('you')]),
		'thumbs up from ada and you'
	);
	assert.strictEqual(
		to_cord_chat_reaction_label('\u{2764}\u{FE0F}', [named('bea')]),
		'red heart from bea'
	);
});

/** A member's own name. */
const named = (text: string): CordActorName => ({ text, placeholder: null });
const FORMER = to_cord_placeholder_name('former');
const SOMEONE = to_cord_placeholder_name('someone');
const DELETED = to_cord_placeholder_name('deleted');

test('the stand-ins read in words, one and several', () => {
	assert.deepEqual(CORD_NAME_PLACEHOLDERS, {
		someone: { one: 'someone', many: 'people' },
		former: { one: 'a former member', many: 'former members' },
		deleted: { one: 'a deleted account', many: 'deleted accounts' }
	});
	assert.deepEqual(FORMER, { text: 'a former member', placeholder: 'former' });
});

test('repeated stand-ins collapse into one count where they first appear', () => {
	assert.deepEqual(to_cord_names_collapsed([named('ada'), FORMER, named('you'), FORMER]), [
		'ada',
		'2 former members',
		'you'
	]);
	assert.deepEqual(to_cord_names_collapsed([SOMEONE, SOMEONE, SOMEONE]), ['3 people']);
	assert.deepEqual(to_cord_names_collapsed([DELETED, DELETED]), ['2 deleted accounts']);
	assert.deepEqual(to_cord_names_collapsed([FORMER, named('ada')]), ['a former member', 'ada']);
	assert.strictEqual(
		to_cord_chat_reaction_label('\u{1F44D}', [named('ada'), FORMER, FORMER]),
		'thumbs up from ada and 2 former members'
	);
});

test('a real name is never collapsed, whatever it reads as', () => {
	assert.deepEqual(to_cord_names_collapsed([named('ada'), named('ada')]), ['ada', 'ada']);
	assert.deepEqual(to_cord_names_collapsed([named('constructor'), named('constructor')]), [
		'constructor',
		'constructor'
	]);
	assert.deepEqual(
		to_cord_names_collapsed([
			named('someone'),
			named('someone'),
			named('a former member'),
			named('a former member')
		]),
		['someone', 'someone', 'a former member', 'a former member']
	);
	// beside real stand-ins, which still collapse
	assert.deepEqual(to_cord_names_collapsed([named('a former member'), FORMER, FORMER]), [
		'a former member',
		'2 former members'
	]);
	assert.strictEqual(
		to_cord_chat_reaction_label('\u{2764}\u{FE0F}', [named('constructor'), named('constructor')]),
		'red heart from constructor and constructor'
	);
});
