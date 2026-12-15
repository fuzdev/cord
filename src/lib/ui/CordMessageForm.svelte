<script lang="ts">
	/**
	 * The form for writing a message, a line's text, a chat space's, and a
	 * forum's reply alike. Enter sends and Shift+Enter starts a new line. With
	 * `enter_sends` off, as a forum's longer posts have it, Enter starts a new
	 * line and Ctrl+Enter (Cmd+Enter on a Mac) sends (`is_key_send`), and the
	 * field says so (`aria-keyshortcuts`). The draft is a
	 * `CordTextDraft`: it clears once `send` takes the text, a refusal that
	 * never reached the log keeps it with the words for why, and a send that
	 * fails gives it back while the field is empty. A counter shows only near
	 * `max`.
	 *
	 * The same form edits a chat message, over a draft that keeps its text
	 * until the edit settles (`CordTextDraft`'s `keep`): `submit_label` and
	 * `label` name it, it shows "saving…" while the edit is on its way, and
	 * with `oncancel` Escape and a cancel button close it. `autofocus`
	 * focuses the field as it mounts, the caret at its end.
	 *
	 * With `mention_candidates`, typing an `@username` where a mention can
	 * start offers the matching members (`cord_mention_picker.ts`'s rules, in a
	 * `CordMentionPicker`): Up and Down choose, Enter or Tab picks, writing
	 * `@username ` in the run's place, and Escape closes the list, leaving the
	 * form open; the list closes when there's nothing to offer, so Enter then
	 * sends as ever, and when the field loses focus. While the list is out of
	 * view (its field scrolled out of the log), it takes no keys and the field
	 * names no option. Picking replaces the text by
	 * `setRangeText` and fires an `input`, as typing does, so the draft and
	 * its refusal follow; the browser's undo doesn't take the pick back. No key
	 * acts while an input method holds it (`is_key_composing`).
	 *
	 * With `onfiles`, files dropped onto the form or pasted into its field go
	 * there (a paste of files alone; one with text pastes the text), and the
	 * form shows a dashed outline while files are dragged over it;
	 * `attachments` renders under the field, as a chat form's
	 * `CordAttachmentPicker`. A send that keeps the draft until it lands (a
	 * message carrying files) shows `pending_label` meanwhile.
	 *
	 * A `note` is a quiet line under the form's buttons that the field names
	 * as its description (`aria-describedby`), read as it's focused rather
	 * than announced: where what's sent waits for approval, it says so. It
	 * sits last, so one that comes or goes while the form is open moves
	 * nothing above it, the field and what's typed included.
	 *
	 * @module
	 */

	import { untrack, type Snippet } from 'svelte';
	import type { Attachment } from 'svelte/attachments';

	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import type { CordTextDraft, CordTextSent } from './cord_text_draft.svelte.ts';
	import {
		cord_mention_insert,
		to_cord_mention_query,
		type CordMentionCandidate,
		type CordMentionQuery
	} from './cord_mention_picker.ts';
	import { is_key_composing, is_key_send } from './keyboard.ts';
	import CordMentionPicker from './CordMentionPicker.svelte';

	const {
		draft,
		send,
		max,
		placeholder,
		can_send = true,
		onsent,
		label = 'message',
		submit_label = 'send',
		name = 'text',
		oncancel,
		autofocus = false,
		mention_candidates,
		onfiles,
		attachments,
		pending_label = 'saving…',
		enter_sends = true,
		rows = 2,
		note
	}: {
		draft: CordTextDraft;
		/** Takes the text or refuses it at once (`CordTextSent`). */
		send: (text: string) => CordTextSent;
		/** The longest text `send` takes, in code points after trimming. */
		max: number;
		placeholder: string;
		/** Whether the send button is enabled. */
		can_send?: boolean;
		/** Called once `send` takes a text. */
		onsent?: () => void;
		/** The field's accessible name. */
		label?: string;
		/** The submit button's words. */
		submit_label?: string;
		/** The field's name. */
		name?: string;
		/** Closes the form, by Escape or its cancel button; absent, neither shows. */
		oncancel?: () => void;
		/** Whether the field takes focus as it mounts, the caret at its end. */
		autofocus?: boolean;
		/**
		 * The members to offer for what's typed after an `@`; absent, the form
		 * offers none.
		 */
		mention_candidates?: (query: string) => ReadonlyArray<CordMentionCandidate>;
		/** Takes files dropped onto the form or pasted into its field; absent, neither is taken. */
		onfiles?: (files: Array<File>) => void;
		/** Under the field, as the files the message carries; absent, nothing. */
		attachments?: Snippet;
		/** The words while a kept send is on its way. */
		pending_label?: string;
		/**
		 * Whether Enter sends (Shift+Enter a new line); off, Enter is a new line
		 * and Ctrl+Enter or Cmd+Enter sends.
		 */
		enter_sends?: boolean;
		/** The field's height in lines. */
		rows?: number;
		/** A quiet line under the buttons, the field's description; absent, none. */
		note?: string | null;
	} = $props();

	/** Whether a drag over the form carries files. */
	const drags_files = (e: DragEvent): boolean =>
		!!onfiles && !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');

	let dropping = $state.raw(false);

	const on_dragover = (e: DragEvent): void => {
		if (!drags_files(e)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
		dropping = true;
	};

	const on_dragleave = (e: DragEvent): void => {
		// leaving for one of the form's own children isn't leaving the form
		const form = e.currentTarget as HTMLElement;
		if (e.relatedTarget instanceof Node && form.contains(e.relatedTarget)) return;
		dropping = false;
	};

	const on_drop = (e: DragEvent): void => {
		dropping = false;
		if (!onfiles || !e.dataTransfer?.files.length) return;
		e.preventDefault();
		onfiles(Array.from(e.dataTransfer.files));
	};

	const on_paste = (e: ClipboardEvent): void => {
		const data = e.clipboardData;
		if (!onfiles || !data?.files.length) return;
		// a paste that carries text too (an office app's, which adds a picture of
		// it) pastes the text
		if (data.getData('text/plain')) return;
		e.preventDefault();
		onfiles(Array.from(data.files));
	};

	const uid = $props.id();
	const listbox_id = `${uid}-mentions`;
	const note_id = `${uid}-note`;
	const to_option_id = (index: number): string => `${uid}-mention-${index}`;

	/** How close to `max` a draft gets before its counter shows, in code points. */
	const COUNTER_SHOWN_WITHIN = 200;

	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= max - COUNTER_SHOWN_WITHIN);

	const submit = (): void => {
		if (draft.submit(send)) onsent?.();
	};

	let field_el: HTMLTextAreaElement | undefined = $state.raw();
	let focused = $state.raw(false);
	// the mention the caret is writing, read from the field as it changes
	let mention: CordMentionQuery | null = $state.raw(null);
	// the `@` whose list Escape closed, kept closed until the caret leaves it
	let dismissed: number | null = $state.raw(null);
	let active_index = $state.raw(0);

	const candidates: ReadonlyArray<CordMentionCandidate> = $derived.by(() =>
		mention && mention_candidates ? mention_candidates(mention.query) : []
	);
	const picking: boolean = $derived.by(
		() => focused && mention !== null && mention.start !== dismissed && candidates.length > 0
	);
	// whether the open list is in view: out of it while its field is, and then
	// it takes no keys and the field names no option
	let list_shown = $state.raw(true);
	const offering = $derived(picking && list_shown);
	$effect.pre(() => {
		if (!picking) list_shown = true;
	});
	// the options can shrink under the active index
	const active = $derived(Math.min(active_index, candidates.length - 1));

	/** Read the mention at the caret, as the text or the caret changes. */
	const read_mention = (): void => {
		if (!mention_candidates || !field_el) return;
		const { value, selectionStart, selectionEnd } = field_el;
		const next =
			selectionStart === selectionEnd ? to_cord_mention_query(value, selectionStart) : null;
		if (next?.start !== mention?.start || next?.query !== mention?.query) active_index = 0;
		if (next?.start !== dismissed) dismissed = null;
		mention = next;
	};

	// the draft changes without an input event as a send clears it or a failure
	// gives it back, so the mention is read again then, after the field has it
	$effect(() => {
		if (field_el?.value === draft.text) untrack(read_mention);
	});

	const pick = (index: number): void => {
		const candidate = candidates[index];
		if (!field_el || !mention || !candidate) return;
		const insert = cord_mention_insert(field_el.value, mention, candidate.username);
		field_el.setRangeText(insert.replacement, insert.start, insert.end, 'end');
		field_el.setSelectionRange(insert.caret, insert.caret);
		// as typing does: the bind takes the text, the refusal clears, the list closes
		field_el.dispatchEvent(new Event('input', { bubbles: true }));
	};

	/** Handle a key for the open list; whether it took it. */
	const picker_keydown = (e: KeyboardEvent): boolean => {
		if (!offering || e.ctrlKey || e.metaKey || e.altKey) return false;
		const count = candidates.length;
		switch (e.key) {
			case 'ArrowDown':
				if (e.shiftKey) return false;
				active_index = (active + 1) % count;
				break;
			case 'ArrowUp':
				if (e.shiftKey) return false;
				active_index = (active - 1 + count) % count;
				break;
			case 'Enter':
				if (e.shiftKey) return false;
				pick(active);
				break;
			case 'Tab':
				// Shift+Tab leaves the field, which closes the list
				if (e.shiftKey) return false;
				pick(active);
				break;
			case 'Escape':
				// the list only; a second Escape reaches the form
				dismissed = mention?.start ?? null;
				e.stopPropagation();
				break;
			default:
				return false;
		}
		e.preventDefault();
		return true;
	};

	const on_keydown = (e: KeyboardEvent): void => {
		if (is_key_composing(e)) return;
		if (picker_keydown(e)) return;
		if (e.key === 'Escape' && oncancel) {
			e.preventDefault();
			oncancel();
			return;
		}
		if (!is_key_send(e, enter_sends)) return;
		e.preventDefault();
		submit();
	};

	// the caret moves without a key the form sees (a click, a drag, the
	// platform's own moves), so the mention is read as the selection changes
	const follow_selection: Attachment<HTMLTextAreaElement> = (el) => {
		if (!mention_candidates) return;
		const listener = (): void => {
			if (document.activeElement === el) read_mention();
		};
		el.addEventListener('selectionchange', listener);
		document.addEventListener('selectionchange', listener);
		return () => {
			el.removeEventListener('selectionchange', listener);
			document.removeEventListener('selectionchange', listener);
		};
	};

	const focus_at_end: Attachment<HTMLTextAreaElement> = (el) => {
		if (!autofocus) return;
		el.focus();
		el.setSelectionRange(el.value.length, el.value.length);
	};
</script>

<form
	class:dropping
	ondragover={on_dragover}
	ondragleave={on_dragleave}
	ondrop={on_drop}
	oninput={() => draft.clear_refusal()}
	onsubmit={(e) => {
		e.preventDefault();
		submit();
	}}
>
	<textarea
		{name}
		{rows}
		aria-keyshortcuts={enter_sends ? undefined : 'Control+Enter Meta+Enter'}
		aria-label={label}
		aria-describedby={note ? note_id : undefined}
		{placeholder}
		bind:value={draft.text}
		bind:this={field_el}
		onkeydown={on_keydown}
		oninput={read_mention}
		onpaste={on_paste}
		onkeyup={read_mention}
		onclick={read_mention}
		onfocus={() => {
			focused = true;
			read_mention();
		}}
		onblur={() => (focused = false)}
		aria-autocomplete={mention_candidates ? 'list' : undefined}
		aria-controls={offering ? listbox_id : undefined}
		aria-activedescendant={offering ? to_option_id(active) : undefined}
		{@attach follow_selection}
		{@attach focus_at_end}></textarea>
	{#if mention_candidates}
		<CordMentionPicker
			id={listbox_id}
			{to_option_id}
			{candidates}
			{active}
			open={picking}
			anchor={field_el}
			onpick={pick}
			onactive={(index) => (active_index = index)}
			onshown={(shown) => (list_shown = shown)}
		/>
	{/if}
	{#if attachments}{@render attachments()}{/if}
	<div class="row gap_sm">
		<button type="submit" disabled={!can_send} aria-disabled={draft.pending || undefined}>
			{submit_label}
		</button>
		{#if oncancel}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
		{#if draft.pending}
			<span class="text_50 font_size_sm">{pending_label}</span>
		{/if}
		{#if counter_shown}
			<span class="font_size_sm" class:text_50={length <= max} class:color_c_50={length > max}>
				{length} / {max}
			</span>
		{/if}
	</div>
	{#if draft.refusal}
		<p class="color_c_50 font_size_sm mt_xs mb_0" role="alert">{draft.refusal}</p>
	{/if}
	{#if note}
		<p id={note_id} class="text_50 font_size_sm mt_xs mb_0">{note}</p>
	{/if}
</form>

<style>
	/* files dragged over the form: an outline, a shape, not a colour */
	.dropping {
		outline: var(--border_width_2) dashed var(--ink_50);
		outline-offset: var(--space_xs);
	}
</style>
