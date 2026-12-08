import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { ERROR_CORD_MEMBER_FORBIDDEN, type CordBanJson } from '#lib/cord_action_specs.ts';
import { CordBansState } from '#lib/ui/cord_bans_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';

const CORD_ID = '11111111-1111-4111-8111-111111111111' as Uuid;
const OTHER_CORD_ID = '22222222-2222-4222-8222-222222222222' as Uuid;
const ALICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;

const ban = (actor_id: string, username: string): CordBanJson =>
	({
		actor_id,
		username,
		display_name: null,
		created_at: '2026-12-02T00:00:00Z',
		created_by: ALICE,
		banned_as: 'cord_owner'
	}) as CordBanJson;

describe('CordBansState', () => {
	test('fetch loads the bans, and lift lifts one and reloads', async () => {
		let bans = [ban(BOB, 'bob')];
		const lifted: Array<string> = [];
		const state = new CordBansState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_ban_list: () => Promise.resolve({ bans }),
				cord_ban_delete: (input: { actor_id: string }) => {
					lifted.push(input.actor_id);
					bans = bans.filter((b) => b.actor_id !== input.actor_id);
					return Promise.resolve({ deleted: true });
				}
			})
		});
		await state.fetch(CORD_ID);
		assert.strictEqual(state.loaded_cord_id, CORD_ID);
		assert.deepEqual(
			state.bans.map((b) => b.username),
			['bob']
		);
		assert.isTrue(await state.lift(BOB));
		assert.isFalse(state.unbanning(BOB));
		assert.deepEqual(lifted, [BOB]);
		assert.deepEqual(state.bans, []);
	});

	test('a refused lift keeps its reason, in words, per ban', async () => {
		const state = new CordBansState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_ban_list: () => Promise.resolve({ bans: [ban(BOB, 'bob')] }),
				cord_ban_delete: () => Promise.reject(rpc_error(ERROR_CORD_MEMBER_FORBIDDEN))
			})
		});
		await state.fetch(CORD_ID);
		assert.isFalse(await state.lift(BOB));
		assert.match(cord_error_text(state.unban.error(BOB))!, /can't make that change/);
	});

	test("a fetch for another cord drops the last one's bans", async () => {
		const state = new CordBansState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_ban_list: (input: { cord_id: string }) =>
					Promise.resolve({ bans: input.cord_id === CORD_ID ? [ban(BOB, 'bob')] : [] })
			})
		});
		await state.fetch(CORD_ID);
		assert.strictEqual(state.bans.length, 1);
		const loading = state.fetch(OTHER_CORD_ID);
		assert.deepEqual(state.bans, []);
		assert.isNull(state.loaded_cord_id);
		await loading;
		assert.strictEqual(state.loaded_cord_id, OTHER_CORD_ID);
	});
});
