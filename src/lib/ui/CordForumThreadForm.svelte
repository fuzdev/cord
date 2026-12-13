<script lang="ts">
	/**
	 * The form that starts a thread in a forum space: a title and the opening
	 * post. It has two fields, so it's its own form rather than a
	 * `CordMessageForm`, keeping that form's keys for a forum: Enter in the
	 * post is a new line, Ctrl+Enter (Cmd+Enter on a Mac) starts the thread
	 * from either field, and Enter in the title moves to the post. No key acts
	 * while an input method holds it (`is_key_composing`).
	 *
	 * The post is a `CordTextDraft` that keeps its text until the start settles
	 * (`keep`), and `start` answers at once (`CordForumThreadsState.start_thread`):
	 * what it refuses keeps the form with the words for why; what it takes
	 * waits for the server ("starting…"), the form refusing another submit
	 * meanwhile, and a failure keeps both fields with its words, so starting
	 * again unchanged repeats the same thread rather than a second. Once it
	 * lands, `onstarted` has the thread. While a start is on its way, cancel
	 * and Escape do nothing, so its outcome isn't lost. A counter shows near
	 * `CORD_FORUM_POST_MAX`.
	 *
	 * @module
	 */

	import { CORD_FORUM_POST_MAX, type CordForumThreadJson } from '../cord_action_specs.ts';
	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import { CordTextDraft } from './cord_text_draft.svelte.ts';
	import type { CordForumStartSent } from './cord_forum_threads_state.svelte.ts';
	import { is_key_composing, is_key_send } from './keyboard.ts';

	const {
		start,
		onstarted,
		oncancel,
		autofocus = false
	}: {
		/** Takes a title and a post or refuses them at once. */
		start: (title: string, body: string) => CordForumStartSent;
		/** Called with the thread once the server has started it. */
		onstarted: (thread: CordForumThreadJson) => void;
		/** Closes the form by its cancel button or Escape; absent, neither. */
		oncancel?: () => void;
		/** Whether the title takes focus as the form mounts. */
		autofocus?: boolean;
	} = $props();

	/** How close to `CORD_FORUM_POST_MAX` a post gets before its counter shows. */
	const COUNTER_SHOWN_WITHIN = 500;

	let title = $state.raw('');
	const draft = new CordTextDraft({ keep: true });
	let body_el: HTMLTextAreaElement | undefined = $state.raw();

	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= CORD_FORUM_POST_MAX - COUNTER_SHOWN_WITHIN);

	const submit = (): void => {
		draft.submit((body) => {
			const sent = start(title, body);
			if (!sent.ok) return sent;
			return {
				ok: true,
				settled: sent.settled.then((settled) => {
					if (settled.ok) onstarted(settled.thread);
					return settled;
				})
			};
		});
	};

	const on_keydown = (e: KeyboardEvent): void => {
		if (is_key_composing(e)) return;
		if (e.key === 'Escape' && oncancel) {
			e.preventDefault();
			// a start on its way keeps the form, and what it says when it settles
			if (!draft.pending) oncancel();
			return;
		}
		if (is_key_send(e, false)) {
			e.preventDefault();
			submit();
		} else if (e.key === 'Enter' && !e.shiftKey && e.currentTarget instanceof HTMLInputElement) {
			// the title is one line: Enter moves on to the post
			e.preventDefault();
			body_el?.focus();
		}
	};
</script>

<form
	class="width_atmost_md"
	oninput={() => draft.clear_refusal()}
	onsubmit={(e) => {
		e.preventDefault();
		submit();
	}}
>
	<label>
		<div class="title">title</div>
		<input
			name="title"
			type="text"
			bind:value={title}
			readonly={draft.pending}
			onkeydown={on_keydown}
			aria-keyshortcuts="Control+Enter Meta+Enter"
			{@attach (el) => {
				if (autofocus) el.focus();
			}}
		/>
	</label>
	<label>
		<div class="title">post</div>
		<textarea
			name="body"
			rows="6"
			bind:value={draft.text}
			bind:this={body_el}
			readonly={draft.pending}
			onkeydown={on_keydown}
			aria-keyshortcuts="Control+Enter Meta+Enter"></textarea>
	</label>
	<div class="row gap_sm">
		<button type="submit" aria-disabled={draft.pending || undefined}>start thread</button>
		{#if oncancel && !draft.pending}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
		{#if draft.pending}
			<span class="text_50 font_size_sm">starting…</span>
		{/if}
		{#if counter_shown}
			<span
				class="font_size_sm"
				class:text_50={length <= CORD_FORUM_POST_MAX}
				class:color_c_50={length > CORD_FORUM_POST_MAX}
			>
				{length} / {CORD_FORUM_POST_MAX}
			</span>
		{/if}
	</div>
	{#if draft.refusal}
		<p class="color_c_50 font_size_sm mt_xs mb_0" role="alert">{draft.refusal}</p>
	{/if}
</form>
