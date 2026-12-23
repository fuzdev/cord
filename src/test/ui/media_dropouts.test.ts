import { assert, describe, test } from 'vitest';

import { MEDIA_DROPOUT_MIN_SAMPLES, MediaDropoutScan } from '#lib/ui/media_dropouts.ts';

/** The analyser's window, and the samples new in each frame of it. */
const WINDOW = 2048;
const FRESH = 800;
/** Where one frame's fresh samples end and the next's begin. */
const EDGE = WINDOW + FRESH * 10;

/** The gaps counted over a second of signal with `gaps` of zeros in it, scanned as the mic's frames are. */
const count = (...gaps: Array<{ at: number; length: number }>): number => {
	const signal = Float32Array.from({ length: 48_000 }, (_, i) =>
		gaps.some((g) => i >= g.at && i < g.at + g.length) ? 0 : 0.1 + 0.05 * Math.sin(i)
	);
	const scan = new MediaDropoutScan();
	let total = 0;
	for (let end = WINDOW; end <= signal.length; end += FRESH) {
		const samples = signal.subarray(end - WINDOW, end);
		total += scan.scan(
			samples,
			FRESH,
			samples.some((s) => s > 0.001)
		);
	}
	return total;
};

describe('MediaDropoutScan', () => {
	test('a gap inside a frame counts once, and a shorter run of zeros not at all', () => {
		assert.strictEqual(count(), 0);
		assert.strictEqual(count({ at: EDGE + 100, length: 300 }), 1);
		assert.strictEqual(count({ at: EDGE + 100, length: MEDIA_DROPOUT_MIN_SAMPLES }), 1);
		assert.strictEqual(count({ at: EDGE + 100, length: MEDIA_DROPOUT_MIN_SAMPLES - 1 }), 0);
	});

	test('a gap that spans frames counts once', () => {
		assert.strictEqual(count({ at: EDGE - 90, length: 180 }), 1, 'too short in either frame');
		assert.strictEqual(count({ at: EDGE - 150, length: 300 }), 1, 'long enough in both');
		assert.strictEqual(count({ at: EDGE - 150, length: 1440 }), 1, 'over three frames');
		assert.strictEqual(count({ at: EDGE - 150, length: WINDOW * 3 }), 1, 'over silent frames');
	});

	test('each gap counts', () => {
		assert.strictEqual(count({ at: EDGE - 90, length: 180 }, { at: EDGE + 200, length: 180 }), 2);
	});

	test('the silence before the first signal is no gap', () => {
		assert.strictEqual(count({ at: 0, length: EDGE + 300 }), 0);
		assert.strictEqual(count({ at: 0, length: EDGE + 300 }, { at: EDGE + 500, length: 180 }), 1);
	});

	test('silence with no signal around it is no gap', () => {
		const scan = new MediaDropoutScan();
		for (let i = 0; i < 5; i++) {
			assert.strictEqual(scan.scan(new Float32Array(WINDOW), FRESH, false), 0);
		}
	});
});
