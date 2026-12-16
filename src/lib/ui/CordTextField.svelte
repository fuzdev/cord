<script lang="ts">
	/**
	 * The field a message or a post is written in, with its mention picker:
	 * `CordMessageForm`'s and `CordForumThreadForm`'s alike, so every body
	 * field offers mentions the same way. The form keeps its own keys
	 * (`onkeydown`), which hear whatever the picker doesn't take.
	 *
	 * With `mention_candidates`, typing an `@username` where a mention can
	 * start offers the matching members (`cord_mention_picker.ts`'s rules, in a
	 * `CordMentionPicker`): Up and Down choose, Enter or Tab picks, writing
	 * `@username ` in the run's place, and Escape closes the list, leaving the
	 * form open. Ctrl+Enter and Cmd+Enter pass to the form, so a form that
	 * sends by them still sends with the list open. The list closes when
	 * there's nothing to offer, so Enter then does what the form gives it,
	 * and when the field loses focus. While the list is out of view (its
	 * field scrolled out of the log), it takes no keys and the field names no
	 * option. Picking replaces the text by `setRangeText` and fires an
	 * `input`, as typing does, so the bound value and the form's refusal
	 * follow; the browser's undo doesn't take the pick back. No key acts
	 * while an input method holds it (`is_key_composing`).
	 *
	 * The picker sits after the field in its parent, so the field mustn't sit
	 * inside a `<label>`, whose name would take in the options' words: label
	 * it by `id` and a `<label for>`, or by `label`.
	 *
	 * @module
	 */

	import { untrack } from 'svelte';
	import type { Attachment } from 'svelte/attachments';

	import {
		cord_mention_insert,
		to_cord_mention_query,
		type CordMentionCandidate,
		type CordMentionQuery
	} from './cord_mention_picker.ts';
	import { is_key_composing } from './keyboard.ts';
	import CordMentionPicker from './CordMentionPicker.svelte';

	let {
		value = $bindable(), // eslint-disable-line @typescript-eslint/no-useless-default-assignment
		field = $bindable(),
		id,
		name,
		rows,
		label,
		placeholder,
		readonly = false,
		describedby,
		keyshortcuts,
		autofocus = false,
		mention_candidates,
		onkeydown,
		onpaste
	}: {
		/** The text, bound. */
		value: string;
		/** The textarea, bound for a form that focuses it. */
		field?: HTMLTextAreaElement;
		id?: string;
		name: string;
		rows: number;
		/** The field's accessible name, where no `<label>` gives it. */
		label?: string;
		placeholder?: string;
		readonly?: boolean;
		/** The ids of what describes it (`aria-describedby`). */
		describedby?: string;
		/** The keys the form sends by (`aria-keyshortcuts`). */
		keyshortcuts?: string;
		/** Whether the field takes focus as it mounts, the caret at its end. */
		autofocus?: boolean;
		/**
		 * The members to offer for what's typed after an `@`; absent, the field
		 * offers none.
		 */
		mention_candidates?: (query: string) => ReadonlyArray<CordMentionCandidate>;
		/** The form's keys, for whatever the picker doesn't take. */
		onkeydown?: (e: KeyboardEvent) => void;
		onpaste?: (e: ClipboardEvent) => void;
	} = $props();

	const uid = $props.id();
	const listbox_id = `${uid}-mentions`;
	const to_option_id = (index: number): string => `${uid}-mention-${index}`;

	let focused = $state.raw(false);
	// the mention the caret is writing, read from the field as it changes
	let mention: CordMentionQuery | null = $state.raw(null);
	// the `@` whose list Escape closed, kept closed until the caret leaves it
	let dismissed: number | null = $state.raw(null);
	let active_index = $state.raw(0);

	const candidates: ReadonlyArray<CordMentionCandidate> = $derived.by(() =>
		mention && mention_candidates ? mention_candidates(mention.query) : []
	);
	// never while it's read-only, as a send is on its way: a pick would write it
	const picking: boolean = $derived.by(
		() =>
			!readonly &&
			focused &&
			mention !== null &&
			mention.start !== dismissed &&
			candidates.length > 0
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
		if (!mention_candidates || !field) return;
		const { value: text, selectionStart, selectionEnd } = field;
		const next =
			selectionStart === selectionEnd ? to_cord_mention_query(text, selectionStart) : null;
		if (next?.start !== mention?.start || next?.query !== mention?.query) active_index = 0;
		if (next?.start !== dismissed) dismissed = null;
		mention = next;
	};

	// the value changes without an input event as a send clears it or a
	// failure gives it back, so the mention is read again then, after the
	// field has it
	$effect(() => {
		if (field?.value === value) untrack(read_mention);
	});

	const pick = (index: number): void => {
		const candidate = candidates[index];
		if (!field || !mention || !candidate) return;
		const insert = cord_mention_insert(field.value, mention, candidate.username);
		field.setRangeText(insert.replacement, insert.start, insert.end, 'end');
		field.setSelectionRange(insert.caret, insert.caret);
		// as typing does: the bind takes the text, the refusal clears, the list closes
		field.dispatchEvent(new Event('input', { bubbles: true }));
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
		onkeydown?.(e);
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

<textarea
	{id}
	{name}
	{rows}
	{readonly}
	aria-keyshortcuts={keyshortcuts}
	aria-label={label}
	aria-describedby={describedby}
	{placeholder}
	bind:value
	bind:this={field}
	onkeydown={on_keydown}
	oninput={read_mention}
	{onpaste}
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
		anchor={field}
		onpick={pick}
		onactive={(index) => (active_index = index)}
		onshown={(shown) => (list_shown = shown)}
	/>
{/if}
