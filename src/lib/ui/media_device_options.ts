/**
 * The devices the a/v check offers to pick from, in words.
 *
 * @module
 */

/** A device to pick: its id, the empty string for the browser's default. */
export interface MediaDeviceOption {
	value: string;
	label: string;
}

/**
 * The default, then each device by its name, or numbered until a permission
 * shows the names. Left out are the browser's own entry for the default, and
 * the blank one Chromium lists before a permission. Two devices of one model
 * share a name, so a repeat is numbered.
 *
 * @param devices - devices of one kind, in the browser's order
 * @param unnamed - what to call a device with no name, before its number
 */
export const to_media_device_options = (
	devices: ReadonlyArray<Pick<MediaDeviceInfo, 'deviceId' | 'label'>>,
	unnamed: string
): Array<MediaDeviceOption> => {
	const options: Array<MediaDeviceOption> = [{ value: '', label: 'default' }];
	const counts: Map<string, number> = new Map();
	for (const { deviceId, label } of devices) {
		if (!deviceId || deviceId === 'default') continue;
		// Linux lists a "Monitor of" input for every output: it records what plays
		const name = label.startsWith('Monitor of ')
			? `${label} (computer audio, not a mic)`
			: label || `${unnamed} ${options.length}`;
		const count = (counts.get(name) ?? 0) + 1;
		counts.set(name, count);
		options.push({ value: deviceId, label: count === 1 ? name : `${name} (${count})` });
	}
	return options;
};
