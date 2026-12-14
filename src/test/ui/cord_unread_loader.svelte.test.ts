import { assert, describe, test } from 'vitest';
import { rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { ERROR_CORD_NOT_FOUND } from '#lib/cord_action_specs.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import { CordUnreadLoader } from '#lib/ui/cord_unread_loader.svelte.ts';

import { FakeTimers } from './fake_timers.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A loader whose loads the test answers, with what it applied and dropped. */
const create = (again: () => boolean = () => false) => {
	const timers = new FakeTimers();
	const inputs = {
		cord_ids: [PORCH],
		subscribed: new Map<Uuid, number>(),
		visibility: { visible: true }
	};
	const loads: Array<{
		cord_id: Uuid;
		answer: (output: string) => void;
		fail: (e: unknown) => void;
	}> = [];
	const applied: Array<[cord_id: Uuid, output: string, heard: Array<string>]> = [];
	const dropped: Array<Array<Uuid>> = [];
	const loader = new CordUnreadLoader<string, string>({
		name: 'test',
		get_cord_ids: () => inputs.cord_ids,
		get_subscribed: () => inputs.subscribed,
		visibility: inputs.visibility,
		timers,
		load: (cord_id) =>
			new Promise((answer, fail) => {
				loads.push({ cord_id, answer, fail });
			}),
		apply: (cord_id, output, heard) => {
			applied.push([cord_id, output, [...heard]]);
			return again();
		},
		on_dropped: (cord_ids) => dropped.push([...cord_ids])
	});
	/** Subscribe `PORCH` under `token`. */
	const subscribe = (token: number): void => {
		inputs.subscribed = new Map([[PORCH, token]]);
		loader.sync();
	};
	return { timers, inputs, loads, applied, dropped, loader, subscribe };
};

describe('CordUnreadLoader', () => {
	test('loads once a subscription is answered, and again for each new one', async () => {
		const { loader, loads, applied, subscribe } = create();
		loader.sync();
		assert.strictEqual(loads.length, 0);
		subscribe(1);
		loader.sync();
		assert.strictEqual(loads.length, 1);
		loads[0]!.answer('one');
		await settle();
		assert.deepEqual(applied, [[PORCH, 'one', []]]);
		subscribe(2);
		assert.strictEqual(loads.length, 2);
	});

	test('what is heard during a load goes to its answer, and nothing heard before it', async () => {
		const { loader, loads, applied, subscribe } = create();
		subscribe(1);
		assert.isTrue(loader.hear(PORCH, 'a'));
		assert.isFalse(loader.hear(BARN, 'x'));
		loads[0]!.answer('one');
		await settle();
		loader.hear(PORCH, 'b');
		loader.load(PORCH);
		loader.hear(PORCH, 'c');
		loads[1]!.answer('two');
		await settle();
		assert.deepEqual(applied, [
			[PORCH, 'one', ['a']],
			[PORCH, 'two', ['c']]
		]);
	});

	test('one at a time, and once more for any number of asks', async () => {
		const { loader, loads, subscribe } = create();
		subscribe(1);
		loader.load(PORCH);
		loader.load(PORCH, true);
		assert.strictEqual(loads.length, 1);
		loads[0]!.answer('one');
		await settle();
		assert.strictEqual(loads.length, 2);
		loads[1]!.answer('two');
		await settle();
		assert.strictEqual(loads.length, 2);
	});

	test('loads again when applying the answer asks to', async () => {
		const answers = [true, false];
		const { loads, subscribe } = create(() => answers.shift()!);
		subscribe(1);
		loads[0]!.answer('one');
		await settle();
		assert.strictEqual(loads.length, 2);
		loads[1]!.answer('two');
		await settle();
		assert.strictEqual(loads.length, 2);
	});

	test('a failure waits, and only what is worth it loads sooner', async () => {
		const { timers, inputs, loader, loads, subscribe } = create();
		subscribe(1);
		loads[0]!.fail(new Error('lost'));
		await settle();
		loader.load(PORCH);
		assert.strictEqual(loads.length, 1, 'an ask waits for the try');
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(loads.length, 2);
		loads[1]!.fail(new Error('lost'));
		await settle();
		inputs.visibility.visible = false;
		loader.sync();
		inputs.visibility.visible = true;
		loader.sync();
		assert.strictEqual(loads.length, 3, 'coming back into view does not');
		assert.strictEqual(timers.pending_count, 0);
	});

	test('a failure under a newer subscription loads at once', async () => {
		const { loads, subscribe } = create();
		subscribe(1);
		subscribe(2);
		loads[0]!.fail(new Error('lost'));
		await settle();
		assert.strictEqual(loads.length, 2);
	});

	test("being out of the cord isn't tried again", async () => {
		const { timers, loads, subscribe } = create();
		subscribe(1);
		loads[0]!.fail(rpc_error(ERROR_CORD_NOT_FOUND));
		await settle();
		assert.strictEqual(timers.pending_count, 0);
	});

	test('a cord that leaves the rail is told of, its answer dropped', async () => {
		const { inputs, loader, loads, applied, dropped, subscribe } = create();
		subscribe(1);
		inputs.cord_ids = [BARN];
		loader.sync();
		assert.deepEqual(dropped, [[PORCH]]);
		assert.isFalse(loader.has(PORCH));
		loads[0]!.answer('late');
		await settle();
		assert.strictEqual(applied.length, 0);
	});

	test('a reset drops the answer on its way and loads afresh', async () => {
		const { loader, loads, applied, subscribe } = create();
		subscribe(1);
		loader.reset();
		assert.strictEqual(loads.length, 2);
		loads[0]!.answer('old');
		loads[1]!.answer('new');
		await settle();
		assert.deepEqual(applied, [[PORCH, 'new', []]]);
	});
});
