/**
 * The edits open on the waiting page, kept by the page rather than by each
 * post's component, so an edit survives its post moving between the page's
 * sections: declined while its author types, the post leaves what waits for
 * "Not approved", and sent again it goes back, each a component of its own.
 *
 * Each entry is an edit's draft (`CordTextDraft`), the title typed for a post
 * that carries one, and where focus was in its form while it was there
 * (`focus`, the field and its selection): `CordHeldPost` opens, reads, and
 * closes it by the hold's id, and a post mounted with an entry reopens its
 * form with what was typed, focusing the field only if focus was in the form
 * as the old one went. An entry goes when its edit closes, saved or
 * cancelled, when its hold is no longer open (`keep_only`): approved,
 * withdrawn, or missing from a later read; and with the page.
 *
 * **Words not lost.** A hold can go while its edit is open: approved,
 * withdrawn in another tab, or dropped. Its form goes with it; if the title
 * or the words typed differ from what the edit opened with, both are kept
 * (`unsent`) for the page to show, to copy before leaving, as a forum thread
 * keeps what can't be posted. An edit whose save is on its way as its hold
 * goes is kept until the save settles (`settle`): landed, it goes; refused,
 * lost with the connection, or too late for its hold, it's kept the same.
 * The author's own withdrawal or dismissal pressed on this page takes its
 * edit quietly (`withdrawing`), since they chose to erase it; one that fails
 * leaves the edit as it was.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { cord_text_is_blank } from '../cord_text.ts';
import { CordTextDraft } from './cord_text_draft.svelte.ts';

/** Where focus was in an edit's form: its field's name, and the selection in it. */
export interface CordHoldEditFocus {
	field: string;
	start: number | null;
	end: number | null;
}

/** An open edit of a held post, as the page keeps it. */
export interface CordHoldEditEntry {
	readonly draft: CordTextDraft;
	/** The words it opened with, to tell what was typed. */
	readonly opened_with: string;
	/** The title it opened with, for a post that carries one. */
	readonly opened_title: string | undefined;
	/** The title typed, for a post that carries one; absent, the body's alone. */
	title: string | undefined;
	/** Where focus is in its form, `null` once it left. */
	focus: CordHoldEditFocus | null;
	/** Whether its hold went while its save was on its way, so the save's outcome decides. */
	gone: boolean;
	/** Whether its author's withdrawal or dismissal is on its way, which takes the edit quietly. */
	withdrawing: boolean;
}

/** What an edit typed and not saved keeps to copy: its title, for a post that carries one, and its words. */
export interface CordHoldEditUnsent {
	title: string | null;
	body: string;
}

/** How an edit's save settled: its words `landed`, its hold was `gone` first, or it `failed` (refused or lost). */
export type CordHoldEditOutcome = 'landed' | 'gone' | 'failed';

/** The waiting page's open edits, by hold. See the module doc. */
export class CordHoldEditDrafts {
	readonly #entries: SvelteMap<Uuid, CordHoldEditEntry> = new SvelteMap();
	/** What was typed in edits whose holds went before they were saved. */
	unsent: ReadonlyArray<CordHoldEditUnsent> = $state.raw([]);

	/** The hold's open edit, if any. */
	get(hold_id: Uuid): CordHoldEditEntry | undefined {
		return this.#entries.get(hold_id);
	}

	/** Open an edit of the hold with its words, and its title if it carries one. Untracked. */
	open(hold_id: Uuid, body: string, title?: string): CordHoldEditEntry {
		return untrack(() => {
			const entry: CordHoldEditEntry = {
				draft: new CordTextDraft({ keep: true, text: body }),
				opened_with: body,
				opened_title: title,
				title,
				focus: null,
				gone: false,
				withdrawing: false
			};
			this.#entries.set(hold_id, entry);
			return entry;
		});
	}

	/** Close the hold's edit, saved or cancelled. Untracked. */
	close(hold_id: Uuid): void {
		untrack(() => this.#entries.delete(hold_id));
	}

	/**
	 * Keep only the edits of `hold_ids`, the holds that may still be edited,
	 * keeping what was typed in a gone one's, unless it's being withdrawn,
	 * or holding one whose save is on its way until it settles (the module
	 * doc). Untracked.
	 */
	keep_only(hold_ids: ReadonlySet<Uuid>): void {
		untrack(() => {
			for (const [hold_id, entry] of this.#entries) {
				if (hold_ids.has(hold_id)) continue;
				if (entry.draft.pending && !entry.withdrawing) {
					entry.gone = true;
					continue;
				}
				this.#entries.delete(hold_id);
				if (!entry.withdrawing) this.#keep(entry);
			}
		});
	}

	/**
	 * Say how the hold's edit's save settled: landed, the edit goes; its hold
	 * gone first, what was typed is kept; failed, it's kept only if its hold
	 * went meanwhile, else the edit stays open with its words. Untracked.
	 */
	settle(hold_id: Uuid, outcome: CordHoldEditOutcome): void {
		untrack(() => {
			const entry = this.#entries.get(hold_id);
			if (!entry) return;
			if (outcome === 'failed' && !entry.gone) return;
			this.#entries.delete(hold_id);
			if (outcome !== 'landed') this.#keep(entry);
		});
	}

	/** Keep an edit's title and words to copy, if either was changed. */
	#keep(entry: CordHoldEditEntry): void {
		const { text } = entry.draft;
		const title = entry.title ?? null;
		const title_changed = title !== null && title !== entry.opened_title;
		const body_changed = !cord_text_is_blank(text) && text !== entry.opened_with;
		if (!title_changed && !body_changed) return;
		this.unsent = [...this.unsent, { title, body: text }];
	}
}
