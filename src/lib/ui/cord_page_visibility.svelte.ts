/**
 * Whether this tab's page is visible: the document's `visibilityState`,
 * followed through `visibilitychange`. A chat space counts a message read
 * only once it has been in view while the page is visible, and the chat read
 * state reloads its counts when the page comes back into view, since another
 * tab or device may have read meanwhile.
 *
 * @module
 */

import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

/** Whether the page is visible, reactively; a test passes a plain object. */
export interface CordVisibility {
	readonly visible: boolean;
}

/**
 * The document's visibility, as reactive state. Outside a browser (a
 * prerender) it stays not visible, so nothing counts as seen there.
 */
export class CordPageVisibility implements CordVisibility {
	visible = $state.raw(false);

	constructor() {
		if (typeof document === 'undefined') return;
		const read = (): void => {
			this.visible = document.visibilityState === 'visible';
		};
		read();
		// the root layout's lives as long as the page, so it's never removed
		document.addEventListener('visibilitychange', read);
	}
}

/** Svelte context for the page's visibility, which the root layout provides. */
export const cord_page_visibility_context = create_context<CordVisibility>();
