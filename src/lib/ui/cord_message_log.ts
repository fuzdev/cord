/**
 * How a `CordMessageLog` keeps the reader's place as entries change: the
 * entry it keeps in view across an update, and whether an update added
 * entries above it, which the log answers by holding its distance from the
 * bottom; and how a body splits into the runs it shows, its mentions marked.
 * Pure, so it's tested without a layout.
 *
 * @module
 */

import { cord_text_mentions } from '../cord_text.ts';
import type { CordMessageLogEntry, CordMessageLogSegment } from './CordMessageLog.svelte';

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

/**
 * `body` as the runs a log shows: plain text, and each `@username`
 * (`cord_text_mentions`) whose name is in `usernames` as a mention. A name
 * the message doesn't mention (someone not in the cord, or no longer, or a
 * purged account's) stays plain, so the log marks only who it reached.
 *
 * @param usernames - the lowercased usernames of the actors it mentions
 * @returns the runs, whose texts join to `body`; `null` when nothing is marked
 */
export const to_cord_message_log_segments = (
	body: string,
	usernames: ReadonlySet<string>
): Array<CordMessageLogSegment> | null => {
	if (!usernames.size) return null;
	const segments: Array<CordMessageLogSegment> = [];
	let at = 0;
	for (const { start, end, username } of cord_text_mentions(body)) {
		if (!usernames.has(username)) continue;
		if (start > at) segments.push({ text: body.slice(at, start), mention: false });
		segments.push({ text: body.slice(start, end), mention: true });
		at = end;
	}
	if (!segments.length) return null;
	if (at < body.length) segments.push({ text: body.slice(at), mention: false });
	return segments;
};
