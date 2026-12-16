import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordMemberJson } from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, CORD_OWNER, CORD_STEWARD } from '#lib/cord_roles.ts';
import { CordSpaceMentions, to_cord_mention_segments } from '#lib/ui/cord_mentions.ts';
import type { CordSpaceList } from '#lib/ui/cord_space_audience_state.svelte.ts';

describe('to_cord_mention_segments', () => {
	test('marks the names it mentions and leaves the rest plain', () => {
		assert.deepEqual(to_cord_mention_segments('hi @Ada and @bea, @cyd.', new Set(['ada', 'cyd'])), [
			{ text: 'hi ', mention: false },
			{ text: '@Ada', mention: true },
			{ text: ' and @bea, ', mention: false },
			{ text: '@cyd', mention: true },
			{ text: '.', mention: false }
		]);
	});

	test('marks a name each time it is written, and its runs join to the body', () => {
		const body = '@ada, @ada_ 🌊 @ada';
		const segments = to_cord_mention_segments(body, new Set(['ada']));
		assert.deepEqual(
			segments?.filter((s) => s.mention).map((s) => s.text),
			['@ada', '@ada', '@ada']
		);
		assert.strictEqual(segments?.map((s) => s.text).join(''), body);
	});

	test('answers null when nothing is marked', () => {
		assert.isNull(to_cord_mention_segments('hi @ada', new Set()));
		assert.isNull(to_cord_mention_segments('hi @ada', new Set(['bea'])));
		assert.isNull(to_cord_mention_segments('mail ada@example.com', new Set(['example'])));
	});
});

const CORD = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const SPACE = '10000000-0000-4000-8000-000000000001' as Uuid;
const actor = (n: number): Uuid => `a0000000-0000-4000-8000-00000000000${n}` as Uuid;
const [ADA, BEA, CYD, DEE] = [actor(1), actor(2), actor(3), actor(4)];

const MEMBERS: Array<CordMemberJson> = [
	{ actor_id: ADA, username: 'ada', display_name: null, role: CORD_OWNER },
	{ actor_id: BEA, username: 'Bea', display_name: 'Bea Bee', role: CORD_MEMBER },
	{ actor_id: CYD, username: 'cyd', display_name: null, role: CORD_STEWARD },
	{ actor_id: DEE, username: 'dee', display_name: null, role: CORD_MEMBER }
];

/** Mentions over a cord whose members are `MEMBERS`, ada signed in, and what was asked of the audience. */
const create_mentions = (options: {
	loaded?: boolean;
	restricted?: boolean;
	list?: CordSpaceList | undefined;
}) => {
	const ensured: Array<[Uuid, Uuid]> = [];
	const by_id = new Map(MEMBERS.map((m) => [m.actor_id, m]));
	const mentions = new CordSpaceMentions({
		cord_page: {
			members_loaded: options.loaded ?? true,
			self_actor_id: ADA,
			members_state: {
				members: MEMBERS,
				get_member: (actor_id) => (actor_id ? by_id.get(actor_id) : undefined)
			}
		},
		audience: {
			get: () => options.list,
			ensure: (cord_id, space_id) => void ensured.push([cord_id, space_id])
		},
		get_space: () => ({ cord_id: CORD, id: SPACE, restricted: options.restricted ?? false })
	});
	return { mentions, ensured };
};

describe('CordSpaceMentions', () => {
	test('marks only the members a body reached, and nothing before the member list loads', () => {
		const { mentions } = create_mentions({});
		assert.deepEqual(
			mentions.segments('@BEA and @eve', [BEA])?.map((s) => s.mention),
			[true, false]
		);
		// a name it didn't reach stays plain
		assert.isNull(mentions.segments('@dee', [BEA]));
		assert.isNull(create_mentions({ loaded: false }).mentions.segments('@bea', [BEA]));
	});

	test('names the signed-in actor alone as you', () => {
		const { mentions } = create_mentions({});
		assert.isTrue(mentions.mentions_you([BEA, ADA]));
		assert.isFalse(mentions.mentions_you([BEA]));
	});

	test('offers every member of an open space but you, once the list loads', () => {
		assert.deepEqual(
			create_mentions({}).mentions
				.candidates('')
				.map((c) => c.username),
			['Bea', 'cyd', 'dee']
		);
		assert.deepEqual(create_mentions({ loaded: false }).mentions.candidates(''), []);
	});

	test("offers a restricted space's viewers alone, and loads its list while it's missing", async () => {
		const listed = create_mentions({
			restricted: true,
			list: { cord_id: CORD, actor_ids: [BEA] }
		});
		// bea is listed, cyd a steward who sees every space
		assert.deepEqual(
			listed.mentions.candidates('').map((c) => c.username),
			['Bea', 'cyd']
		);
		const missing = create_mentions({ restricted: true });
		assert.deepEqual(missing.mentions.candidates(''), []);
		await Promise.resolve();
		assert.deepEqual(missing.ensured, [[CORD, SPACE]]);
	});
});
