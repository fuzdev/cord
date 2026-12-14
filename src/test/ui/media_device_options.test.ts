import { assert, describe, test } from 'vitest';

import { to_media_device_options } from '#lib/ui/media_device_options.ts';

const device = (deviceId: string, label = ''): { deviceId: string; label: string } => ({
	deviceId,
	label
});
const labels = (devices: Array<{ deviceId: string; label: string }>): Array<string> =>
	to_media_device_options(devices, 'mic').map((o) => o.label);

describe('to_media_device_options', () => {
	test('the default comes first, its value the empty string', () => {
		assert.deepEqual(to_media_device_options([device('a', 'Headset')], 'mic'), [
			{ value: '', label: 'default' },
			{ value: 'a', label: 'Headset' }
		]);
	});

	test("the browser's own default and a blank entry are left out", () => {
		assert.deepEqual(labels([device('')]), ['default']);
		assert.deepEqual(labels([device('default', 'Default - Headset'), device('a', 'Headset')]), [
			'default',
			'Headset'
		]);
	});

	test('a device with no name is numbered among those shown', () => {
		assert.deepEqual(labels([device('default'), device('a'), device('b')]), [
			'default',
			'mic 1',
			'mic 2'
		]);
	});

	test('devices sharing a name are told apart', () => {
		assert.deepEqual(labels([device('a', 'Webcam'), device('b', 'Webcam')]), [
			'default',
			'Webcam',
			'Webcam (2)'
		]);
	});

	test("an output's monitor says it isn't a mic", () => {
		assert.deepEqual(labels([device('a', 'Monitor of Speakers')]), [
			'default',
			'Monitor of Speakers (computer audio, not a mic)'
		]);
	});
});
