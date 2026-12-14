import { assert, test } from 'vitest';

import { CORD_REACTION_EMOJIS } from '#lib/cord_action_specs.ts';
import {
	CORD_REACTION_NAMES,
	to_cord_name_list,
	to_cord_names_collapsed,
	to_cord_reaction_label
} from '#lib/ui/cord_reactions.ts';
import {
	CORD_ACTOR_NAME_YOU,
	to_cord_isolated as iso,
	to_cord_placeholder_name,
	type CordActorName
} from '#lib/ui/cord_names.ts';

/** A member's own name. */
const named = (text: string): CordActorName => ({ text, placeholder: null, name: true });

const FORMER = to_cord_placeholder_name('former');
const SOMEONE = to_cord_placeholder_name('someone');
const DELETED = to_cord_placeholder_name('deleted');

test('every palette emoji has a plain name, in the palette order', () => {
	assert.deepEqual(Object.keys(CORD_REACTION_NAMES), [...CORD_REACTION_EMOJIS]);
	assert.deepEqual(Object.values(CORD_REACTION_NAMES), [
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
		to_cord_reaction_label('\u{1F44D}', [named('ada'), CORD_ACTOR_NAME_YOU]),
		`thumbs up from ${iso('ada')} and you`
	);
	assert.strictEqual(
		to_cord_reaction_label('\u{2764}\u{FE0F}', [named('bea')]),
		`red heart from ${iso('bea')}`
	);
});

test("a reaction's label sets a right-to-left name apart from the words around it", () => {
	assert.strictEqual(
		to_cord_reaction_label('\u{1F44D}', [named('\u05D3\u05E0\u05D4'), CORD_ACTOR_NAME_YOU]),
		'thumbs up from \u2068\u05D3\u05E0\u05D4\u2069 and you'
	);
});

test('repeated stand-ins collapse into one count where they first appear', () => {
	assert.deepEqual(to_cord_names_collapsed([named('ada'), FORMER, CORD_ACTOR_NAME_YOU, FORMER]), [
		iso('ada'),
		'2 former members',
		'you'
	]);
	assert.deepEqual(to_cord_names_collapsed([SOMEONE, SOMEONE, SOMEONE]), ['3 people']);
	assert.deepEqual(to_cord_names_collapsed([DELETED, DELETED]), ['2 deleted accounts']);
	assert.deepEqual(to_cord_names_collapsed([FORMER, named('ada')]), [
		'a former member',
		iso('ada')
	]);
	assert.strictEqual(
		to_cord_reaction_label('\u{1F44D}', [named('ada'), FORMER, FORMER]),
		`thumbs up from ${iso('ada')} and 2 former members`
	);
});

test('a real name is never collapsed, whatever it reads as', () => {
	assert.deepEqual(to_cord_names_collapsed([named('ada'), named('ada')]), [iso('ada'), iso('ada')]);
	assert.deepEqual(to_cord_names_collapsed([named('constructor'), named('constructor')]), [
		iso('constructor'),
		iso('constructor')
	]);
	assert.deepEqual(
		to_cord_names_collapsed([
			named('someone'),
			named('someone'),
			named('a former member'),
			named('a former member')
		]),
		[iso('someone'), iso('someone'), iso('a former member'), iso('a former member')]
	);
	// beside real stand-ins, which still collapse
	assert.deepEqual(to_cord_names_collapsed([named('a former member'), FORMER, FORMER]), [
		iso('a former member'),
		'2 former members'
	]);
	assert.strictEqual(
		to_cord_reaction_label('\u{2764}\u{FE0F}', [named('constructor'), named('constructor')]),
		`red heart from ${iso('constructor')} and ${iso('constructor')}`
	);
});
