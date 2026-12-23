/**
 * Where focus goes as a message's or a post's controls go away: as an edit
 * closes (`use_cord_edit_focus`), as a confirmed delete lands
 * (`CordDeleteFocus`), and as a held post is decided, withdrawn, or dismissed
 * (`plan_cord_hold_focus`). Each moves only focus that was in the form, item,
 * or post concerned, or that fell to the page's body. Focus elsewhere stays.
 *
 * @module
 */

export interface CordEditFocusOptions {
	/** The key of the item open for editing, `null` with none. Reactive. */
	get_editing: () => string | null;
	/** The edit's form while it's open. */
	get_form: () => HTMLElement | undefined;
	/** Moves focus when the edit button of the item `key` is gone too. */
	fallback: (key: string) => void;
}

/**
 * Send focus back to an item's edit button as its edit closes, saved or
 * cancelled. The button is found by `data-edit-key`, set to the item's key.
 * Sets up effects, so a component calls it as it mounts.
 */
export const use_cord_edit_focus = (options: CordEditFocusOptions): void => {
	const { get_editing, get_form, fallback } = options;
	let last_editing: string | null = null;
	let refocus: string | null = null;
	$effect.pre(() => {
		const editing = get_editing();
		if (last_editing !== null && editing !== last_editing) {
			// the form unmounting leaves focus on the page's body
			const active = document.activeElement;
			if (!active || active === document.body || get_form()?.contains(active)) {
				refocus = last_editing;
			}
		}
		last_editing = editing;
	});
	$effect(() => {
		// rerun as the edit changes, once its form is gone
		const editing = get_editing();
		if (refocus === null || editing === refocus) return;
		const key = refocus;
		refocus = null;
		const button = document.querySelector<HTMLElement>(`[data-edit-key="${CSS.escape(key)}"]`);
		if (button) button.focus();
		else fallback(key);
	});
};

/** Whether an item stands, has been deleted, or isn't held at all. */
export type CordDeleteFocusState = 'standing' | 'deleted' | 'missing';

export interface CordDeleteFocusOptions {
	/** Whether the item `key` stands, is deleted, or is gone. Reactive. */
	get_state: (key: string) => CordDeleteFocusState;
	/** The item's element, holding its controls. */
	get_item: (key: string) => Element | null;
	/** Move focus once the item's tombstone has landed. */
	focus_after: (key: string) => void;
}

/**
 * Moves focus out of an item's controls as a delete confirmed here
 * (`confirm`) lands and takes them with it. A delete from elsewhere (a push,
 * another tab's) moves nothing, nor does an item that goes missing rather
 * than deleted. Sets up effects, so a component builds it as it mounts.
 */
export class CordDeleteFocus {
	/** The key of the item whose delete was confirmed here and hasn't landed; `null` with none. */
	deleting: string | null = $state.raw(null);
	#refocus: string | null = null;

	constructor(options: CordDeleteFocusOptions) {
		const { get_state, get_item, focus_after } = options;
		$effect.pre(() => {
			const { deleting } = this;
			if (deleting === null) return;
			const state = get_state(deleting);
			if (state === 'standing') return;
			if (state === 'deleted') {
				const active = document.activeElement;
				if (!active || active === document.body || get_item(deleting)?.contains(active)) {
					this.#refocus = deleting;
				}
			}
			this.deleting = null;
		});
		$effect(() => {
			if (this.deleting !== null || this.#refocus === null) return;
			const key = this.#refocus;
			this.#refocus = null;
			focus_after(key);
		});
	}

	/**
	 * Run a confirmed delete of the item `key`, watching for its tombstone.
	 *
	 * @param run - the delete; resolves whether it was deleted
	 */
	confirm(key: string, run: () => Promise<boolean>): void {
		this.deleting = key;
		void run().then((done) => {
			if (!done && this.deleting === key) this.deleting = null;
		});
	}
}

/** The first button in `el`, else its first link. */
const first_control = (el: Element): HTMLElement | null =>
	el.querySelector<HTMLElement>('button') ?? el.querySelector<HTMLElement>('a[href]');

/**
 * Plan where focus goes once a held post's decision, withdrawal, or dismissal
 * lands, since its item (the `li` around `from`) may go or lose the control
 * pressed. Call this before the verb, and the function it answers once the
 * verb has landed and the page has updated.
 *
 * With `own` (a withdrawal or a dismissal) the post the hold sits in, a
 * forum's `article.post` or else its `li`, may still be there: a written
 * post the hold edited. Focus goes to its edit button (marked
 * `data-edit-key`), else its first control, looked for in the post alone, so
 * never in a reply nested under it. Otherwise it goes to the next
 * item's first button (or link), else to the heading of the item's group
 * (the one before its list, or its section's), else to the page's
 * (`main h2`).
 *
 * @param from - the element holding the control pressed, or that control
 */
export const plan_cord_hold_focus = (from: Element, own = false): (() => void) => {
	const item = from.closest('li');
	// the post itself, for a held edit: a forum's opening post has no `li`
	const own_item = own ? (from.parentElement?.closest('article.post, li') ?? item) : null;
	const list = item?.parentElement ?? null;
	const before = list?.previousElementSibling;
	const group_heading =
		(before instanceof HTMLElement && /^H[1-6]$/.test(before.tagName) ? before : null) ??
		list?.closest('section')?.querySelector<HTMLElement>('h1, h2, h3, h4, h5, h6') ??
		null;
	let next = item?.nextElementSibling ?? null;
	return () => {
		const active = document.activeElement;
		const lost = !active || active === document.body || !active.isConnected;
		if (!lost && !(item?.contains(active) ?? false) && !(own_item?.contains(active) ?? false)) {
			return;
		}
		if (own_item?.isConnected) {
			const control =
				own_item.querySelector<HTMLElement>('[data-edit-key]') ?? first_control(own_item);
			if (control) {
				control.focus();
				return;
			}
		}
		if (item?.isConnected) next = item.nextElementSibling;
		const target =
			(next?.isConnected ? first_control(next) : null) ??
			(group_heading?.isConnected ? group_heading : null) ??
			document.querySelector<HTMLElement>('main h2');
		if (!target) return;
		if (target.matches('h1, h2, h3, h4, h5, h6') && !target.hasAttribute('tabindex')) {
			target.setAttribute('tabindex', '-1');
		}
		target.focus();
	};
};
