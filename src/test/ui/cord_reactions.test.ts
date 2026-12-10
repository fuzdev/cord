import { assert, test } from 'vitest';

import { CORD_CHAT_REACTION_EMOJIS } from '#lib/cord_action_specs.ts';
import {
	CORD_REACTION_NAMES,
	to_cord_reaction_label,
	CORD_NAME_PLACEHOLDERS,
	to_cord_name_list,
	to_cord_names_collapsed,
	to_cord_placeholder_name,
	CORD_ACTOR_NAME_YOU,
	to_cord_actor_label,
	to_cord_actor_name,
	type CordActorName
} from '#lib/ui/cord_reactions.ts';
import { to_cord_isolated as iso } from '#lib/ui/cord_names.ts';

test('every palette emoji has a plain name, in the palette order', () => {
	assert.deepEqual(Object.keys(CORD_REACTION_NAMES), [...CORD_CHAT_REACTION_EMOJIS]);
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

/** A member's own name. */
const named = (text: string): CordActorName => ({ text, placeholder: null, name: true });

test('a member is named by their display name, else their username, as a name', () => {
	assert.deepEqual(to_cord_actor_name({ display_name: 'Ada L', username: 'ada' }), {
		text: 'Ada L',
		placeholder: null,
		name: true
	});
	assert.deepEqual(to_cord_actor_name({ display_name: null, username: 'ada' }), named('ada'));
});

test("an actor's label isolates a member's name and leaves the app's own words", () => {
	assert.strictEqual(to_cord_actor_label(named('ada')), '\u2068ada\u2069');
	assert.strictEqual(to_cord_actor_label(CORD_ACTOR_NAME_YOU), 'you');
	assert.strictEqual(to_cord_actor_label(to_cord_placeholder_name('former')), 'a former member');
});
const FORMER = to_cord_placeholder_name('former');
const SOMEONE = to_cord_placeholder_name('someone');
const DELETED = to_cord_placeholder_name('deleted');

test('the stand-ins read in words, one and several', () => {
	assert.deepEqual(CORD_NAME_PLACEHOLDERS, {
		someone: { one: 'someone', many: 'people' },
		former: { one: 'a former member', many: 'former members' },
		deleted: { one: 'a deleted account', many: 'deleted accounts' }
	});
	assert.deepEqual(FORMER, { text: 'a former member', placeholder: 'former', name: false });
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
