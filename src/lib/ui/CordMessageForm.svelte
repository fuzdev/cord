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
	 * start offers the matching members (`CordTextField`, the field
	 * `CordForumThreadForm` writes its post in too): while the list is open
	 * Enter picks and Escape closes the list, leaving the form open, and once
	 * it's closed Enter does as above. No key acts while an input method holds
	 * it (`is_key_composing`).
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

	import type { Snippet } from 'svelte';

	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import type { CordTextDraft, CordTextSent } from './cord_text_draft.svelte.ts';
	import type { CordMentionCandidate } from './cord_mention_picker.ts';
	import { is_key_send } from './keyboard.ts';
	import CordTextField from './CordTextField.svelte';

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
	const note_id = `${uid}-note`;

	/** How close to `max` a draft gets before its counter shows, in code points. */
	const COUNTER_SHOWN_WITHIN = 200;

	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= max - COUNTER_SHOWN_WITHIN);

	const submit = (): void => {
		if (draft.submit(send)) onsent?.();
	};

	/** The form's keys, for whatever the picker doesn't take. */
	const on_keydown = (e: KeyboardEvent): void => {
		if (e.key === 'Escape' && oncancel) {
			e.preventDefault();
			oncancel();
			return;
		}
		if (!is_key_send(e, enter_sends)) return;
		e.preventDefault();
		submit();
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
	<CordTextField
		bind:value={draft.text}
		{name}
		{rows}
		{label}
		{placeholder}
		describedby={note ? note_id : undefined}
		keyshortcuts={enter_sends ? undefined : 'Control+Enter Meta+Enter'}
		{autofocus}
		{mention_candidates}
		onkeydown={on_keydown}
		onpaste={on_paste}
	/>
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
			<span class="font_size_sm" class:text_50={length <= max} class:negative_60={length > max}>
				{length} / {max}
			</span>
		{/if}
	</div>
	{#if draft.refusal}
		<p class="negative_60 font_size_sm mt_xs mb_0" role="alert">{draft.refusal}</p>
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
