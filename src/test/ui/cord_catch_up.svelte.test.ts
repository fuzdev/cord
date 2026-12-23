import { assert, describe, test } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	CORD_CATCH_UP_RETRY_DELAY,
	CORD_CATCH_UP_RETRY_DELAY_MAX,
	CordCatchUp
} from '#lib/ui/cord_catch_up.svelte.ts';

import { FakeTimers } from './fake_timers.ts';

const GONE = new Error('gone');

/** A catch-up whose reads the test settles by hand, in call order. */
const create_held = () => {
	const reads: Array<{
		signal: AbortSignal;
		missed_since: number | null;
		done: () => void;
		fail: (error: unknown) => void;
	}> = [];
	const timers = new FakeTimers();
	const stopped: Array<unknown> = [];
	const view = { ready: true };
	const catch_up = new CordCatchUp({
		read: (signal, missed_since) =>
			new Promise<void>((resolve, reject) => {
				reads.push({ signal, missed_since, done: resolve, fail: reject });
			}),
		is_ready: () => view.ready,
		stops: (error) => error === GONE,
		on_stopped: (error) => stopped.push(error),
		timers
	});
	return { catch_up, reads, timers, stopped, view };
};

describe('CordCatchUp', () => {
	test('a success starts the backoff over', async () => {
		const { catch_up, reads, timers } = create_held();
		void catch_up.run();
		reads[0]!.fail(new Error('lost'));
		await wait();
		assert.isTrue(catch_up.retrying);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.isFalse(catch_up.retrying);
		reads[1]!.done();
		await wait();
		void catch_up.run();
		reads[2]!.fail(new Error('lost'));
		await wait();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(reads.length, 4);
	});

	test('a read asked for meanwhile takes the retry’s place', async () => {
		const { catch_up, reads, timers } = create_held();
		void catch_up.run();
		reads[0]!.fail(new Error('lost'));
		await wait();
		void catch_up.run();
		assert.strictEqual(timers.pending_count, 0);
		reads[1]!.done();
		await wait();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY_MAX);
		assert.strictEqual(reads.length, 2);
	});

	test('a read asked for while one fails waits out the backoff, unless for a newer subscription', async () => {
		const { catch_up, reads, timers } = create_held();
		catch_up.set_subscribed(1);
		void catch_up.run();
		reads[0]!.fail(new Error('lost'));
		await wait();
		assert.strictEqual(reads.length, 1);
		assert.isTrue(catch_up.retrying);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		catch_up.set_subscribed(2);
		reads[1]!.fail(new Error('lost'));
		await wait();
		assert.strictEqual(reads.length, 3);
	});

	test('a read is told the subscription pushes may have been missed before, until one covers it', async () => {
		const { catch_up, reads } = create_held();
		void catch_up.run();
		assert.isNull(reads[0]!.missed_since, 'no subscription');
		catch_up.set_subscribed(1);
		reads[0]!.done();
		await wait();
		assert.strictEqual(reads[1]!.missed_since, 1);
		reads[1]!.done();
		await wait();
		void catch_up.run();
		assert.isNull(reads[2]!.missed_since, 'covered');
		// nothing reached the view while its space was gone, subscribed or not
		reads[2]!.fail(GONE);
		await wait();
		catch_up.resume();
		assert.strictEqual(reads[3]!.missed_since, 1);
	});

	test('a read on its way as the reads are stopped covers nothing', async () => {
		const { catch_up, reads } = create_held();
		catch_up.set_subscribed(1);
		catch_up.stop();
		reads[0]!.done();
		await wait();
		catch_up.resume();
		assert.strictEqual(reads[1]!.missed_since, 1);
		// nor when they start again before it ends
		catch_up.stop();
		catch_up.resume();
		reads[1]!.done();
		await wait();
		assert.strictEqual(reads[2]!.missed_since, 1);
	});

	test('a stop while a read runs drops the one asked for after it, and tells no failure', async () => {
		const { catch_up, reads, stopped } = create_held();
		void catch_up.run();
		void catch_up.run();
		catch_up.stop();
		reads[0]!.done();
		await wait();
		assert.strictEqual(reads.length, 1);
		assert.deepEqual(stopped, []);
	});

	test('a stop drops the retry, and a load since starts the reads again', async () => {
		const { catch_up, reads, timers, stopped } = create_held();
		catch_up.set_subscribed(1);
		reads[0]!.fail(new Error('lost'));
		await wait();
		catch_up.stop();
		assert.strictEqual(timers.pending_count, 0);
		await catch_up.run();
		catch_up.set_subscribed(2);
		assert.strictEqual(reads.length, 1);
		// a load under an earlier subscription covers only that one
		catch_up.covered(1);
		assert.strictEqual(reads.length, 2);
		reads[1]!.fail(GONE);
		await wait();
		assert.deepEqual(stopped, [GONE]);
		assert.strictEqual(timers.pending_count, 0);
		catch_up.resume();
		assert.strictEqual(reads.length, 3);
	});

	test('a reset aborts the read and forgets what it covered, and how it had failed', async () => {
		const { catch_up, reads, timers, view } = create_held();
		catch_up.set_subscribed(1);
		reads[0]!.done();
		await wait();
		void catch_up.run();
		reads[1]!.fail(new Error('lost'));
		await wait();
		assert.strictEqual(timers.pending_count, 1);
		catch_up.reset();
		assert.strictEqual(timers.pending_count, 0);
		// loaded again, by a read begun before the subscription
		catch_up.covered(null);
		assert.strictEqual(reads.length, 3);
		reads[2]!.fail(new Error('lost'));
		await wait();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(reads.length, 4, 'at the first delay again');
		view.ready = false;
		catch_up.reset();
		assert.isTrue(reads[3]!.signal.aborted);
		reads[3]!.fail(new Error('aborted'));
		await wait();
		assert.strictEqual(timers.pending_count, 0);
		assert.isNull(catch_up.slot.error);
	});
});
