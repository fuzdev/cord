import { assert, describe, test } from 'vitest';

import {
	CORD_CATCH_UP_RETRY_DELAY,
	CORD_CATCH_UP_RETRY_DELAY_MAX,
	CordCatchUp
} from '#lib/ui/cord_catch_up.svelte.ts';

import { FakeTimers } from './fake_timers.ts';

const GONE = new Error('gone');

/** A catch-up whose reads the test settles by hand, in call order. */
const create_held = () => {
	const reads: Array<{ signal: AbortSignal; done: () => void; fail: (error: unknown) => void }> =
		[];
	const timers = new FakeTimers();
	const stopped: Array<unknown> = [];
	const view = { ready: true };
	const catch_up = new CordCatchUp({
		read: (signal) =>
			new Promise<void>((resolve, reject) => {
				reads.push({ signal, done: resolve, fail: reject });
			}),
		is_ready: () => view.ready,
		stops: (error) => error === GONE,
		on_stopped: (error) => stopped.push(error),
		timers
	});
	return { catch_up, reads, timers, stopped, view };
};

/** Lets a read's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('CordCatchUp', () => {
	test('a success starts the backoff over', async () => {
		const { catch_up, reads, timers } = create_held();
		void catch_up.run();
		reads[0]!.fail(new Error('lost'));
		await settle();
		assert.isTrue(catch_up.retrying);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.isFalse(catch_up.retrying);
		reads[1]!.done();
		await settle();
		void catch_up.run();
		reads[2]!.fail(new Error('lost'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(reads.length, 4);
	});

	test('a read asked for meanwhile takes the retry’s place', async () => {
		const { catch_up, reads, timers } = create_held();
		void catch_up.run();
		reads[0]!.fail(new Error('lost'));
		await settle();
		void catch_up.run();
		assert.strictEqual(timers.pending_count, 0);
		reads[1]!.done();
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX);
		assert.strictEqual(reads.length, 2);
	});

	test('a stop drops the retry, and a load since starts the reads again', async () => {
		const { catch_up, reads, timers, stopped } = create_held();
		catch_up.set_subscribed(1);
		reads[0]!.fail(new Error('lost'));
		await settle();
		catch_up.stop();
		assert.strictEqual(timers.pending_count, 0);
		await catch_up.run();
		catch_up.set_subscribed(2);
		assert.strictEqual(reads.length, 1);
		// a load under an earlier subscription covers only that one
		catch_up.covered(1);
		assert.strictEqual(reads.length, 2);
		reads[1]!.fail(GONE);
		await settle();
		assert.deepEqual(stopped, [GONE]);
		assert.strictEqual(timers.pending_count, 0);
		catch_up.resume();
		assert.strictEqual(reads.length, 3);
	});

	test('a reset aborts the read and forgets what it covered, and how it had failed', async () => {
		const { catch_up, reads, timers, view } = create_held();
		catch_up.set_subscribed(1);
		reads[0]!.done();
		await settle();
		void catch_up.run();
		reads[1]!.fail(new Error('lost'));
		await settle();
		assert.strictEqual(timers.pending_count, 1);
		catch_up.reset();
		assert.strictEqual(timers.pending_count, 0);
		// loaded again, by a read begun before the subscription
		catch_up.covered(null);
		assert.strictEqual(reads.length, 3);
		reads[2]!.fail(new Error('lost'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(reads.length, 4, 'at the first delay again');
		view.ready = false;
		catch_up.reset();
		assert.isTrue(reads[3]!.signal.aborted);
		reads[3]!.fail(new Error('aborted'));
		await settle();
		assert.strictEqual(timers.pending_count, 0);
		assert.isNull(catch_up.slot.error);
	});
});
