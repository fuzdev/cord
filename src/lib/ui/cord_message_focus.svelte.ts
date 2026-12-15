/**
 * Where focus goes as a message's or a post's controls go away, shared by
 * chat's log (`CordChatSpace.svelte`) and a forum thread
 * (`CordForumThread.svelte`), and by a held post's controls
 * (`CordHoldControls.svelte`). Each sets up its effects as it's made,
 * so a component builds or calls it as it mounts.
 *
 * - **An edit** (`use_cord_edit_focus`) opens a form in its item's body. As it
 *   closes, saved or cancelled, focus that was in the form, or fell to the
 *   page's body as the form went, goes back to the item's edit button,
 *   marked `data-edit-key` with the item's key, or to `fallback` when that's
 *   gone too. Focus elsewhere stays.
 * - **A delete or a remove** (`CordDeleteFocus`) confirmed here takes its
 *   item's controls with it, the confirm's popover included, as the
 *   tombstone lands. Focus still in the item, or fallen to the page's body as
 *   the popover closed, goes to `focus_after` then, read before the update
 *   lands. A delete not confirmed here (a push, another tab's) moves nothing.
 * - **A held post decided, withdrawn, or dismissed** here
 *   (`plan_cord_hold_focus`) may take its item or the control pressed: focus
 *   goes on to the next item, else the group's heading, else the page's;
 *   a held edit withdrawn or dismissed, to its post's own controls.
 *
 * Neither has a rule a test without a page could check, so the browser
 * scripts check them.
 *
 * @module
 */

/** What `use_cord_edit_focus` needs. */
export interface CordEditFocusOptions {
	/** The key of the item open for editing, `null` with none. Reactive. */
	get_editing: () => string | null;
	/** The edit's form while it's open. */
	get_form: () => HTMLElement | undefined;
	/** Where focus goes when the edit button of the item `key` is gone too. */
	fallback: (key: string) => void;
}

/**
 * Send focus back to an item's edit button as its edit closes (the module
 * doc). Sets up effects, so a component calls it as it mounts.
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

/** What `CordDeleteFocus` needs. */
export interface CordDeleteFocusOptions {
	/** Whether the item `key` stands, is deleted, or is gone. Reactive. */
	get_state: (key: string) => CordDeleteFocusState;
	/** The item's element, holding its controls. */
	get_item: (key: string) => Element | null;
	/** Move focus once the item's tombstone has landed. */
	focus_after: (key: string) => void;
}

/** Focus out of an item's controls as a delete confirmed here lands. See the module doc. */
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
 * Plan where focus goes once a decision on a held post, or its withdrawal or
 * dismissal, started from the control `from` lands: its item, the `li`
 * holding it, may go or lose that control. Call the answer once the verb has
 * landed and the page has updated. Focus still in the item, or fallen to the
 * page's body, moves; focus elsewhere stays.
 *
 * With `own` (a withdrawal or a dismissal) the post the hold sits in, a
 * forum's `article.post` or else its `li`, may still be there: a written
 * post the hold edited. Focus goes to its edit button (marked
 * `data-edit-key`), else its first control, looked for in the post alone, so
 * never in a reply nested under it. Otherwise it goes to the next
 * item's first button (or link), else to the heading of the item's group
 * (the one before its list, or its section's), else to the page's
 * (`main h2`).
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
