import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { ERROR_CORD_NOT_FOUND, type CordPresenceJson } from '#lib/cord_action_specs.ts';
import {
	CordPresenceState,
	to_cord_presence_choice,
	to_cord_presence_override
} from '#lib/ui/cord_presence_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { cord_error_text } from './cord_error_text.ts';
import { hold_calls } from './held_calls_test_helpers.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;

/** Lets an answer's continuation run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A deferred answer the test resolves. */
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
};

/**
 * A server holding one setting: a get answers it, and a set applies its
 * input and answers it, unless the test holds the set's answer.
 */
const create = (initial: CordPresenceJson = { visible: false, cords: [] }) => {
	let setting = initial;
	const gets: Array<number> = [];
	const sets: Array<unknown> = [];
	const held: Array<{ release: () => void }> = [];
	let hold = false;
	const apply = (input: {
		visible?: boolean;
		cords?: Array<{ cord_id: Uuid; visible: boolean | null }>;
	}): CordPresenceJson => {
		const cords = new Map(setting.cords.map((c) => [c.cord_id, c.visible]));
		for (const c of input.cords ?? []) {
			if (c.visible === null) cords.delete(c.cord_id);
			else cords.set(c.cord_id, c.visible);
		}
		setting = {
			visible: input.visible ?? setting.visible,
			cords: [...cords].map(([cord_id, visible]) => ({ cord_id, visible }))
		};
		return setting;
	};
	const state = new CordPresenceState({
		api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
			cord_presence_get: () => {
				gets.push(gets.length);
				return Promise.resolve(setting);
			},
			cord_presence_set: (input: any) => {
				sets.push(input);
				if (!hold) return Promise.resolve(apply(input));
				const answer = deferred<CordPresenceJson>();
				held.push({ release: () => answer.resolve(apply(input)) });
				return answer.promise;
			}
		})
	});
	return {
		state,
		gets,
		sets,
		held,
		set_hold: (h: boolean) => (hold = h),
		server: () => setting
	};
};

describe('CordPresenceState', () => {
	test('nothing is known until it loads, then the flag and overrides', async () => {
		const { state } = create({ visible: false, cords: [{ cord_id: PORCH, visible: true }] });
		assert.isFalse(state.loaded);
		assert.isNull(state.shown_in(PORCH));
		await state.fetch();
		assert.isTrue(state.loaded);
		assert.isFalse(state.visible);
		assert.isTrue(state.override(PORCH));
		assert.isNull(state.override(BARN), 'no override: it follows the flag');
		assert.isTrue(state.shown_in(PORCH), 'the override wins');
		assert.isFalse(state.shown_in(BARN), 'the flag, off by default');
	});

	test('setting the flag and an override answer the whole setting', async () => {
		const { state, sets } = create();
		await state.fetch();
		assert.isTrue(await state.set_visible(true));
		assert.isTrue(state.visible);
		assert.isTrue(state.shown_in(BARN));
		assert.isTrue(await state.set_cord(PORCH, false));
		assert.isFalse(state.shown_in(PORCH));
		assert.isTrue(await state.set_cord(PORCH, null));
		assert.isNull(state.override(PORCH), 'cleared, it follows the flag again');
		assert.isTrue(state.shown_in(PORCH));
		assert.deepEqual(sets, [
			{ visible: true },
			{ cords: [{ cord_id: PORCH, visible: false }] },
			{ cords: [{ cord_id: PORCH, visible: null }] }
		]);
	});

	test('a refused set keeps the setting and its reason, in words', async () => {
		const state = new CordPresenceState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({
				cord_presence_get: () => Promise.resolve({ visible: false, cords: [] }),
				cord_presence_set: () => Promise.reject(rpc_error(ERROR_CORD_NOT_FOUND))
			})
		});
		await state.fetch();
		assert.isFalse(await state.set_cord(PORCH, true));
		assert.isNull(state.override(PORCH));
		assert.strictEqual(
			cord_error_text(state.save_cord.error(PORCH)),
			"There's no cord here, or you're not in it."
		);
		assert.isNull(state.save.error, 'the flag’s slot is apart');
	});

	test('two sets on their way at once load the setting again once both answer', async () => {
		const { state, gets, held, set_hold, server } = create();
		await state.fetch();
		assert.strictEqual(gets.length, 1);
		set_hold(true);
		const first = state.set_visible(true);
		const second = state.set_cord(PORCH, false);
		await settle();
		// answered in reverse: the flag's answer, older on the server, lands last
		held[1]!.release();
		await settle();
		held[0]!.release();
		await Promise.all([first, second]);
		await settle();
		assert.strictEqual(gets.length, 2, 'loaded again');
		assert.deepEqual(
			{ visible: state.visible, porch: state.override(PORCH) },
			{ visible: server().visible, porch: false }
		);
	});

	test('a load answered after a set began is dropped, and asked again after it', async () => {
		const { state, gets, held, set_hold } = create();
		set_hold(true);
		const loading = state.fetch();
		const setting = state.set_visible(true);
		await loading;
		assert.isNull(state.visible, 'the load may predate the set');
		held[0]!.release();
		await setting;
		await settle();
		assert.isTrue(state.visible);
		assert.strictEqual(gets.length, 2);
	});

	test('a load begun while a set is on its way is asked again once it’s answered', async () => {
		const gets = hold_calls(['cord_presence_get']);
		const sets = hold_calls(['cord_presence_set']);
		const state = new CordPresenceState({
			api: create_stub_api<ThrowingApi<FrontendActionsApi>>({ ...gets.methods, ...sets.methods })
		});
		const setting = state.set_visible(true);
		void state.fetch();
		sets.calls[0]!.answer({ visible: true, cords: [] });
		await setting;
		gets.calls[0]!.answer({ visible: false, cords: [] }); // read before the set
		await settle();
		assert.isTrue(state.visible);
		assert.strictEqual(gets.calls.length, 2, 'asked again');
		gets.calls[1]!.answer({ visible: true, cords: [] });
		await settle();
		assert.isTrue(state.visible);
	});

	test('a reset forgets the setting, and an answer for the account before is dropped', async () => {
		const { state, held, set_hold } = create();
		await state.fetch();
		set_hold(true);
		const setting = state.set_visible(true);
		state.reset();
		held[0]!.release();
		await setting;
		assert.isFalse(state.loaded);
		assert.isNull(state.visible);
	});
});

describe('the choices', () => {
	test('each choice sets its override, and each override reads as its choice', () => {
		assert.isNull(to_cord_presence_override('follow'));
		assert.isTrue(to_cord_presence_override('shown'));
		assert.isFalse(to_cord_presence_override('hidden'));
		assert.strictEqual(to_cord_presence_choice(null), 'follow');
		assert.strictEqual(to_cord_presence_choice(true), 'shown');
		assert.strictEqual(to_cord_presence_choice(false), 'hidden');
	});
});
