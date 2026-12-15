import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_NOT_FOUND,
	type CordJson,
	type CordMemberJson
} from '#lib/cord_action_specs.ts';
import type { CordRole } from '#lib/cord_roles.ts';
import { CordPageState } from '#lib/ui/cord_page_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

const PORCH_ID = '11111111-1111-4111-8111-111111111111' as Uuid;
const YARD_ID = '22222222-2222-4222-8222-222222222222' as Uuid;
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const CYD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' as Uuid;
const DOV = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' as Uuid;

const cord = (id: Uuid, name: string, role: CordRole): CordJson => ({
	id,
	name,
	role,
	approval_required: false,
	created_at: '2026-01-01T00:00:00Z'
});

const member = (actor_id: Uuid, role: CordRole): CordMemberJson => ({
	actor_id,
	username: 'alice',
	display_name: null,
	role
});

/** A `CordPageState` whose route and viewer the test moves, over the given API methods. */
const create_page = (methods: Record<string, (input: any) => Promise<unknown>>) => {
	const route: { cord_id: Uuid | undefined; actor_id: Uuid | null } = $state({
		cord_id: PORCH_ID,
		actor_id: ALICE
	});
	const cord_page = new CordPageState({
		api: create_stub_api<ThrowingApi<FrontendActionsApi>>(methods),
		get_cord_id: () => route.cord_id,
		get_self_actor_id: () => route.actor_id
	});
	return { cord_page, route };
};

describe('CordPageState', () => {
	test('a malformed id reads as not found without a request', () => {
		const { cord_page, route } = create_page({});
		route.cord_id = undefined;
		assert.isTrue(cord_page.not_found);
		assert.isUndefined(cord_page.role);
		assert.isFalse(cord_page.can_manage);
	});

	test('a cord the server doesn’t find reads as not found only while the route names it', async () => {
		const { cord_page, route } = create_page({
			cord_get: () => Promise.reject(rpc_error(ERROR_CORD_NOT_FOUND))
		});
		assert.isFalse(cord_page.not_found, 'nothing loaded yet');
		await cord_page.cord_state.fetch(PORCH_ID);
		assert.isTrue(cord_page.not_found);
		route.cord_id = YARD_ID;
		assert.isFalse(
			cord_page.not_found,
			'a failed load of another cord says nothing about this one'
		);
	});

	test('a failure for another reason isn’t a not found', async () => {
		const { cord_page } = create_page({
			cord_get: () => Promise.reject(new Error('unreachable'))
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		assert.isTrue(cord_page.cord_state.load.failed);
		assert.isFalse(cord_page.not_found);
	});

	test('the role comes from the cord until this cord’s member list loads, then from the list', async () => {
		let members = [member(ALICE, 'cord_steward')];
		const { cord_page } = create_page({
			cord_get: (input: { cord_id: Uuid }) =>
				Promise.resolve({ cord: cord(input.cord_id, 'the porch', 'cord_member') }),
			cord_member_list: () => Promise.resolve({ members })
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		assert.strictEqual(cord_page.cord?.name, 'the porch');
		assert.isFalse(cord_page.members_loaded);
		assert.strictEqual(cord_page.role, 'cord_member');
		assert.isFalse(cord_page.can_manage);

		await cord_page.members_state.fetch(PORCH_ID);
		assert.isTrue(cord_page.members_loaded);
		assert.strictEqual(cord_page.role, 'cord_steward', 'the list shows a role change at once');
		assert.isTrue(cord_page.can_manage);

		members = [];
		await cord_page.members_state.fetch(PORCH_ID);
		assert.strictEqual(cord_page.role, 'cord_member', 'a list without the viewer falls back');
	});

	test('a member list left from another cord says nothing about this one', async () => {
		const { cord_page, route } = create_page({
			cord_get: (input: { cord_id: Uuid }) =>
				Promise.resolve({ cord: cord(input.cord_id, 'a cord', 'cord_member') }),
			cord_member_list: () => Promise.resolve({ members: [member(ALICE, 'cord_owner')] })
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		await cord_page.members_state.fetch(PORCH_ID);
		assert.strictEqual(cord_page.role, 'cord_owner');

		route.cord_id = YARD_ID;
		await cord_page.cord_state.fetch(YARD_ID);
		assert.strictEqual(cord_page.cord?.id, YARD_ID);
		assert.isFalse(cord_page.members_loaded);
		assert.strictEqual(
			cord_page.role,
			'cord_member',
			'the porch’s list doesn’t speak for the yard'
		);
	});

	test('moving the route to another cord drops the last one before any fetch', async () => {
		const { cord_page, route } = create_page({
			cord_get: (input: { cord_id: Uuid }) =>
				Promise.resolve({ cord: cord(input.cord_id, 'the porch', 'cord_owner') }),
			cord_member_list: () => Promise.resolve({ members: [member(ALICE, 'cord_owner')] })
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		await cord_page.members_state.fetch(PORCH_ID);
		assert.strictEqual(cord_page.role, 'cord_owner');
		assert.isTrue(cord_page.can_manage);

		route.cord_id = YARD_ID;
		assert.isNull(cord_page.cord, 'the porch doesn’t show under the yard');
		assert.isFalse(cord_page.members_loaded);
		assert.isUndefined(cord_page.role);
		assert.isFalse(cord_page.can_manage);
		assert.isFalse(cord_page.not_found);
		assert.isFalse(cord_page.load_failed);
	});

	test('a failed load of another cord isn’t this one’s', async () => {
		const { cord_page, route } = create_page({
			cord_get: () => Promise.reject(new Error('unreachable'))
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		assert.isTrue(cord_page.load_failed);
		route.cord_id = YARD_ID;
		assert.isFalse(cord_page.load_failed);
	});

	test('fetch_members sends one request while one for the cord is running', async () => {
		let calls = 0;
		const { cord_page } = create_page({
			cord_member_list: () => {
				calls++;
				return Promise.resolve({ members: [member(ALICE, 'cord_owner')] });
			}
		});
		const first = cord_page.fetch_members(PORCH_ID);
		const second = cord_page.fetch_members(PORCH_ID);
		await Promise.all([first, second]);
		assert.strictEqual(calls, 1);
		assert.strictEqual(cord_page.members_state.loaded_cord_id, PORCH_ID);

		await cord_page.fetch_members(PORCH_ID);
		assert.strictEqual(calls, 2, 'a settled list refreshes');
		await cord_page.fetch_members(YARD_ID);
		assert.strictEqual(calls, 3, 'another cord’s list loads');
	});

	test('the viewer’s role follows who the viewer is', async () => {
		const { cord_page, route } = create_page({
			cord_get: () => Promise.resolve({ cord: cord(PORCH_ID, 'the porch', 'cord_member') }),
			cord_member_list: () => Promise.resolve({ members: [member(ALICE, 'cord_owner')] })
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		await cord_page.members_state.fetch(PORCH_ID);
		assert.strictEqual(cord_page.self_actor_id, ALICE);
		assert.strictEqual(cord_page.role, 'cord_owner');
		route.actor_id = null;
		assert.isNull(cord_page.self_actor_id);
		assert.strictEqual(cord_page.role, 'cord_member');
	});
});

describe('CordPageState.ensure_actors', () => {
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

	/**
	 * The porch open with a list of `loaded`, its later member lists answered by
	 * hand, in call order.
	 */
	const open_porch = async (loaded: Array<Uuid> = [ALICE]) => {
		const lists: Array<{
			cord_id: Uuid;
			answer: (actor_ids: Array<Uuid>) => Promise<unknown>;
			fail: () => Promise<unknown>;
		}> = [];
		const { cord_page, route } = create_page({
			cord_get: (input: { cord_id: Uuid }) =>
				Promise.resolve({ cord: cord(input.cord_id, 'a cord', 'cord_member') }),
			cord_member_list: (input: { cord_id: Uuid }) =>
				new Promise((resolve, reject) => {
					lists.push({
						cord_id: input.cord_id,
						answer: (actor_ids) => {
							resolve({
								members: actor_ids.map((id) => ({
									...member(id, 'cord_member'),
									username: `user_${id[0]}`
								}))
							});
							return settle();
						},
						fail: () => {
							reject(new Error('unreachable'));
							return settle();
						}
					});
				})
		});
		await cord_page.cord_state.fetch(PORCH_ID);
		const fetched = cord_page.fetch_members(PORCH_ID);
		await lists[0]!.answer(loaded);
		await fetched;
		const name = (actor_id: Uuid | null): string => cord_page.actor_name(actor_id).text;
		return { cord_page, route, lists, name };
	};

	test('one who joined since the list loaded is loaded, "someone" until then', async () => {
		const { cord_page, lists, name } = await open_porch();
		assert.strictEqual(name(BEA), 'a former member');
		cord_page.ensure_actors(PORCH_ID, [ALICE, BEA]);
		assert.strictEqual(name(BEA), 'someone');
		await settle();
		assert.strictEqual(lists.length, 2);
		await lists[1]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
		cord_page.ensure_actors(PORCH_ID, [ALICE, BEA]);
		await settle();
		assert.strictEqual(lists.length, 2);
	});

	test('one no load finds is a former member, asked for once', async () => {
		const { cord_page, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		await lists[1]!.answer([ALICE]);
		assert.strictEqual(name(BEA), 'a former member');
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		cord_page.ensure_actors(PORCH_ID, [BEA, BEA]);
		await settle();
		assert.strictEqual(lists.length, 2);
		// and another is still looked for
		cord_page.ensure_actors(PORCH_ID, [BEA, CYD]);
		assert.strictEqual(name(BEA), 'a former member');
		await settle();
		assert.strictEqual(lists.length, 3);
	});

	test('a burst shares one load, and those seen while it runs the next', async () => {
		const { cord_page, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		cord_page.ensure_actors(PORCH_ID, [BEA, CYD]);
		await settle();
		assert.strictEqual(lists.length, 2);
		// read before he joined, so it says nothing of him
		cord_page.ensure_actors(PORCH_ID, [BEA, CYD, DOV]);
		await settle();
		assert.strictEqual(lists.length, 2);
		await lists[1]!.answer([ALICE, BEA, CYD]);
		assert.strictEqual(name(BEA), 'user_b');
		assert.strictEqual(name(DOV), 'someone');
		assert.strictEqual(lists.length, 3);
		await lists[2]!.answer([ALICE, BEA, CYD, DOV]);
		assert.strictEqual(name(DOV), 'user_d');
		await settle();
		assert.strictEqual(lists.length, 3);
	});

	test('a purged account, the viewer, and members held ask for nothing', async () => {
		const { cord_page, lists } = await open_porch([BEA]);
		cord_page.ensure_actors(PORCH_ID, [null, ALICE, BEA]);
		await settle();
		assert.strictEqual(lists.length, 1);
	});

	test('a load already running may hold them, so it’s waited for, not cut short', async () => {
		const { cord_page, lists, name } = await open_porch();
		const fetched = cord_page.fetch_members(PORCH_ID);
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		assert.strictEqual(lists.length, 2);
		await lists[1]!.answer([ALICE, BEA]);
		await fetched;
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(name(BEA), 'user_b');
	});

	test('a load already running that lacks them was read too early to say', async () => {
		const { cord_page, lists, name } = await open_porch();
		void cord_page.fetch_members(PORCH_ID);
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await lists[1]!.answer([ALICE]);
		assert.strictEqual(name(BEA), 'someone');
		assert.strictEqual(lists.length, 3);
		await lists[2]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
	});

	test('a load that another supersedes is read again', async () => {
		const { cord_page, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		void cord_page.members_state.fetch(PORCH_ID);
		await lists[1]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'someone');
		await lists[2]!.answer([ALICE]);
		assert.strictEqual(name(BEA), 'someone');
		assert.strictEqual(lists.length, 4);
		await lists[3]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
		assert.strictEqual(lists.length, 4);
	});

	test('one named again while a load for them runs is answered by it', async () => {
		const { cord_page, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await lists[1]!.answer([ALICE]);
		assert.strictEqual(name(BEA), 'a former member');
		assert.strictEqual(lists.length, 2);
	});

	test('a cord moved on from isn’t loaded over the next one', async () => {
		const { cord_page, route, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		route.cord_id = YARD_ID;
		void cord_page.fetch_members(YARD_ID);
		await lists[2]!.answer([ALICE]);
		await lists[1]!.answer([ALICE]);
		assert.strictEqual(lists.length, 3);
		assert.strictEqual(cord_page.members_state.loaded_cord_id, YARD_ID);
		// nor was the answer dropped for it taken to say she isn't in the last
		route.cord_id = PORCH_ID;
		await cord_page.cord_state.fetch(PORCH_ID);
		void cord_page.fetch_members(PORCH_ID);
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await lists[3]!.answer([ALICE]);
		assert.strictEqual(lists.length, 5);
		await lists[4]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
	});

	test('the next cord’s are looked up though the last one’s load was on its way', async () => {
		const { cord_page, route, lists, name } = await open_porch();
		void cord_page.fetch_members(PORCH_ID);
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		route.cord_id = YARD_ID;
		await cord_page.cord_state.fetch(YARD_ID);
		void cord_page.fetch_members(YARD_ID);
		cord_page.ensure_actors(YARD_ID, [CYD]);
		await lists[1]!.answer([ALICE]);
		await lists[2]!.answer([ALICE]);
		assert.strictEqual(lists.length, 4);
		assert.strictEqual(lists[3]!.cord_id, YARD_ID);
		// the last cord's lookup, over now, leaves this one's running alone
		cord_page.ensure_actors(YARD_ID, [CYD]);
		await lists[3]!.answer([ALICE]);
		assert.strictEqual(name(CYD), 'a former member');
		assert.strictEqual(lists.length, 4);
	});

	test('a failed load isn’t tried again until someone’s named again', async () => {
		const { cord_page, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		await lists[1]!.fail();
		await settle();
		assert.strictEqual(lists.length, 2);
		assert.strictEqual(name(BEA), 'someone');
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		assert.strictEqual(lists.length, 3);
		await lists[2]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
	});

	test('a cord moved off and back is looked up afresh, once', async () => {
		const { cord_page, route, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		route.cord_id = YARD_ID;
		await cord_page.cord_state.fetch(YARD_ID);
		void cord_page.fetch_members(YARD_ID);
		cord_page.ensure_actors(YARD_ID, []);
		await lists[2]!.answer([ALICE]);
		await lists[1]!.answer([ALICE, BEA]);
		assert.strictEqual(lists.length, 3, 'the porch’s isn’t loaded under the yard');
		route.cord_id = PORCH_ID;
		await cord_page.cord_state.fetch(PORCH_ID);
		void cord_page.fetch_members(PORCH_ID);
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await lists[3]!.answer([ALICE]);
		assert.strictEqual(lists.length, 5);
		assert.strictEqual(lists[4]!.cord_id, PORCH_ID);
		await lists[4]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
		assert.strictEqual(lists.length, 5);
	});

	test('a former member of one cord is looked up afresh in the next', async () => {
		const { cord_page, route, lists, name } = await open_porch();
		cord_page.ensure_actors(PORCH_ID, [BEA]);
		await settle();
		await lists[1]!.answer([ALICE]);
		assert.strictEqual(name(BEA), 'a former member');
		route.cord_id = YARD_ID;
		await cord_page.cord_state.fetch(YARD_ID);
		void cord_page.fetch_members(YARD_ID);
		await lists[2]!.answer([ALICE]);
		cord_page.ensure_actors(YARD_ID, [BEA]);
		assert.strictEqual(name(BEA), 'someone');
		await settle();
		await lists[3]!.answer([ALICE, BEA]);
		assert.strictEqual(name(BEA), 'user_b');
	});
});
