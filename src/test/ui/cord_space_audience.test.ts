import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordMemberJson } from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, CORD_OWNER, CORD_STEWARD, type CordRole } from '#lib/cord_roles.ts';
import {
	CORD_SPACE_AUDIENCE_EVERYONE_PHRASE,
	CORD_SPACE_AUDIENCE_MANAGERS_PHRASE,
	CORD_SPACE_AUDIENCE_NAMES_MAX,
	CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE,
	cord_space_member_sees,
	to_cord_space_audience,
	to_cord_space_audience_parts,
	to_cord_space_audience_phrase,
	to_cord_space_viewers
} from '#lib/ui/cord_space_audience.ts';

const id = (n: number): Uuid => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}` as Uuid;

const member = (
	n: number,
	username: string,
	role: CordRole = CORD_MEMBER,
	display_name: string | null = null
): CordMemberJson => ({ actor_id: id(n), username, display_name, role });

const ADA = member(1, 'ada', CORD_OWNER);
const BEA = member(2, 'bea');
const CYD = member(3, 'cyd', CORD_STEWARD);
const DEE = member(4, 'dee', CORD_MEMBER, 'Dee Dee');
const EVE = member(5, 'eve');
const MEMBERS = [ADA, BEA, CYD, DEE, EVE];

/** Names as parts, as the chosen are passed. */
const names = (...texts: Array<string>) => texts.map((text) => ({ text, name: text !== 'you' }));

/** The phrase from `to_cord_space_audience_parts`. */
const phrase = (...args: Parameters<typeof to_cord_space_audience_parts>): string =>
	to_cord_space_audience_phrase(to_cord_space_audience_parts(...args));

describe('to_cord_space_audience_parts', () => {
	test('an open space is everyone’s', () => {
		assert.strictEqual(phrase(false, names('bea')), 'everyone in this cord');
		assert.strictEqual(phrase(false, null), 'everyone in this cord');
	});

	test('a restricted one names its chosen, then the owners and stewards', () => {
		assert.strictEqual(phrase(true, []), "this cord's owners and stewards");
		assert.strictEqual(phrase(true, names('bea')), "bea and this cord's owners and stewards");
		assert.strictEqual(
			phrase(true, names('you', 'bea')),
			"you, bea, and this cord's owners and stewards"
		);
		const five = names('a', 'b', 'c', 'd', 'e');
		assert.strictEqual(five.length, CORD_SPACE_AUDIENCE_NAMES_MAX);
		assert.strictEqual(phrase(true, five), "a, b, c, d, e, and this cord's owners and stewards");
	});

	test('past the most it names, it counts', () => {
		const twelve = names(...Array.from({ length: 12 }, (_, i) => `m${i}`));
		assert.strictEqual(phrase(true, twelve), '12 people in this cord and its owners and stewards');
		assert.strictEqual(
			phrase(true, names('a', 'b'), 1),
			'2 people in this cord and its owners and stewards'
		);
	});

	test('unknown names still say who, without them', () => {
		assert.strictEqual(phrase(true, null), CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE);
		assert.include(CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE, CORD_SPACE_AUDIENCE_MANAGERS_PHRASE);
	});

	test('each name is a part of its own, apart from the words around it', () => {
		assert.deepEqual(to_cord_space_audience_parts(true, names('you', 'bea')), [
			{ text: 'you', name: false },
			{ text: ', ', name: false },
			{ text: 'bea', name: true },
			{ text: ', and ', name: false },
			{ text: "this cord's owners and stewards", name: false }
		]);
	});

	test('isolated, each name sits between U+2068 and U+2069, the rest as it was', () => {
		assert.strictEqual(
			to_cord_space_audience_phrase(to_cord_space_audience_parts(true, names('you', 'بيا')), true),
			"you, \u2068بيا\u2069, and this cord's owners and stewards"
		);
	});
});

describe('to_cord_space_viewers', () => {
	test('the listed plain members, you first, then the owners and stewards', () => {
		const viewers = to_cord_space_viewers(MEMBERS, [DEE.actor_id, BEA.actor_id], DEE.actor_id);
		assert.deepEqual(
			viewers.map((v) => [v.name, v.manages]),
			[
				['you', false],
				['bea', false],
				['ada', true],
				['cyd', true]
			]
		);
	});

	test('a listed steward is one of the owners and stewards, not named apart', () => {
		const viewers = to_cord_space_viewers(MEMBERS, [CYD.actor_id], null);
		assert.deepEqual(
			viewers.map((v) => v.name),
			['ada', 'cyd']
		);
	});

	test('a member is named by their display name, else their username', () => {
		const viewers = to_cord_space_viewers(MEMBERS, [DEE.actor_id], null);
		assert.strictEqual(viewers[0]!.name, 'Dee Dee');
	});
});

describe('to_cord_space_audience', () => {
	test('names the chosen from the list and the members', () => {
		const said = (...args: Parameters<typeof to_cord_space_audience>): string =>
			to_cord_space_audience_phrase(to_cord_space_audience(...args));
		assert.strictEqual(
			said({ restricted: true }, [BEA.actor_id, CYD.actor_id], MEMBERS, BEA.actor_id),
			"you and this cord's owners and stewards"
		);
		assert.strictEqual(
			said({ restricted: true }, [BEA.actor_id, DEE.actor_id], MEMBERS, null),
			"bea, Dee Dee, and this cord's owners and stewards"
		);
		assert.strictEqual(
			said({ restricted: false }, null, null, null),
			CORD_SPACE_AUDIENCE_EVERYONE_PHRASE
		);
		assert.strictEqual(
			said({ restricted: true }, [BEA.actor_id], null, null),
			CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE
		);
	});
});

describe('cord_space_member_sees', () => {
	test('everyone sees an open space; a restricted one, the listed and the managers', () => {
		const listed = new Set([BEA.actor_id]);
		assert.isTrue(cord_space_member_sees(EVE, false, listed));
		assert.isTrue(cord_space_member_sees(BEA, true, listed));
		assert.isTrue(cord_space_member_sees(ADA, true, listed));
		assert.isTrue(cord_space_member_sees(CYD, true, listed));
		assert.isFalse(cord_space_member_sees(EVE, true, listed));
	});
});
