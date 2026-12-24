import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	ERROR_CORD_MEMBER_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordMemberJson,
	type CordKnownSpace,
	type CordSpaceMemberFindOutput
} from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, CORD_OWNER } from '#lib/cord_roles.ts';
import {
	CordSpaceAudienceState,
	to_cord_space_change_key
} from '#lib/ui/cord_space_audience_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';
import { create_space } from './cord_fixtures.ts';
import { hold_calls } from './held_calls_test_helpers.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const HEARTH = '10000000-0000-4000-8000-000000000001' as Uuid;
const LOFT = '10000000-0000-4000-8000-000000000002' as Uuid;
const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const DEE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' as Uuid;

type Api = ThrowingApi<FrontendActionsApi>;

/** A list API whose answers the test gives by hand, in call order. */
const create_held_api = () => {
	const finds = hold_calls(['cord_space_member_find']);
	const changes = hold_calls(['cord_space_member_add', 'cord_space_member_remove']);
	return {
		api: create_stub_api<Api>({ ...finds.methods, ...changes.methods }),
		finds: finds.calls,
		changes: changes.calls
	};
};

const restricted = (...actor_ids: Array<Uuid>): CordSpaceMemberFindOutput => ({
	restricted: true,
	actor_ids
});

const space = (id: Uuid, restricted = true): CordKnownSpace =>
	create_space(id, { cord_id: PORCH, kind: 'chat', restricted });

const MEMBERS: Array<CordMemberJson> = [
	{ actor_id: ADA, username: 'ada', display_name: null, role: CORD_OWNER },
	{ actor_id: BEA, username: 'bea', display_name: null, role: CORD_MEMBER },
	{ actor_id: DEE, username: 'dee', display_name: null, role: CORD_MEMBER }
];

/** A state with `HEARTH`'s list loaded as `output`. */
const loaded = async (output: CordSpaceMemberFindOutput = restricted(BEA)) => {
	const held = create_held_api();
	const audience = new CordSpaceAudienceState({ api: held.api });
	audience.ensure(PORCH, HEARTH);
	held.finds[0]!.answer(output);
	await wait();
	return { ...held, audience };
};

describe('CordSpaceAudienceState', () => {
	test('ensure loads a list once, and holds it', async () => {
		const { audience, finds } = await loaded();
		assert.deepEqual(finds[0]!.input, { cord_id: PORCH, space_id: HEARTH });
		assert.deepEqual(audience.get(HEARTH), { cord_id: PORCH, actor_ids: [BEA] });
		audience.ensure(PORCH, HEARTH);
		assert.strictEqual(finds.length, 1, 'held, so not loaded again');
	});

	test('a list refused as gone is dropped; refused otherwise, it stays', async () => {
		const { audience, finds } = await loaded();
		void audience.fetch(PORCH, HEARTH);
		finds[1]!.fail(rpc_error('rate_limited'));
		await wait();
		assert.isDefined(audience.get(HEARTH));
		void audience.fetch(PORCH, HEARTH);
		finds[2]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await wait();
		assert.isUndefined(audience.get(HEARTH));
	});

	test('a burst of reload_cord runs at most twice, the second after the first', async () => {
		const { audience, finds } = await loaded();
		const reloads = [
			audience.reload_cord(PORCH),
			audience.reload_cord(PORCH),
			audience.reload_cord(PORCH)
		];
		assert.strictEqual(finds.length, 2, 'one round on its way');
		finds[1]!.answer(restricted(BEA));
		await wait();
		assert.strictEqual(finds.length, 3, 'one more round for the rest of the burst');
		finds[2]!.answer(restricted(DEE));
		await Promise.all(reloads);
		assert.strictEqual(finds.length, 3, 'and no more');
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [DEE]);
		void audience.reload_cord(PORCH);
		assert.strictEqual(finds.length, 4, 'a later push starts afresh');
	});

	test('reload_cord loads the lent members again too, in the same round', async () => {
		const { audience, finds } = await loaded();
		let refetches = 0;
		audience.lend_members(
			PORCH,
			() => MEMBERS,
			() => {
				refetches++;
				return Promise.resolve();
			}
		);
		const reloaded = audience.reload_cord(PORCH);
		void audience.reload_cord(BARN);
		assert.strictEqual(refetches, 1, 'another cord’s reload doesn’t load these members');
		finds[1]!.answer(restricted(BEA));
		await reloaded;
		assert.strictEqual(refetches, 1);
	});

	test('a list whose load failed is asked again on reload_cord', async () => {
		const held = create_held_api();
		const audience = new CordSpaceAudienceState({ api: held.api });
		audience.ensure(PORCH, HEARTH);
		held.finds[0]!.fail(rpc_error('rate_limited'));
		await wait();
		assert.isUndefined(audience.get(HEARTH));
		void audience.reload_cord(PORCH);
		assert.strictEqual(held.finds.length, 2, 'not stuck');
		held.finds[1]!.answer(restricted(BEA));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA]);
	});

	test('a list found gone isn’t asked again', async () => {
		const held = create_held_api();
		const audience = new CordSpaceAudienceState({ api: held.api });
		audience.ensure(PORCH, HEARTH);
		held.finds[0]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await wait();
		await audience.reload_cord(PORCH);
		assert.strictEqual(held.finds.length, 1);
	});

	test('phrase isolates names on request; parts mark them', async () => {
		const { audience } = await loaded(restricted(BEA, DEE));
		audience.lend_members(PORCH, () => MEMBERS);
		assert.strictEqual(
			audience.phrase(space(HEARTH), BEA, true),
			"you, \u2068dee\u2069, and this cord's owners and stewards"
		);
		assert.deepEqual(
			audience
				.parts(space(HEARTH), null)
				.filter((p) => p.name)
				.map((p) => p.text),
			['bea', 'dee']
		);
	});

	test('reload_cord loads again every list held for that cord, and no other', async () => {
		const { audience, finds } = await loaded();
		audience.ensure(BARN, LOFT);
		finds[1]!.answer(restricted());
		await wait();
		void audience.reload_cord(PORCH);
		assert.deepEqual(
			finds.slice(2).map((l) => l.input.space_id),
			[HEARTH]
		);
		finds[2]!.answer(restricted(BEA, DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
	});

	test('a change shows as made while on its way, and takes the list it answers', async () => {
		const { audience, changes } = await loaded();
		const added = audience.set_listed(PORCH, HEARTH, DEE, true);
		assert.strictEqual(changes[0]!.method, 'cord_space_member_add');
		assert.deepEqual(changes[0]!.input, { cord_id: PORCH, space_id: HEARTH, actor_ids: [DEE] });
		assert.isTrue(audience.is_listed(HEARTH, DEE), 'shown as made');
		assert.isTrue(audience.change.loading(to_cord_space_change_key(HEARTH, DEE)));
		changes[0]!.answer(restricted(BEA, DEE));
		assert.isTrue(await added);
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
		assert.isTrue(audience.is_listed(HEARTH, DEE));
	});

	test('a refused change goes back, keeping its words', async () => {
		const { audience, changes } = await loaded();
		const removed = audience.set_listed(PORCH, HEARTH, BEA, false);
		assert.strictEqual(changes[0]!.method, 'cord_space_member_remove');
		assert.isFalse(audience.is_listed(HEARTH, BEA));
		changes[0]!.fail(rpc_error(ERROR_CORD_MEMBER_NOT_FOUND));
		assert.isFalse(await removed);
		assert.isTrue(audience.is_listed(HEARTH, BEA), 'back as it was');
		assert.strictEqual(
			cord_error_text(audience.change.error(to_cord_space_change_key(HEARTH, BEA))),
			"They're not in this cord anymore."
		);
	});

	test('changes that overlap load the list again rather than trust an answer’s order', async () => {
		const { audience, changes, finds } = await loaded();
		const first = audience.set_listed(PORCH, HEARTH, DEE, true);
		const second = audience.set_listed(PORCH, HEARTH, BEA, false);
		// answered out of order: the later answer is the older snapshot
		changes[1]!.answer(restricted(DEE));
		await second;
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [DEE], 'kept as it comes, no flicker back');
		assert.isTrue(audience.is_listed(HEARTH, DEE), 'the change on its way draws over it');
		assert.strictEqual(finds.length, 1, 'no load while one is still on its way');
		changes[0]!.answer(restricted(BEA, DEE));
		await first;
		assert.strictEqual(finds.length, 2, 'loaded again');
		finds[1]!.answer(restricted(DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [DEE]);
	});

	test('a load answered while a change is still on its way leaves the list to that change', async () => {
		const { audience, changes, finds } = await loaded();
		void audience.fetch(PORCH, HEARTH);
		const added = audience.set_listed(PORCH, HEARTH, DEE, true);
		finds[1]!.answer(restricted(BEA)); // read before the add
		await wait();
		assert.strictEqual(finds.length, 2, 'not asked again: the change’s answer holds the list');
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA]);
		changes[0]!.answer(restricted(BEA, DEE));
		await added;
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
		assert.strictEqual(finds.length, 2);
	});

	test('a load left to a change that’s then refused is asked again', async () => {
		const { audience, changes, finds } = await loaded();
		void audience.fetch(PORCH, HEARTH);
		const removed = audience.set_listed(PORCH, HEARTH, BEA, false);
		finds[1]!.answer(restricted(BEA, DEE)); // someone else added dee
		await wait();
		assert.strictEqual(finds.length, 2, 'left to the change');
		changes[0]!.fail(rpc_error('rate_limited'));
		assert.isFalse(await removed);
		assert.strictEqual(finds.length, 3, 'the refusal holds no list, so it’s asked again');
		finds[2]!.answer(restricted(BEA, DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
	});

	test('overlapping changes whose last fails still load the list, keeping the first’s', async () => {
		const { audience, changes, finds } = await loaded();
		const first = audience.set_listed(PORCH, HEARTH, DEE, true);
		const second = audience.set_listed(PORCH, HEARTH, BEA, false);
		changes[0]!.answer(restricted(BEA, DEE));
		assert.isTrue(await first);
		changes[1]!.fail(rpc_error(ERROR_CORD_MEMBER_NOT_FOUND));
		assert.isFalse(await second);
		assert.strictEqual(finds.length, 2, 'the list loads again after the overlap');
		finds[1]!.answer(restricted(BEA, DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE], 'the first change stands');
		assert.isTrue(audience.is_listed(HEARTH, BEA), 'the failed removal goes back');
	});

	test('a load answered after a change began is asked again', async () => {
		const { audience, changes, finds } = await loaded();
		void audience.fetch(PORCH, HEARTH);
		const added = audience.set_listed(PORCH, HEARTH, DEE, true);
		changes[0]!.answer(restricted(BEA, DEE));
		await added;
		finds[1]!.answer(restricted(BEA)); // read before the add
		await wait();
		assert.strictEqual(finds.length, 3, 'asked again');
		finds[2]!.answer(restricted(BEA, DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
	});

	test('a load begun while a change is on its way is asked again once it’s answered', async () => {
		const { audience, changes, finds } = await loaded();
		const added = audience.set_listed(PORCH, HEARTH, DEE, true);
		void audience.fetch(PORCH, HEARTH);
		changes[0]!.answer(restricted(BEA, DEE));
		await added;
		finds[1]!.answer(restricted(BEA)); // read before the add
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
		assert.strictEqual(finds.length, 3, 'asked again');
		finds[2]!.answer(restricted(BEA, DEE));
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, [BEA, DEE]);
	});

	test('a load begun and answered while a change is on its way leaves the list to it', async () => {
		const { audience, changes, finds } = await loaded();
		const added = audience.set_listed(PORCH, HEARTH, DEE, true);
		void audience.fetch(PORCH, HEARTH);
		finds[1]!.answer(restricted()); // someone else took bea off
		await wait();
		assert.strictEqual(finds.length, 2, 'not asked again yet');
		changes[0]!.fail(rpc_error('rate_limited'));
		assert.isFalse(await added);
		assert.strictEqual(finds.length, 3, 'the refusal holds no list, so it’s asked again');
		finds[2]!.answer(restricted());
		await wait();
		assert.deepEqual(audience.get(HEARTH)?.actor_ids, []);
	});

	test('phrase names the list from the lent members, and only for their cord', async () => {
		const { audience } = await loaded(restricted(BEA, DEE));
		assert.strictEqual(
			audience.phrase(space(HEARTH), BEA),
			"the people chosen for it and this cord's owners and stewards",
			'no members lent yet'
		);
		const take_back = audience.lend_members(PORCH, () => MEMBERS);
		assert.strictEqual(
			audience.phrase(space(HEARTH), BEA),
			"you, dee, and this cord's owners and stewards"
		);
		assert.strictEqual(audience.phrase(space(HEARTH, false), BEA), 'everyone in this cord');
		assert.isNull(audience.members_of(BARN));
		take_back();
		assert.isNull(audience.members_of(PORCH));
	});

	test('an earlier lender taking back doesn’t take a later one’s members', () => {
		const audience = new CordSpaceAudienceState({ api: create_held_api().api });
		const first = audience.lend_members(PORCH, () => MEMBERS);
		audience.lend_members(BARN, () => []);
		first();
		assert.deepEqual(audience.members_of(BARN), []);
	});

	test('reset forgets every list and drops an answer on its way', async () => {
		const { audience, finds } = await loaded();
		void audience.fetch(PORCH, HEARTH);
		audience.reset();
		finds[1]!.answer(restricted(DEE));
		await wait();
		assert.isUndefined(audience.get(HEARTH));
	});
});
