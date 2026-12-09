<script lang="ts">
	/**
	 * The form for writing a message, a line's text and a chat space's alike.
	 * Enter sends and Shift+Enter starts a new line. The draft is a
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
	 * @module
	 */

	import type { Attachment } from 'svelte/attachments';

	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import type { CordTextDraft, CordTextSent } from './cord_text_draft.svelte.ts';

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
		autofocus = false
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
	} = $props();

	/** How close to `max` a draft gets before its counter shows, in code points. */
	const COUNTER_SHOWN_WITHIN = 200;

	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= max - COUNTER_SHOWN_WITHIN);

	const submit = (): void => {
		if (draft.submit(send)) onsent?.();
	};

	const on_keydown = (e: KeyboardEvent): void => {
		if (e.key === 'Escape' && oncancel && !e.isComposing) {
			e.preventDefault();
			oncancel();
			return;
		}
		if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
		e.preventDefault();
		submit();
	};

	const focus_at_end: Attachment<HTMLTextAreaElement> = (el) => {
		if (!autofocus) return;
		el.focus();
		el.setSelectionRange(el.value.length, el.value.length);
	};
</script>

<form
	oninput={() => draft.clear_refusal()}
	onsubmit={(e) => {
		e.preventDefault();
		submit();
	}}
>
	<textarea
		{name}
		rows="2"
		aria-label={label}
		{placeholder}
		bind:value={draft.text}
		onkeydown={on_keydown}
		{@attach focus_at_end}></textarea>
	<div class="row gap_sm">
		<button type="submit" disabled={!can_send} aria-disabled={draft.pending || undefined}>
			{submit_label}
		</button>
		{#if oncancel}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
		{#if draft.pending}
			<span class="text_50 font_size_sm">saving…</span>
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
</form>
