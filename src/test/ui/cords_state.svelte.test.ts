import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	ERROR_CORD_APPROVAL_FORBIDDEN,
	ERROR_CORD_NAME_INVALID,
	type CordJson
} from '#lib/cord_action_specs.ts';
import { AdminCordsState, CordState, CordsState } from '#lib/ui/cords_state.svelte.ts';
import { CORD_SOCKET_LOST_MESSAGE, CORD_SOCKET_LOST_REASON } from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';

const cord = (name: string, role: CordJson['role'] = 'cord_owner'): CordJson =>
	({
		id: '11111111-1111-4111-8111-111111111111',
		name,
		role,
		created_at: '2026-01-01T00:00:00Z'
	}) as CordJson;

describe('CordsState', () => {
	test('fetch loads the caller’s cords', async () => {
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => Promise.resolve({ cords: [cord('the porch')] })
			})
		});
		await state.fetch();
		assert.isTrue(state.load.succeeded);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the porch']
		);
	});

	test('create_cord creates, appends to the list without a reload, and returns the new cord', async () => {
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		let finds = 0;
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_create: (input: { name: string }) => Promise.resolve({ cord: cord(input.name) }),
				cord_find: () => {
					finds++;
					return Promise.resolve({ cords: [yard] });
				}
			})
		});
		await state.fetch();
		const result = await state.create_cord('the porch');
		assert.strictEqual(result?.name, 'the porch');
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the yard', 'the porch']
		);
		assert.strictEqual(finds, 1);
	});

	test('a create during an in-flight refresh refetches, so the stale answer keeps the new cord', async () => {
		const resolvers: Array<(v: { cords: Array<CordJson> }) => void> = [];
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_create: (input: { name: string }) => Promise.resolve({ cord: cord(input.name) }),
				cord_find: () => new Promise((r) => resolvers.push(r))
			})
		});
		const refreshing = state.fetch();
		await state.create_cord('the porch');
		assert.strictEqual(resolvers.length, 2, 'the create refetches while a refresh is in flight');
		resolvers[0]!({ cords: [] });
		resolvers[1]!({ cords: [cord('the porch')] });
		await refreshing;
		await wait();
		assert.isTrue(state.load.succeeded);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the porch']
		);
	});

	test('a create whose cord a list read since already holds lists it once', async () => {
		let answer_create!: (v: { cord: CordJson }) => void;
		const listed = cord('the stoop');
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_create: () => new Promise((r) => (answer_create = r)),
				cord_find: () => Promise.resolve({ cords: [listed] })
			})
		});
		const creating = state.create_cord('the porch');
		await state.fetch();
		answer_create({ cord: cord('the porch') });
		assert.strictEqual((await creating)?.name, 'the porch');
		assert.deepEqual(state.cords, [listed], 'the copy read since stays');
	});

	test('a failed create returns undefined and keeps the error', async () => {
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_create: () => Promise.reject(new Error('forbidden'))
			})
		});
		assert.isUndefined(await state.create_cord('the porch'));
		assert.deepEqual(state.create.error, { kind: 'unexpected', message: 'forbidden' });
	});

	test('a create refused for its name shows the name rules', async () => {
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_create: () => Promise.reject(rpc_error(ERROR_CORD_NAME_INVALID))
			})
		});
		assert.isUndefined(await state.create_cord('the porch'));
		assert.match(cord_error_text(state.create.error)!, /A cord name is 1 to/);
	});

	test('put_cord replaces the cord with its id in place and leaves out one the list lacks', async () => {
		const porch = cord('the porch');
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => Promise.resolve({ cords: [porch, yard] })
			})
		});
		await state.fetch();
		state.put_cord({ ...porch, name: 'the stoop' });
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the stoop', 'the yard']
		);
		const shed = { ...cord('the shed'), id: '33333333-3333-4333-8333-333333333333' } as CordJson;
		state.put_cord(shed);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the stoop', 'the yard']
		);
	});

	test('remove_cord drops the cord with its id', async () => {
		const porch = cord('the porch');
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => Promise.resolve({ cords: [porch, yard] })
			})
		});
		await state.fetch();
		state.remove_cord(porch.id);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the yard']
		);
		const cords = state.cords;
		state.remove_cord(porch.id);
		assert.strictEqual(state.cords, cords, 'an id the list lacks leaves it as it was');
	});

	test('reset forgets the cords', async () => {
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => Promise.resolve({ cords: [cord('the porch')] })
			})
		});
		await state.fetch();
		state.reset();
		assert.deepEqual(state.cords, []);
		assert.isTrue(state.load.initial);
	});

	test('a failed refresh keeps the loaded list, and a retry keeps the error until it settles', async () => {
		let fail = false;
		let resolve_retry!: (v: { cords: Array<CordJson> }) => void;
		let retrying = false;
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => {
					if (retrying) return new Promise((r) => (resolve_retry = r));
					return fail
						? Promise.reject(new Error('unreachable'))
						: Promise.resolve({ cords: [cord('the porch')] });
				}
			})
		});
		await state.fetch();
		fail = true;
		await state.fetch();
		assert.isTrue(state.load.failed);
		assert.isTrue(state.loaded);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the porch']
		);
		retrying = true;
		const retry = state.fetch();
		assert.isTrue(state.load.loading);
		assert.deepEqual(state.load.error, { kind: 'unexpected', message: 'unreachable' });
		resolve_retry({ cords: [cord('the stoop')] });
		await retry;
		assert.isNull(state.load.error);
		assert.deepEqual(
			state.cords.map((c) => c.name),
			['the stoop']
		);
	});

	test('reset during an in-flight fetch keeps its cords out', async () => {
		let resolve_find!: (v: { cords: Array<CordJson> }) => void;
		const state = new CordsState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_find: () => new Promise((r) => (resolve_find = r))
			})
		});
		const fetching = state.fetch();
		state.reset();
		resolve_find({ cords: [cord('the porch')] });
		await fetching;
		assert.deepEqual(state.cords, []);
		assert.isFalse(state.loaded);
		assert.isTrue(state.load.initial);
	});
});

describe('CordState', () => {
	test('fetch then rename updates the loaded cord', async () => {
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.resolve({ cord: cord('the porch') }),
				cord_update: (input: { name: string }) => Promise.resolve({ cord: cord(input.name) })
			})
		});
		await state.fetch(cord('x').id);
		assert.strictEqual(state.cord?.name, 'the porch');
		assert.isTrue(await state.rename_cord('the stoop'));
		assert.strictEqual(state.cord?.name, 'the stoop');
	});

	test('a rename refused for its name shows the name rules', async () => {
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.resolve({ cord: cord('the porch') }),
				cord_update: () => Promise.reject(rpc_error(ERROR_CORD_NAME_INVALID))
			})
		});
		await state.fetch(cord('x').id);
		assert.isFalse(await state.rename_cord('the stoop'));
		assert.match(cord_error_text(state.rename.error)!, /A cord name is 1 to/);
	});

	test('a failed fetch leaves no cord', async () => {
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.reject(new Error('cord not found'))
			})
		});
		await state.fetch(cord('x').id);
		assert.isNull(state.cord);
		assert.isTrue(state.load.failed);
		assert.isFalse(await state.rename_cord('nope'), 'nothing to rename');
	});

	test('a superseded fetch keeps its cord out', async () => {
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		const resolvers: Array<(v: { cord: CordJson }) => void> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => new Promise((r) => resolvers.push(r))
			})
		});
		const first = state.fetch(cord('x').id);
		const second = state.fetch(yard.id);
		assert.strictEqual(state.cord_id, yard.id);
		resolvers[1]!({ cord: yard });
		await second;
		resolvers[0]!({ cord: cord('the porch') });
		await first;
		assert.strictEqual(state.cord?.name, 'the yard');
	});

	test('moving to another cord drops a rename of the last one', async () => {
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		let resolve_update!: (v: { cord: CordJson }) => void;
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: (input: { cord_id: string }) =>
					Promise.resolve({ cord: input.cord_id === yard.id ? yard : cord('the porch') }),
				cord_update: () => new Promise((r) => (resolve_update = r))
			})
		});
		await state.fetch(cord('x').id);
		const renaming = state.rename_cord('the stoop');
		assert.isTrue(state.rename.loading);
		await state.fetch(yard.id);
		assert.isTrue(state.rename.initial);
		resolve_update({ cord: cord('the stoop') });
		assert.isFalse(await renaming);
		assert.strictEqual(state.cord?.name, 'the yard', 'the porch’s rename stays off the yard');
	});

	test('a rename dropped by a move still tells `on_renamed`', async () => {
		const yard = { ...cord('the yard'), id: '22222222-2222-4222-8222-222222222222' } as CordJson;
		let resolve_update!: (v: { cord: CordJson }) => void;
		const renamed: Array<string> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: (input: { cord_id: string }) =>
					Promise.resolve({ cord: input.cord_id === yard.id ? yard : cord('the porch') }),
				cord_update: () => new Promise((r) => (resolve_update = r))
			}),
			on_renamed: (c) => renamed.push(c.name)
		});
		await state.fetch(cord('x').id);
		const renaming = state.rename_cord('the stoop');
		await state.fetch(yard.id);
		resolve_update({ cord: cord('the stoop') });
		assert.isFalse(await renaming);
		assert.deepEqual(renamed, ['the stoop']);
		assert.strictEqual(state.cord?.name, 'the yard');
	});

	test('a rename of the cord still shown lands in `cord`, not `on_renamed`', async () => {
		const renamed: Array<string> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.resolve({ cord: cord('the porch') }),
				cord_update: (input: { name: string }) => Promise.resolve({ cord: cord(input.name) })
			}),
			on_renamed: (c) => renamed.push(c.name)
		});
		await state.fetch(cord('x').id);
		assert.isTrue(await state.rename_cord('the stoop'));
		assert.strictEqual(state.cord?.name, 'the stoop');
		assert.deepEqual(renamed, []);
	});
});

describe('CordState approval and reload', () => {
	const approving = (approval_required: boolean): CordJson => ({
		...cord('the porch'),
		approval_required
	});

	test('set_approval lands the cord the server answers', async () => {
		const sent: Array<boolean> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.resolve({ cord: approving(true) }),
				cord_approval_set: (input: { approval_required: boolean }) => {
					sent.push(input.approval_required);
					return Promise.resolve({ cord: approving(input.approval_required) });
				}
			})
		});
		await state.fetch(cord('x').id);
		assert.isTrue(await state.set_approval(false));
		assert.deepEqual(sent, [false]);
		assert.isFalse(state.cord?.approval_required);
	});

	test('a refused flip keeps the cord as it was, its error on `approval`', async () => {
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => Promise.resolve({ cord: approving(true) }),
				cord_approval_set: () => Promise.reject(rpc_error(ERROR_CORD_APPROVAL_FORBIDDEN))
			})
		});
		await state.fetch(cord('x').id);
		assert.isFalse(await state.set_approval(false));
		assert.isTrue(state.cord?.approval_required);
		assert.strictEqual(
			cord_error_text(state.approval.error),
			"Only the cord's owners can change whether posts wait for approval."
		);
	});

	test('reload reads the cord again, keeping it shown meanwhile, and a failure changes nothing', async () => {
		const answers: Array<(v: { cord: CordJson }) => void> = [];
		let fail = false;
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () =>
					fail ? Promise.reject(new Error('down')) : new Promise((resolve) => answers.push(resolve))
			})
		});
		const fetched = state.fetch(cord('x').id);
		answers[0]!({ cord: approving(true) });
		await fetched;
		const reloaded = state.reload(cord('x').id);
		assert.isTrue(state.cord?.approval_required, 'still shown while it reads');
		answers[1]!({ cord: approving(false) });
		await reloaded;
		assert.isFalse(state.cord?.approval_required);
		fail = true;
		await state.reload(cord('x').id);
		assert.isFalse(state.cord?.approval_required);
		assert.isTrue(state.load.succeeded, 'the load shows no failure');
	});

	test('reload leaves another cord, and a cord not yet loaded, alone', async () => {
		let reads = 0;
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => {
					reads++;
					return Promise.resolve({ cord: approving(true) });
				}
			})
		});
		await state.reload(cord('x').id);
		assert.strictEqual(reads, 0);
		await state.fetch(cord('x').id);
		await state.reload('22222222-2222-4222-8222-222222222222' as CordJson['id']);
		assert.strictEqual(reads, 1);
	});

	test('a flip of this tab’s own supersedes a reload that may have read before it', async () => {
		const answers: Array<(v: { cord: CordJson }) => void> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => new Promise((resolve) => answers.push(resolve)),
				cord_approval_set: () => Promise.resolve({ cord: approving(false) })
			})
		});
		const fetched = state.fetch(cord('x').id);
		answers[0]!({ cord: approving(true) });
		await fetched;
		const reloaded = state.reload(cord('x').id);
		assert.isTrue(await state.set_approval(false));
		answers[1]!({ cord: approving(true) });
		await reloaded;
		assert.isFalse(state.cord?.approval_required, 'the older read stays out');
	});

	test('a rename of this tab’s own supersedes a reload that may have read before it', async () => {
		const answers: Array<(v: { cord: CordJson }) => void> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => new Promise((resolve) => answers.push(resolve)),
				cord_update: (input: { name: string }) => Promise.resolve({ cord: cord(input.name) })
			})
		});
		const fetched = state.fetch(cord('x').id);
		answers[0]!({ cord: cord('the porch') });
		await fetched;
		const reloaded = state.reload(cord('x').id);
		assert.isTrue(await state.rename_cord('the stoop'));
		answers[1]!({ cord: cord('the porch') });
		await reloaded;
		assert.strictEqual(state.cord?.name, 'the stoop', 'the older read stays out');
	});

	test('a load of the cord again supersedes a reload that may have read before it', async () => {
		const answers: Array<(v: { cord: CordJson }) => void> = [];
		const state = new CordState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_get: () => new Promise((resolve) => answers.push(resolve))
			})
		});
		const fetched = state.fetch(cord('x').id);
		answers[0]!({ cord: cord('the porch') });
		await fetched;
		const reloaded = state.reload(cord('x').id);
		const fetched_again = state.fetch(cord('x').id);
		answers[2]!({ cord: cord('the stoop') });
		await fetched_again;
		answers[1]!({ cord: cord('the porch') });
		await reloaded;
		assert.strictEqual(state.cord?.name, 'the stoop', 'the older read stays out');
	});
});

describe('the cord read slots', () => {
	test('show a dropped connection in cord’s words, not the error’s own text', async () => {
		const lost = () =>
			Promise.reject(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		const api = create_stub_api<ThrowingApi<FrontendActionsApi>>({
			cord_find: lost,
			cord_get: lost,
			cord_admin_find: lost
		});
		const cords = new CordsState({ api });
		await cords.fetch();
		const one = new CordState({ api });
		await one.fetch(cord('x').id);
		const admin = new AdminCordsState({ api });
		await admin.fetch();
		assert.deepEqual(
			[cords.load.error, one.load.error, admin.load.error].map((error) => cord_error_text(error)),
			[CORD_SOCKET_LOST_MESSAGE, CORD_SOCKET_LOST_MESSAGE, CORD_SOCKET_LOST_MESSAGE]
		);
	});
});
