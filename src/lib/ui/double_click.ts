/**
 * A `mousedown` handler for an element a double click acts on: the second press
 * doesn't select words. Unlike `user-select: none`, this leaves the text
 * selectable.
 */
export const prevent_double_click_selection = (e: MouseEvent): void => {
	if (e.detail > 1) e.preventDefault();
};
