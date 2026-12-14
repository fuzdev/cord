/**
 * Whether this tab's page is visible: the document's `visibilityState`,
 * followed through `visibilitychange`. What shows on a hidden page hasn't been
 * seen: a chat message or a forum's post counts as read, and a forum's marks
 * (`CordMarks`) fade, only once they've been in view while the page is
 * visible. The page coming back into view reads what may have changed
 * meanwhile: the read states what's unread (`CordUnreadLoader`), since another
 * tab or device may have read, and an open forum its threads or posts
 * (`CordCatchUp`). And as the page hides, which closing it or leaving it does
 * too, the forum posts seen and not yet sent go to the server
 * (`CordForumMarkSender`).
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
