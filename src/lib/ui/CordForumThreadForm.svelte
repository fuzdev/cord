<script lang="ts">
	/**
	 * The form for a thread's title and its opening post: starting a thread
	 * in a forum space, and editing the opening post, which carries the title.
	 * It has two fields, so it's its own form rather than a
	 * `CordMessageForm`, keeping that form's keys for a forum: Enter in the
	 * post is a new line, Ctrl+Enter (Cmd+Enter on a Mac) sends from either
	 * field, and Enter in the title moves to the post. No key acts while an
	 * input method holds it (`is_key_composing`).
	 *
	 * The post is a `CordTextDraft` that keeps its text until the send settles
	 * (`keep`), and `send` answers at once (`CordForumThreadsState.start_thread`,
	 * `CordForumThreadState.save_edit`): what it refuses keeps the form with
	 * the words for why; what it takes waits for the server (`pending_label`),
	 * the form refusing another submit meanwhile, and a failure keeps both
	 * fields with its words, so starting again unchanged repeats the same
	 * thread rather than a second. While a send is on its way, cancel and
	 * Escape do nothing, so its outcome isn't lost. A counter shows near
	 * `CORD_FORUM_POST_MAX`. An edit opens with the title and the post as they
	 * stand (`title`, `body`), or as a page kept them (`draft`, and the title
	 * it hears through `ontitle`). A `note` is a quiet line last in the form,
	 * both fields' description, as `CordMessageForm`'s is.
	 *
	 * @module
	 */

	import { CORD_FORUM_POST_MAX } from '../cord_action_specs.ts';
	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import { is_key_composing, is_key_send } from './keyboard.ts';

	const {
		send,
		title: initial_title = '',
		body = '',
		label,
		submit_label = 'start thread',
		pending_label = 'starting…',
		oncancel,
		autofocus = false,
		draft: given_draft,
		note,
		ontitle
	}: {
		/** Takes a title and a post or refuses them at once. */
		send: (title: string, body: string) => CordTextSent;
		/** The title the form opens with. */
		title?: string;
		/** The post the form opens with. */
		body?: string;
		/** The form's name, for an edit's. */
		label?: string;
		/** What the submit button says. */
		submit_label?: string;
		/** What shows while a send is on its way. */
		pending_label?: string;
		/** Closes the form by its cancel button or Escape; absent, neither. */
		oncancel?: () => void;
		/** Whether the title takes focus as the form mounts. */
		autofocus?: boolean;
		/** The post's draft, when its page keeps it; one that keeps its text, opening with `body`, by default. */
		draft?: CordTextDraft;
		/** A quiet line last in the form, its fields' description; absent, none. */
		note?: string | null;
		/** Hears the title as it's typed, for a page that keeps it as it keeps `draft`. */
		ontitle?: (title: string) => void;
	} = $props();

	const uid = $props.id();
	const note_id = `${uid}-note`;

	/** How close to `CORD_FORUM_POST_MAX` a post gets before its counter shows. */
	const COUNTER_SHOWN_WITHIN = 500;

	// the form opens with what it's given, and keeps what's typed after
	// svelte-ignore state_referenced_locally
	let title = $state.raw(initial_title);
	// svelte-ignore state_referenced_locally
	const draft = given_draft ?? new CordTextDraft({ keep: true, text: body });
	let body_el: HTMLTextAreaElement | undefined = $state.raw();

	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= CORD_FORUM_POST_MAX - COUNTER_SHOWN_WITHIN);

	const submit = (): void => {
		draft.submit((text) => send(title, text));
	};

	const on_keydown = (e: KeyboardEvent): void => {
		if (is_key_composing(e)) return;
		if (e.key === 'Escape' && oncancel) {
			e.preventDefault();
			// a send on its way keeps the form, and what it says when it settles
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
	aria-label={label}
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
			oninput={(e) => ontitle?.(e.currentTarget.value)}
			readonly={draft.pending}
			onkeydown={on_keydown}
			aria-keyshortcuts="Control+Enter Meta+Enter"
			aria-describedby={note ? note_id : undefined}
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
			aria-keyshortcuts="Control+Enter Meta+Enter"
			aria-describedby={note ? note_id : undefined}></textarea>
	</label>
	<div class="row gap_sm">
		<button type="submit" aria-disabled={draft.pending || undefined}>{submit_label}</button>
		{#if oncancel && !draft.pending}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
		{#if draft.pending}
			<span class="text_50 font_size_sm">{pending_label}</span>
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
	{#if note}
		<p id={note_id} class="text_50 font_size_sm mt_xs mb_0">{note}</p>
	{/if}
</form>
