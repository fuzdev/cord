/**
 * How a `CordMessageLog` keeps the reader's place as entries change: the
 * entry it keeps in view across an update, and whether an update added
 * entries above it, which the log answers by holding its distance from the
 * bottom. Pure, so it's tested without a layout.
 *
 * @module
 */

import type { CordMessageLogEntry } from './CordMessageLog.svelte';

/**
 * The entry a log keeps its place by: the first that isn't the divider. The
 * divider moves up as earlier pages load, so keeping it would hide every page
 * loaded above it, and a log whose top stays in view would keep loading.
 *
 * @returns its key, or `undefined` for a log with none
 */
export const to_cord_message_log_kept_key = (
	entries: ReadonlyArray<CordMessageLogEntry>
): string | number | undefined => entries.find((e) => e.kind !== 'divider')?.key;

/**
 * Whether an update added entries above the one kept before it, so the log
 * holds its distance from the bottom to keep the reader where they were.
 * Counted among the entries that aren't the divider, so the divider above
 * the kept entry, or one appended below it, isn't taken for a page added.
 *
 * @param previous_kept_key - `to_cord_message_log_kept_key` before the update
 * @param entries - the entries after it
 */
export const cord_message_log_prepended = (
	previous_kept_key: string | number | undefined,
	entries: ReadonlyArray<CordMessageLogEntry>
): boolean =>
	previous_kept_key !== undefined &&
	entries.filter((e) => e.kind !== 'divider').findIndex((e) => e.key === previous_kept_key) > 0;
