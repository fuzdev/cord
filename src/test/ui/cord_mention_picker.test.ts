import { assert, describe, test } from 'vitest';
import { USERNAME_LENGTH_MAX } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_MENTION_CANDIDATE_MAX,
	cord_mention_insert,
	to_cord_mention_candidates,
	to_cord_mention_query,
	type CordMentionCandidate
} from '#lib/ui/cord_mention_picker.ts';
import { cord_text_mention_can_start, cord_text_mentions } from '#lib/cord_text.ts';

/** The query with the caret at the `|` in `marked`, the `|` taken out. */
const query_at = (marked: string): ReturnType<typeof to_cord_mention_query> => {
	const caret = marked.indexOf('|');
	return to_cord_mention_query(marked.slice(0, caret) + marked.slice(caret + 1), caret);
};

describe('to_cord_mention_query', () => {
	test('a bare `@` opens with an empty query', () => {
		assert.deepEqual(query_at('@|'), { start: 0, end: 1, query: '' });
		assert.deepEqual(query_at('hi @|'), { start: 3, end: 4, query: '' });
	});

	test('the run from the `@` to the caret is the query', () => {
		assert.deepEqual(query_at('hi @be|'), { start: 3, end: 6, query: 'be' });
		assert.deepEqual(query_at('@BE|'), { start: 0, end: 3, query: 'BE' });
		assert.deepEqual(query_at('(@a_b-|)'), { start: 1, end: 6, query: 'a_b-' });
	});

	test('a newline starts a mention', () => {
		assert.deepEqual(query_at('hi\n@be|'), { start: 3, end: 6, query: 'be' });
		assert.deepEqual(query_at('hi\r\n@|'), { start: 4, end: 5, query: '' });
	});

	test('the caret mid-word replaces the whole run', () => {
		assert.deepEqual(query_at('@b|ea and'), { start: 0, end: 4, query: 'b' });
		assert.deepEqual(query_at('@|bea'), { start: 0, end: 4, query: '' });
	});

	test('an `@` a mention can’t start at opens nothing', () => {
		assert.isNull(query_at('ada@|'));
		assert.isNull(query_at('ada@x|'));
		assert.isNull(query_at('café@a|'));
		assert.isNull(query_at('https://mastodon.social/@a|'));
		assert.isNull(query_at('@ada@|'));
		assert.isNull(query_at('_@a|'));
	});

	test('an astral character before the `@` is one character', () => {
		// an emoji isn't a letter, so it doesn't block
		assert.deepEqual(query_at('😀@b|'), { start: 2, end: 4, query: 'b' });
		// a supplementary-plane letter (U+10400, Deseret) does
		assert.isNull(query_at('𐐀@b|'));
	});

	test('the caret past a character no username has opens nothing', () => {
		assert.isNull(query_at('@josé|'));
		assert.isNull(query_at('@bea |'));
		assert.isNull(query_at('@bea.|'));
		assert.isNull(query_at('bea|'));
		assert.isNull(query_at('|'));
	});

	test('the query is at most `USERNAME_LENGTH_MAX`', () => {
		const max = 'a'.repeat(USERNAME_LENGTH_MAX);
		assert.deepEqual(query_at(`@${max}|`), { start: 0, end: max.length + 1, query: max });
		assert.isNull(query_at(`@${max}a|`));
	});
});

describe('cord_text_mention_can_start', () => {
	test('reads the character before', () => {
		assert.ok(cord_text_mention_can_start('@a', 0));
		assert.ok(cord_text_mention_can_start(' @a', 1));
		assert.ok(cord_text_mention_can_start('😀@a', 2));
		assert.notOk(cord_text_mention_can_start('a@a', 1));
		assert.notOk(cord_text_mention_can_start('/@a', 1));
		assert.notOk(cord_text_mention_can_start('é@a', 1));
		assert.notOk(cord_text_mention_can_start('a', 0));
	});
});

describe('cord_mention_insert', () => {
	test('at the end of the text, a space follows', () => {
		const insert = cord_mention_insert('hi @b', { start: 3, end: 5 }, 'bea');
		assert.equal(insert.text, 'hi @bea ');
		assert.equal(insert.caret, insert.text.length);
		assert.equal(insert.replacement, '@bea ');
	});

	test('an existing space isn’t doubled, and the caret goes past it', () => {
		const insert = cord_mention_insert('hi @b there', { start: 3, end: 5 }, 'bea');
		assert.equal(insert.text, 'hi @bea there');
		assert.equal(insert.caret, 8);
		assert.equal(insert.replacement, '@bea');
	});

	test('the whole run is replaced, the part after the caret included', () => {
		const text = '@bx, hi';
		const query = to_cord_mention_query(text, 2)!;
		const insert = cord_mention_insert(text, query, 'bea');
		assert.equal(insert.text, '@bea , hi');
	});

	test('the server’s rule reads the name picked', () => {
		for (const [marked, username] of [
			['hi @b|', 'bea'],
			['@|', 'cyd'],
			['(@c|)', 'cyd'],
			['line\n@de| more', 'dee'],
			['😀@a|', 'ada']
		] as const) {
			const caret = marked.indexOf('|');
			const text = marked.slice(0, caret) + marked.slice(caret + 1);
			const query = to_cord_mention_query(text, caret)!;
			const insert = cord_mention_insert(text, query, username);
			assert.deepEqual(
				cord_text_mentions(insert.text).map((m) => m.username),
				[username],
				insert.text
			);
		}
	});
});

describe('to_cord_mention_candidates', () => {
	const member = (username: string, display_name: string | null = null): CordMentionCandidate => ({
		username,
		display_name
	});
	const names = (c: Array<CordMentionCandidate>): Array<string> => c.map((m) => m.username);

	test('an empty query offers everyone but yourself, by username', () => {
		const members = [member('cyd'), member('ada'), member('bea')];
		assert.deepEqual(names(to_cord_mention_candidates(members, '', 'ada')), ['bea', 'cyd']);
	});

	test('matches a username prefix, ignoring case', () => {
		const members = [member('Bea'), member('ben'), member('cyd')];
		assert.deepEqual(names(to_cord_mention_candidates(members, 'BE', null)), ['Bea', 'ben']);
	});

	test('yourself is left out by username, whatever the case or the row', () => {
		const members = [member('bea'), member('Ada', 'Ada L'), member('ada')];
		assert.deepEqual(names(to_cord_mention_candidates(members, '', 'ADA')), ['bea']);
	});

	test('one row per username', () => {
		const members = [member('bea', 'Bea One'), member('BEA', 'Bea Two'), member('ben')];
		const found = to_cord_mention_candidates(members, 'b', null);
		assert.deepEqual(names(found), ['bea', 'ben']);
		assert.equal(found[0]!.display_name, 'Bea One');
	});

	test('a display name word matches, after every username match', () => {
		const members = [
			member('zed', 'Rosa Park'),
			member('ada', 'Ada Lovelace'),
			member('paz'),
			member('rob', 'Bob Parker')
		];
		assert.deepEqual(names(to_cord_mention_candidates(members, 'par', null)), ['rob', 'zed']);
		assert.deepEqual(names(to_cord_mention_candidates(members, 'pa', null)), ['paz', 'rob', 'zed']);
		assert.deepEqual(names(to_cord_mention_candidates(members, 'love', null)), ['ada']);
		// a word's middle doesn't match
		assert.deepEqual(names(to_cord_mention_candidates(members, 'ark', null)), []);
	});

	test('display name words split on any white space', () => {
		const members = [member('jo', 'Ana Lucía'), member('mo', 'Kenji\u3000Mori')];
		assert.deepEqual(names(to_cord_mention_candidates(members, 'luc', null)), ['jo']);
		assert.deepEqual(names(to_cord_mention_candidates(members, 'MOR', null)), ['mo']);
	});

	test('a later row of the same username matches by its own display name', () => {
		const members = [member('bea', 'Bea One'), member('BEA', 'Trixie Two')];
		const found = to_cord_mention_candidates(members, 'trix', null);
		assert.deepEqual(names(found), ['BEA']);
		assert.equal(found[0]!.display_name, 'Trixie Two');
	});

	test(`at most \`max\`, ${CORD_MENTION_CANDIDATE_MAX} by default`, () => {
		const members = Array.from({ length: 20 }, (_, i) =>
			member(`user${String(i).padStart(2, '0')}`)
		);
		const found = to_cord_mention_candidates(members, 'user', null);
		assert.equal(found.length, CORD_MENTION_CANDIDATE_MAX);
		assert.equal(found[0]!.username, 'user00');
		assert.equal(to_cord_mention_candidates(members, 'user', null, 3).length, 3);
	});

	test('nothing matches, nothing offered', () => {
		assert.deepEqual(to_cord_mention_candidates([member('ada')], 'x', null), []);
	});
});
