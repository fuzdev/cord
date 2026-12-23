<script lang="ts">
	/**
	 * The form for writing a line's text, a chat message, or a forum's reply, and
	 * for editing a chat message, a reply, or a held post with no title. While
	 * the mention list is open, it takes its keys first (`CordTextField`).
	 *
	 * What a submit does to the text is `draft`'s (`CordTextDraft`). It clears as
	 * `send` takes it, unless the draft or what `send` answers says `keep`: then
	 * it stays while the send is on its way. What `send` refuses stays, with the
	 * words for why.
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
		/**
		 * The longest text `send` takes, in code points after trimming. Here it
		 * only drives the counter.
		 */
		max: number;
		placeholder: string;
		/**
		 * Whether the send button is enabled. A key that sends still calls `send`,
		 * which has to refuse for itself.
		 */
		can_send?: boolean;
		/** Called as `send` takes a text, before it lands. */
		onsent?: () => void;
		/** The field's accessible name. */
		label?: string;
		/** The submit button's words. */
		submit_label?: string;
		/** The field's name. */
		name?: string;
		/**
		 * Closes the form, by Escape or its cancel button, while a send is on its
		 * way too; absent, neither closes it.
		 */
		oncancel?: () => void;
		/** Whether the field takes focus as it mounts, the caret at its end. */
		autofocus?: boolean;
		/**
		 * The members to offer for what's typed after an `@`; absent, the form
		 * offers none.
		 */
		mention_candidates?: (query: string) => ReadonlyArray<CordMentionCandidate>;
		/**
		 * Takes files dropped onto the form or pasted into its field; absent,
		 * neither is taken. A paste that carries text too pastes the text alone.
		 */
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
		/** A quiet line last in the form, the field's description; absent, none. */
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

	// how close to `max` a draft gets before its counter shows, in code points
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
