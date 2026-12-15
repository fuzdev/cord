import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_KIND_MOUNTS_ALL,
	ERROR_CORD_APPROVAL_FORBIDDEN,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_FORBIDDEN,
	ERROR_CORD_SPACE_NAME_INVALID,
	ERROR_CORD_SPACE_NOT_FOUND,
	CordSpaceListOutput,
	type CordSpaceJson
} from '#lib/cord_action_specs.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import { CORD_SPACE_NAME_RULE } from '#lib/ui/cord_errors.ts';
import { CordSpacesState, cord_space_addable_kinds } from '#lib/ui/cord_spaces_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';
import { create_space } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const YARD = '22222222-2222-4222-8222-222222222222' as Uuid;
const HEARTH = '33333333-3333-4333-8333-333333333333' as Uuid;
const LOFT = '44444444-4444-4444-8444-444444444444' as Uuid;

const space = (id: Uuid, name: string, cord_id: Uuid = PORCH): CordSpaceJson =>
	create_space(id, { cord_id, name });

/** A space list per cord the stub API keeps, so writes show up on the next fetch. */
const create_spaces_api = (initial: Record<string, Array<CordSpaceJson>>) => {
	const by_cord = new Map(Object.entries(initial));
	const calls: Array<string> = [];
	const api = create_stub_api<ThrowingApi<FrontendActionsApi>>({
		cord_space_list: (input: { cord_id: string }) => {
			calls.push(`list:${input.cord_id}`);
			return Promise.resolve({ spaces: by_cord.get(input.cord_id) ?? [] });
		},
		cord_space_create: (input: { cord_id: string; name: string }) => {
			calls.push(`create:${input.name}`);
			const created = space(LOFT, input.name, input.cord_id as Uuid);
			by_cord.set(input.cord_id, [...(by_cord.get(input.cord_id) ?? []), created]);
			return Promise.resolve({ space: created });
		},
		cord_space_update: (input: { cord_id: string; space_id: string; name?: string }) => {
			calls.push(`update:${input.space_id}`);
			const spaces = (by_cord.get(input.cord_id) ?? []).map((s) =>
				s.id === input.space_id ? { ...s, name: input.name ?? s.name } : s
			);
			by_cord.set(input.cord_id, spaces);
			return Promise.resolve({ space: spaces.find((s) => s.id === input.space_id)! });
		},
		cord_space_delete: (input: { cord_id: string; space_id: string }) => {
			calls.push(`delete:${input.space_id}`);
			by_cord.set(
				input.cord_id,
				(by_cord.get(input.cord_id) ?? []).filter((s) => s.id !== input.space_id)
			);
			return Promise.resolve({ ok: true });
		}
	});
	return { api, calls };
};

/** A list API whose answers the test gives by hand, one per call, in call order. */
const create_held_lists = () => {
	const answers: Array<(spaces: Array<CordSpaceJson>) => void> = [];
	const cord_space_list = () =>
		new Promise<{ spaces: Array<CordSpaceJson> }>((resolve) => {
			answers.push((spaces) => resolve({ spaces }));
		});
	return { answers, cord_space_list };
};

/** Lets a load the state started on its own settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('CordSpacesState', () => {
	test('fetch loads a cord’s spaces, which answer only for that cord', async () => {
		const { api } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		assert.isNull(state.loaded_spaces(PORCH), 'nothing loaded yet');
		await state.fetch(PORCH);
		assert.isTrue(state.list.succeeded);
		assert.deepEqual(
			state.loaded_spaces(PORCH)?.map((s) => s.name),
			['hearth']
		);
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.name, 'hearth');
		assert.isNull(state.loaded_spaces(YARD));
		assert.isUndefined(state.get_space(YARD, HEARTH));
	});

	test('a space of a kind the build leaves out reads as no space', async () => {
		const table: CordSpaceJson = { ...space(YARD, 'table'), kind: 'chat' };
		const { api } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth'), table] });
		const state = new CordSpacesState({ mounts: { ...CORD_KIND_MOUNTS_ALL, chat: false }, api });
		await state.fetch(PORCH);
		assert.deepEqual(
			state.loaded_spaces(PORCH)?.map((s) => s.name),
			['hearth']
		);
		assert.isUndefined(state.get_space(PORCH, YARD));
		assert.isUndefined(state.find_loaded_space(YARD));
		const all = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await all.fetch(PORCH);
		assert.strictEqual(all.get_space(PORCH, YARD)?.kind, 'chat');
	});

	test('a space of a kind the build doesn’t know parses, and reads as no space', async () => {
		// a server newer than the build answers a kind the build has never heard of
		const { spaces } = parse_or_throw(CordSpaceListOutput, {
			spaces: [space(HEARTH, 'hearth'), { ...space(YARD, 'gallery'), kind: 'gallery' }]
		});
		const { api } = create_spaces_api({ [PORCH]: spaces });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await state.fetch(PORCH);
		assert.deepEqual(
			state.loaded_spaces(PORCH)?.map((s) => s.name),
			['hearth']
		);
		assert.isUndefined(state.get_space(PORCH, YARD));
		assert.isUndefined(state.find_loaded_space(YARD));
	});

	test('find_loaded_space looks in whichever cord’s list is loaded', async () => {
		const { api } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		assert.isUndefined(state.find_loaded_space(HEARTH), 'nothing loaded yet');
		await state.fetch(PORCH);
		assert.strictEqual(state.find_loaded_space(HEARTH)?.name, 'hearth');
		assert.isUndefined(state.find_loaded_space(YARD));
		state.reset();
		assert.isUndefined(state.find_loaded_space(HEARTH));
	});

	test('a response for a cord the state moved off is dropped', async () => {
		const finish: Record<string, () => void> = {};
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: (input: { cord_id: string }) =>
					new Promise((resolve) => {
						finish[input.cord_id] = () =>
							resolve({
								spaces: [space(HEARTH, `${input.cord_id} hearth`, input.cord_id as Uuid)]
							});
					})
			})
		});
		const porch = state.fetch(PORCH);
		const yard = state.fetch(YARD);
		finish[PORCH]!();
		await porch;
		assert.isNull(state.loaded_spaces(PORCH), 'the porch’s answer came after the move');
		assert.isNull(state.loaded_spaces(YARD));
		finish[YARD]!();
		await yard;
		assert.strictEqual(state.loaded_spaces(YARD)?.[0]?.name, `${YARD} hearth`);
	});

	test('moving to another cord forgets the last one’s list and write errors', async () => {
		const { api } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: (input) => api.cord_space_list(input),
				cord_space_update: () => Promise.reject(rpc_error(ERROR_CORD_SPACE_FORBIDDEN))
			})
		});
		await state.fetch(PORCH);
		assert.isFalse(await state.rename_space(HEARTH, 'den'));
		assert.isNotNull(state.rename.error(HEARTH));
		const moving = state.fetch(YARD);
		assert.deepEqual(state.spaces, []);
		assert.isNull(state.loaded_cord_id);
		assert.isNull(state.rename.error(HEARTH));
		await moving;
		assert.deepEqual(state.loaded_spaces(YARD), []);
	});

	test('refresh skips a load of the same cord already running', async () => {
		const { api, calls } = create_spaces_api({ [PORCH]: [] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await Promise.all([state.refresh(PORCH), state.refresh(PORCH)]);
		assert.deepEqual(calls, [`list:${PORCH}`]);
		await state.refresh(PORCH);
		assert.deepEqual(calls, [`list:${PORCH}`, `list:${PORCH}`], 'a settled load runs again');
	});

	test('create_space adds a line at the end of the list without a reload', async () => {
		const { api, calls } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await state.fetch(PORCH);
		const created = await state.create_space('line', 'loft');
		assert.strictEqual(created?.id, LOFT);
		assert.deepEqual(
			state.spaces.map((s) => s.name),
			['hearth', 'loft']
		);
		assert.deepEqual(calls, [`list:${PORCH}`, 'create:loft']);
	});

	test('create_space answers undefined for a space of a kind the build doesn’t mount', async () => {
		const { api } = create_spaces_api({ [PORCH]: [] });
		const state = new CordSpacesState({ mounts: { ...CORD_KIND_MOUNTS_ALL, line: false }, api });
		await state.fetch(PORCH);
		assert.isUndefined(await state.create_space('line', 'loft'));
		assert.isTrue(state.create.succeeded);
		assert.deepEqual(state.spaces, []);
	});

	test('a refused create maps its reason to words and changes nothing', async () => {
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [] }),
				cord_space_create: () => Promise.reject(rpc_error(ERROR_CORD_SPACE_NAME_INVALID))
			})
		});
		await state.fetch(PORCH);
		assert.isUndefined(await state.create_space('line', ' '));
		assert.strictEqual(cord_error_text(state.create.error), CORD_SPACE_NAME_RULE);
		assert.deepEqual(state.spaces, []);
	});

	test('a create that lands after a move to another cord leaves that cord’s list alone', async () => {
		let finish_create!: () => void;
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [] }),
				cord_space_create: () =>
					new Promise((resolve) => {
						finish_create = () => resolve({ space: space(LOFT, 'loft') });
					})
			})
		});
		await state.fetch(PORCH);
		const creating = state.create_space('line', 'loft');
		await state.fetch(YARD);
		finish_create();
		assert.isUndefined(await creating);
		assert.deepEqual(state.loaded_spaces(YARD), []);
	});

	test('a create that lands while a load runs reloads, so the older load can’t drop the new space', async () => {
		const lists = create_held_lists();
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: lists.cord_space_list,
				cord_space_create: () => Promise.resolve({ space: space(LOFT, 'loft') })
			})
		});
		const first = state.fetch(PORCH);
		lists.answers[0]!([]);
		await first;
		const stale = state.fetch(PORCH); // reads the list before the create
		assert.ok(await state.create_space('line', 'loft'));
		assert.strictEqual(lists.answers.length, 3, 'the create started a reload');
		lists.answers[1]!([]); // the stale answer, without the loft
		await stale;
		assert.deepEqual(
			state.loaded_spaces(PORCH)?.map((s) => s.id),
			[LOFT]
		);
		lists.answers[2]!([space(LOFT, 'loft')]);
		await settle();
		assert.deepEqual(
			state.loaded_spaces(PORCH)?.map((s) => s.id),
			[LOFT]
		);
	});

	test('rename_space replaces the space in the list', async () => {
		const { api, calls } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await state.fetch(PORCH);
		assert.isTrue(await state.rename_space(HEARTH, 'den'));
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.name, 'den');
		assert.deepEqual(calls, [`list:${PORCH}`, `update:${HEARTH}`], 'no load ran, so no reload');
	});

	test('a rename refused for a space that’s gone reloads the list', async () => {
		let lists = 0;
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () =>
					Promise.resolve({ spaces: lists++ === 0 ? [space(HEARTH, 'hearth')] : [] }),
				cord_space_update: () => Promise.reject(rpc_error(ERROR_CORD_SPACE_NOT_FOUND))
			})
		});
		await state.fetch(PORCH);
		assert.isFalse(await state.rename_space(HEARTH, 'den'));
		assert.strictEqual(
			cord_error_text(state.rename.error(HEARTH)),
			"That space is gone, or isn't open to you."
		);
		// the reload the refusal started
		await settle();
		assert.deepEqual(state.loaded_spaces(PORCH), []);
	});

	test('a rename that lands while a load runs reloads, so the older load can’t undo it', async () => {
		const lists = create_held_lists();
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: lists.cord_space_list,
				cord_space_update: () => Promise.resolve({ space: space(HEARTH, 'den') })
			})
		});
		const first = state.fetch(PORCH);
		lists.answers[0]!([space(HEARTH, 'hearth')]);
		await first;
		const stale = state.fetch(PORCH); // reads the list before the rename
		assert.isTrue(await state.rename_space(HEARTH, 'den'));
		assert.strictEqual(lists.answers.length, 3, 'the rename started a reload');
		lists.answers[1]!([space(HEARTH, 'hearth')]); // the stale answer, with the old name
		await stale;
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.name, 'den');
		lists.answers[2]!([space(HEARTH, 'den')]);
		await settle();
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.name, 'den');
	});

	test('delete_space drops the space from the list', async () => {
		const { api, calls } = create_spaces_api({
			[PORCH]: [space(HEARTH, 'hearth'), space(LOFT, 'loft')]
		});
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await state.fetch(PORCH);
		assert.isTrue(await state.delete_space(HEARTH));
		assert.deepEqual(
			state.spaces.map((s) => s.id),
			[LOFT]
		);
		assert.deepEqual(calls, [`list:${PORCH}`, `delete:${HEARTH}`], 'no load ran, so no reload');
	});

	test('a delete that lands while a load runs reloads, so the older load can’t bring it back', async () => {
		const lists = create_held_lists();
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: lists.cord_space_list,
				cord_space_delete: () => Promise.resolve({ ok: true })
			})
		});
		const first = state.fetch(PORCH);
		lists.answers[0]!([space(HEARTH, 'hearth')]);
		await first;
		const stale = state.fetch(PORCH); // reads the list before the delete
		assert.isTrue(await state.delete_space(HEARTH));
		assert.strictEqual(lists.answers.length, 3, 'the delete started a reload');
		lists.answers[1]!([space(HEARTH, 'hearth')]); // the stale answer, with the hearth
		await stale;
		assert.deepEqual(state.loaded_spaces(PORCH), []);
		lists.answers[2]!([]);
		await settle();
		assert.deepEqual(state.loaded_spaces(PORCH), []);
	});

	test('deleting a space the server no longer has counts as deleted', async () => {
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [space(HEARTH, 'hearth')] }),
				cord_space_delete: () => Promise.reject(rpc_error(ERROR_CORD_SPACE_NOT_FOUND))
			})
		});
		await state.fetch(PORCH);
		assert.isTrue(await state.delete_space(HEARTH));
		assert.deepEqual(state.spaces, []);
		assert.isNull(state.delete.error(HEARTH));
	});

	test('a delete refused for another reason keeps the space and its error', async () => {
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [space(HEARTH, 'hearth')] }),
				cord_space_delete: () => Promise.reject(rpc_error(ERROR_CORD_SPACE_FORBIDDEN))
			})
		});
		await state.fetch(PORCH);
		assert.isFalse(await state.delete_space(HEARTH));
		assert.strictEqual(state.spaces.length, 1);
		assert.strictEqual(
			cord_error_text(state.delete.error(HEARTH)),
			"Only the cord's owners and stewards can manage its spaces."
		);
	});

	test('create_space sends who sees the space: open by default, or restricted with the members chosen', async () => {
		const inputs: Array<unknown> = [];
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [] }),
				cord_space_create: (input: { cord_id: string; name: string; restricted?: boolean }) => {
					inputs.push(input);
					return Promise.resolve({
						space: { ...space(LOFT, input.name), restricted: input.restricted ?? false }
					});
				}
			})
		});
		await state.fetch(PORCH);
		await state.create_space('line', 'loft');
		const den = await state.create_space('chat', 'den', {
			restricted: true,
			actor_ids: [YARD, HEARTH]
		});
		assert.isTrue(den?.restricted);
		await state.create_space('chat', 'nook', { restricted: true, actor_ids: [] });
		assert.deepEqual(inputs, [
			{ cord_id: PORCH, kind: 'line', name: 'loft' },
			{ cord_id: PORCH, kind: 'chat', name: 'den', restricted: true, actor_ids: [YARD, HEARTH] },
			// nobody chosen is the owners' and stewards' alone, with no list to send
			{ cord_id: PORCH, kind: 'chat', name: 'nook', restricted: true }
		]);
	});

	test('set_restricted restricts or opens a space, replacing it in the list', async () => {
		const inputs: Array<unknown> = [];
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [space(HEARTH, 'hearth')] }),
				cord_space_update: (input: { space_id: string; restricted?: boolean }) => {
					inputs.push(input);
					return Promise.resolve({
						space: { ...space(HEARTH, 'hearth'), restricted: !!input.restricted }
					});
				}
			})
		});
		await state.fetch(PORCH);
		assert.isTrue(await state.set_restricted(HEARTH, true));
		assert.isTrue(state.get_space(PORCH, HEARTH)?.restricted);
		assert.isTrue(await state.set_restricted(HEARTH, false));
		assert.isFalse(state.get_space(PORCH, HEARTH)?.restricted);
		assert.deepEqual(inputs, [
			{ cord_id: PORCH, space_id: HEARTH, restricted: true },
			{ cord_id: PORCH, space_id: HEARTH, restricted: false }
		]);
	});

	test('a refused set_restricted keeps the space and its error; one gone reloads the list', async () => {
		let refusal = rpc_error(ERROR_CORD_SPACE_FORBIDDEN);
		const { api: base, calls } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: (input: { cord_id: string }) => base.cord_space_list(input),
				cord_space_update: () => Promise.reject(refusal)
			})
		});
		await state.fetch(PORCH);
		assert.isFalse(await state.set_restricted(HEARTH, true));
		assert.isFalse(state.get_space(PORCH, HEARTH)?.restricted);
		assert.isTrue(state.restrict.failed(HEARTH));
		assert.deepEqual(calls, [`list:${PORCH}`]);
		refusal = rpc_error(ERROR_CORD_SPACE_NOT_FOUND);
		assert.isFalse(await state.set_restricted(HEARTH, true));
		await settle();
		assert.deepEqual(calls, [`list:${PORCH}`, `list:${PORCH}`]);
	});

	test('set_approval sets a space’s switch, replacing it in the list; refused, it keeps it', async () => {
		const inputs: Array<unknown> = [];
		let refusal: ReturnType<typeof rpc_error> | null = null;
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: () => Promise.resolve({ spaces: [space(HEARTH, 'hearth')] }),
				cord_space_approval_set: (input: { space_id: string; approval: 'cord' | 'always' }) => {
					inputs.push(input);
					if (refusal) return Promise.reject(refusal);
					return Promise.resolve({
						space: { ...space(HEARTH, 'hearth'), approval: input.approval, posts_wait: false }
					});
				}
			})
		});
		await state.fetch(PORCH);
		assert.isTrue(await state.set_approval(HEARTH, 'always'));
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.approval, 'always');
		refusal = rpc_error(ERROR_CORD_APPROVAL_FORBIDDEN);
		assert.isFalse(await state.set_approval(HEARTH, 'cord'));
		assert.strictEqual(state.get_space(PORCH, HEARTH)?.approval, 'always');
		assert.strictEqual(
			cord_error_text(state.approval.error(HEARTH)),
			"Only the cord's owners can change whether posts wait for approval."
		);
		assert.deepEqual(inputs, [
			{ cord_id: PORCH, space_id: HEARTH, approval: 'always' },
			{ cord_id: PORCH, space_id: HEARTH, approval: 'cord' }
		]);
	});

	test('reload loads the cord the state holds again, superseding a load on its way, and leaves another cord alone', async () => {
		const held = create_held_lists();
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: held.cord_space_list
			})
		});
		const first = state.fetch(PORCH);
		held.answers[0]!([space(HEARTH, 'hearth'), space(YARD, 'yard')]);
		await first;
		void state.reload(YARD);
		assert.strictEqual(held.answers.length, 1, 'another cord’s change loads nothing');
		const older = state.refresh(PORCH);
		const newer = state.reload(PORCH);
		assert.strictEqual(held.answers.length, 3, 'reload doesn’t wait on the load on its way');
		held.answers[2]!([space(HEARTH, 'hearth')]);
		await newer;
		held.answers[1]!([space(HEARTH, 'hearth'), space(YARD, 'yard')]);
		await older;
		assert.deepEqual(
			state.spaces.map((s) => s.id),
			[HEARTH],
			'the older answer is dropped, so a space closed meanwhile stays gone'
		);
	});

	test('a burst of reloads loads at most twice, the second after the first', async () => {
		const held = create_held_lists();
		const state = new CordSpacesState({
			mounts: CORD_KIND_MOUNTS_ALL,
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_space_list: held.cord_space_list
			})
		});
		const first = state.fetch(PORCH);
		held.answers[0]!([space(HEARTH, 'hearth'), space(YARD, 'yard')]);
		await first;
		const reloads = [state.reload(PORCH), state.reload(PORCH), state.reload(PORCH)];
		assert.strictEqual(held.answers.length, 2, 'one load on its way');
		held.answers[1]!([space(HEARTH, 'hearth'), space(YARD, 'yard')]);
		await settle();
		assert.strictEqual(held.answers.length, 3, 'one more for the rest of the burst');
		held.answers[2]!([space(HEARTH, 'hearth')]);
		await Promise.all(reloads);
		assert.strictEqual(held.answers.length, 3, 'and no more');
		assert.deepEqual(
			state.spaces.map((s) => s.id),
			[HEARTH]
		);
		void state.reload(PORCH);
		assert.strictEqual(held.answers.length, 4, 'a later push starts afresh');
	});

	describe('recheck_space', () => {
		/** A state holding `PORCH`'s hearth, whose next loads the test answers. */
		const open = async () => {
			const lists: Array<{
				answer: (spaces: Array<CordSpaceJson>) => void;
				fail: (error: unknown) => void;
			}> = [];
			const timers = new FakeTimers();
			const state = new CordSpacesState({
				mounts: CORD_KIND_MOUNTS_ALL,
				timers,
				api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
					cord_space_list: () =>
						new Promise<{ spaces: Array<CordSpaceJson> }>((resolve, reject) => {
							lists.push({ answer: (spaces) => resolve({ spaces }), fail: reject });
						})
				})
			});
			const first = state.fetch(PORCH);
			lists[0]!.answer([space(HEARTH, 'hearth')]);
			await first;
			const closed = new AbortController();
			const shown = state.recheck_space(PORCH, HEARTH, closed.signal);
			return { state, lists, timers, closed, shown };
		};

		/** Let the first wait's length pass, and a load it let go be asked for. */
		const advance = async (timers: FakeTimers): Promise<void> => {
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			await settle();
		};

		test('answers whether the space is still shown, by a load of the list', async () => {
			const still = await open();
			still.lists[1]!.answer([space(HEARTH, 'hearth')]);
			assert.isTrue(await still.shown);
			const gone = await open();
			gone.lists[1]!.answer([]);
			assert.isFalse(await gone.shown);
			const out = await open();
			out.lists[1]!.fail(rpc_error(ERROR_CORD_NOT_FOUND));
			assert.isFalse(await out.shown, 'out of the cord');
			assert.strictEqual(out.timers.pending_count, 0);
		});

		test('tries a failed load again on a backoff, its error staying until one succeeds', async () => {
			const { state, lists, timers, shown } = await open();
			lists[1]!.fail(rpc_error('internal_error'));
			await settle();
			await advance(timers);
			assert.strictEqual(lists.length, 3);
			assert.isNotNull(state.list_error_for(PORCH));
			lists[2]!.fail(rpc_error('internal_error'));
			await settle();
			await advance(timers);
			assert.strictEqual(lists.length, 3, 'the wait doubled');
			await advance(timers);
			lists[3]!.answer([space(HEARTH, 'hearth')]);
			assert.isTrue(await shown);
			assert.isNull(state.list_error_for(PORCH));
		});

		test('a load a newer one supersedes says nothing, so it asks again', async () => {
			const { state, lists, timers, shown } = await open();
			void state.fetch(PORCH);
			lists[1]!.answer([space(HEARTH, 'hearth')]);
			await settle();
			await advance(timers);
			assert.strictEqual(lists.length, 4);
			lists[3]!.answer([]);
			assert.isFalse(await shown);
		});

		test('ends as its asker closes, the account changes, or the state moves to another cord', async () => {
			const closing = await open();
			closing.lists[1]!.fail(rpc_error('internal_error'));
			await settle();
			closing.closed.abort();
			assert.isFalse(await closing.shown);
			assert.strictEqual(closing.timers.pending_count, 0);

			const switching = await open();
			switching.lists[1]!.fail(rpc_error('internal_error'));
			await settle();
			switching.state.reset();
			// the next account opens the same cord
			void switching.state.fetch(PORCH);
			assert.isFalse(await switching.shown);
			assert.strictEqual(switching.timers.pending_count, 0);

			const moving = await open();
			void moving.state.fetch(YARD);
			// the load it was waiting on, aborted by the move
			moving.lists[1]!.fail(new Error('aborted'));
			assert.isFalse(await moving.shown, 'without waiting on the other cord’s load');
		});

		test('another cord’s error doesn’t stay as the state moves to it', async () => {
			const { state, lists, closed } = await open();
			lists[1]!.fail(rpc_error('internal_error'));
			await settle();
			closed.abort();
			void state.fetch(YARD);
			assert.isNull(state.list_error_for(YARD));
		});
	});

	test('reset forgets everything', async () => {
		const { api } = create_spaces_api({ [PORCH]: [space(HEARTH, 'hearth')] });
		const state = new CordSpacesState({ mounts: CORD_KIND_MOUNTS_ALL, api });
		await state.fetch(PORCH);
		state.reset();
		assert.isNull(state.cord_id);
		assert.isNull(state.loaded_spaces(PORCH));
		assert.isTrue(state.list.initial);
	});
});

describe('cord_space_addable_kinds', () => {
	test('offers the kinds the build mounts and this frontend shows, in order', () => {
		assert.deepEqual(cord_space_addable_kinds(CORD_KIND_MOUNTS_ALL), ['line', 'chat', 'forum']);
		assert.deepEqual(cord_space_addable_kinds({ line: false, chat: true, forum: false }), ['chat']);
		assert.deepEqual(cord_space_addable_kinds({ line: false, chat: false, forum: false }), []);
		// a mounted kind not shown yet isn't offered, so a build of only it offers none
		const unshown = { line: 'a room', chat: null, forum: null };
		assert.deepEqual(
			cord_space_addable_kinds({ line: false, chat: true, forum: false }, unshown),
			[]
		);
		assert.deepEqual(cord_space_addable_kinds(CORD_KIND_MOUNTS_ALL, unshown), ['line']);
		const shown = { line: 'a room', chat: 'messages', forum: 'threads' };
		assert.deepEqual(cord_space_addable_kinds(CORD_KIND_MOUNTS_ALL, shown), [
			'line',
			'chat',
			'forum'
		]);
	});
});
