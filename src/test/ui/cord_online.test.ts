import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordMemberJson } from '#lib/cord_action_specs.ts';
import { to_cord_online_entries } from '#lib/ui/cord_online.ts';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const CY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' as Uuid;
const DEE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' as Uuid;

const member = (actor_id: Uuid, username: string, display_name: string | null = null) =>
	({ actor_id, username, display_name, role: 'cord_member' }) as CordMemberJson;

const members = [member(ADA, 'ada'), member(BEA, 'bea', 'Beatrix'), member(CY, 'cy')];

describe('to_cord_online_entries', () => {
	test('you first, then members by name, then anyone the list lacks', () => {
		const entries = to_cord_online_entries([DEE, CY, ADA, BEA], members, ADA);
		assert.deepEqual(
			entries.map((e) => [e.actor_id, e.name.text, e.name.name]),
			[
				[ADA, 'you', false],
				[BEA, 'Beatrix', true],
				[CY, 'cy', true],
				[DEE, 'someone', false]
			]
		);
	});

	test('before the list loads, everyone but you is someone', () => {
		const entries = to_cord_online_entries([BEA, ADA], null, ADA);
		assert.deepEqual(
			entries.map((e) => e.name.text),
			['you', 'someone']
		);
	});

	test('nobody online is no one', () => {
		assert.deepEqual(to_cord_online_entries([], members, ADA), []);
	});
});
