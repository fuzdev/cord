import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_MEMBER_FORBIDDEN,
	type CordBanJson,
	type CordFormerMemberJson
} from '#lib/cord_action_specs.ts';
import { CordFormerMembersState } from '#lib/ui/cord_former_members_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';

const CORD_ID = '11111111-1111-4111-8111-111111111111' as Uuid;
const OTHER_CORD_ID = '22222222-2222-4222-8222-222222222222' as Uuid;
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;

const former = (actor_id: string, username: string): CordFormerMemberJson =>
	({
		actor_id,
		username,
		display_name: null,
		role: 'cord_member',
		left_at: '2026-12-02T00:00:00Z'
	}) as CordFormerMemberJson;

const ban_of = (actor_id: string): CordBanJson =>
	({
		actor_id,
		username: 'bob',
		display_name: null,
		created_at: '2026-12-03T00:00:00Z',
		created_by: ALICE,
		banned_as: 'cord_owner'
	}) as CordBanJson;

describe('CordFormerMembersState', () => {
	test('fetch loads the former members, and a ban bans one and reloads', async () => {
		let former_members = [former(BOB, 'bob')];
		const banned: Array<{ cord_id: string; actor_id: string }> = [];
		const state = new CordFormerMembersState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_former_member_list: () => Promise.resolve({ former_members }),
				cord_member_ban: (input: { cord_id: string; actor_id: string }) => {
					banned.push(input);
					former_members = former_members.filter((f) => f.actor_id !== input.actor_id);
					return Promise.resolve({ ban: ban_of(input.actor_id) });
				}
			})
		});
		await state.fetch(CORD_ID);
		assert.strictEqual(state.loaded_cord_id, CORD_ID);
		assert.deepEqual(
			state.former_members.map((f) => f.username),
			['bob']
		);
		assert.isTrue(await state.ban_former_member(BOB));
		assert.isFalse(state.banning(BOB));
		assert.deepEqual(banned, [{ cord_id: CORD_ID, actor_id: BOB }]);
		assert.deepEqual(state.former_members, []);
	});

	test('a refused ban keeps its reason, in words, per former member', async () => {
		const state = new CordFormerMembersState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_former_member_list: () => Promise.resolve({ former_members: [former(BOB, 'bob')] }),
				cord_member_ban: () => Promise.reject(rpc_error(ERROR_CORD_MEMBER_FORBIDDEN))
			})
		});
		await state.fetch(CORD_ID);
		assert.isFalse(await state.ban_former_member(BOB));
		assert.match(cord_error_text(state.ban.error(BOB))!, /can't make that change/);
		assert.strictEqual(state.former_members.length, 1);
	});

	test("a fetch for another cord drops the last one's former members", async () => {
		const state = new CordFormerMembersState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_former_member_list: (input: { cord_id: string }) =>
					Promise.resolve({
						former_members: input.cord_id === CORD_ID ? [former(BOB, 'bob')] : []
					})
			})
		});
		await state.fetch(CORD_ID);
		assert.strictEqual(state.former_members.length, 1);
		const loading = state.fetch(OTHER_CORD_ID);
		assert.deepEqual(state.former_members, []);
		assert.isNull(state.loaded_cord_id);
		await loading;
		assert.strictEqual(state.loaded_cord_id, OTHER_CORD_ID);
	});
});
