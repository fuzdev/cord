/**
 * What a `CordWaitingToast.svelte` says, what a list's marks say once it's
 * pressed, and how far it moves out of the way:
 * pure, so both are tested without a layout.
 *
 * @module
 */

/** The words for `count` replies waiting on a thread's page, empty for none. */
export const to_cord_new_replies_words = (count: number): string =>
	count === 0 ? '' : count === 1 ? '1 new reply' : `${count} new replies`;

/**
 * The words for `count` threads waiting on a forum's list, empty for none:
 * new threads when every one with something new is (`count_new` of
 * `count_active`), else activity in those with something new, a mix of new
 * ones and new replies too; with nothing new in any (a pin or an unpin moved
 * them), only that the order changed.
 */
export const to_cord_new_threads_words = (
	count: number,
	count_new: number,
	count_active: number
): string => {
	if (count === 0) return '';
	if (count_active === 0) return 'the order changed';
	if (count_new === count_active) {
		return count_new === 1 ? '1 new thread' : `${count_new} new threads`;
	}
	return `new activity in ${count_active === 1 ? '1 thread' : `${count_active} threads`}`;
};

/** What the mark on a thread a press added or moved says, by whether it's brand new. */
export const to_cord_thread_mark_word = (is_new: boolean): string =>
	is_new ? 'new' : 'new replies';

/** A box's edges in the viewport, as `getBoundingClientRect` gives them. */
export type CordToastBox = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>;

/**
 * How far up a toast moves to leave `avoid` clear, in pixels: `0` when it's
 * clear of it already, and `null` when there's no room above it in view.
 *
 * @param toast - where the toast rests
 * @param avoid - what it must not cover
 * @param gap - the least space to leave between the two
 */
export const to_cord_toast_lift = (
	toast: CordToastBox,
	avoid: CordToastBox,
	gap: number
): number | null => {
	const clear =
		toast.bottom + gap <= avoid.top ||
		toast.top - gap >= avoid.bottom ||
		toast.right <= avoid.left ||
		toast.left >= avoid.right;
	if (clear) return 0;
	const lift = toast.bottom + gap - avoid.top;
	return toast.top - lift >= 0 ? lift : null;
};
