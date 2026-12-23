/** How often `CordNow` moves, in ms: relative times are to the minute. */
const NOW_INTERVAL = 30_000;

/**
 * The current time, moving every 30 seconds so relative times don't stand
 * still. Create it in a component's setup, whose unmount stops it.
 */
export class CordNow {
	/** The current time, in ms since the epoch. */
	current: number = $state.raw(Date.now());

	constructor() {
		$effect(() => {
			const interval = setInterval(() => (this.current = Date.now()), NOW_INTERVAL);
			return () => clearInterval(interval);
		});
	}
}

/** `created_at` as a short local date and time without the year, for a control's accessible name. */
export const to_cord_short_time = (created_at: string): string =>
	new Date(created_at).toLocaleString(undefined, {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit'
	});
