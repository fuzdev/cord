<script lang="ts">
	/**
	 * The text on a line's call: the log of what's been said since this tab
	 * joined (`CordCallState.texts`), and the form to say something. The line's
	 * page shows it only while this tab is on the call.
	 *
	 * The log is a polite live region, focusable so a keyboard can scroll
	 * it, that stays pinned to the bottom while you're at the bottom, and
	 * stays put while you've scrolled up to read. Each message is plain text,
	 * its name and its text each in their own bidi isolate, so one written
	 * right to left doesn't reorder its neighbours, and its height is capped
	 * so one message of many lines can't fill the log. Names are read as the
	 * log shows them, from the cord's member list through `member_name`.
	 *
	 * Enter sends and Shift+Enter starts a new line. The draft is a
	 * `CordLineTextDraft`: it clears once the text is in the log, a refusal
	 * that never reached the log keeps it with the words for why, and a send
	 * that fails gives it back while the field is empty. A counter shows
	 * only near `CORD_LINE_TEXT_MAX`.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { cord_call_state_context, type CordLineMessage } from './cord_call_state.svelte.ts';
	import { cord_text_length, cord_text_trim } from '../cord_text.ts';
	import { CORD_LINE_TEXT_MAX } from './cord_line_wire.ts';
	import { CordLineTextDraft } from './cord_line_text_draft.svelte.ts';

	const {
		member_name
	}: {
		/** A member's name by their actor, `null` for a sender the room didn't know. */
		member_name: (actor_id: Uuid | null) => string;
	} = $props();

	/** How close to `CORD_LINE_TEXT_MAX` a draft gets before its counter shows, in code points. */
	const COUNTER_SHOWN_WITHIN = 200;

	/** How near the bottom, in pixels, still counts as at the bottom, for the pin. */
	const PINNED_SLACK = 16;

	const call_state = cord_call_state_context.get();
	const texts = $derived(call_state.texts);

	const draft = new CordLineTextDraft();
	const length = $derived(cord_text_length(cord_text_trim(draft.text)));
	const counter_shown = $derived(length >= CORD_LINE_TEXT_MAX - COUNTER_SHOWN_WITHIN);

	let log_el: HTMLElement | undefined = $state.raw();
	// read before each update lands, so new text keeps a reader at the
	// bottom there and leaves one who scrolled up where they are
	let pinned = true;
	const on_scroll = (): void => {
		if (!log_el) return;
		pinned = log_el.scrollHeight - log_el.scrollTop - log_el.clientHeight <= PINNED_SLACK;
	};
	$effect(() => {
		if (texts.length && pinned && log_el) log_el.scrollTop = log_el.scrollHeight;
	});

	const sender_name = (entry: CordLineMessage): string =>
		entry.from === 'self' ? 'you' : member_name(entry.from);

	const submit = (): void => {
		// your own message brings the log to the bottom
		if (draft.submit((text) => call_state.send_text(text))) pinned = true;
	};

	const on_keydown = (e: KeyboardEvent): void => {
		if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
		e.preventDefault();
		submit();
	};
</script>

<section aria-label="text on this line">
	<h3>text</h3>
	<p class="text_50 font_size_sm">
		Text here reaches whoever's on the line now. It passes through the instance's server, which can
		read it but keeps none of it. Each person's copy is gone when they leave, and nobody who joins
		later sees it.
	</p>
	{#if !texts.length}
		<p class="text_50">Nothing's been said since you joined.</p>
	{/if}
	<!-- focusable so a keyboard can scroll it, as a scrolling region must be -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div
		class="log"
		role="log"
		aria-live="polite"
		aria-label="messages"
		tabindex="0"
		bind:this={log_el}
		onscroll={on_scroll}
	>
		<ol class="unstyled">
			{#each texts as entry (entry.id)}
				{#if entry.kind === 'rejoined'}
					<li class="text_50 font_size_sm">
						The connection dropped for a moment; anything said meanwhile isn't here.
					</li>
				{:else}
					<li>
						<bdi class="text_50">{sender_name(entry)}</bdi>
						<span class="message" dir="auto">{entry.text}</span>
						{#if entry.status === 'pending'}
							<span class="text_50 font_size_sm" aria-hidden="true">sending…</span>
						{:else if entry.status === 'failed'}
							<span class="color_c_50 font_size_sm">not sent: {entry.error}</span>
						{:else if entry.status === 'unknown'}
							<span class="color_c_50 font_size_sm">{entry.error}</span>
						{/if}
					</li>
				{/if}
			{/each}
		</ol>
	</div>
	<form
		oninput={() => draft.clear_refusal()}
		onsubmit={(e) => {
			e.preventDefault();
			submit();
		}}
	>
		<textarea
			name="text"
			rows="2"
			aria-label="message"
			placeholder="say something to the line"
			bind:value={draft.text}
			onkeydown={on_keydown}></textarea>
		<div class="row gap_sm">
			<button type="submit" disabled={!call_state.can_send_text}>send</button>
			{#if counter_shown}
				<span
					class="font_size_sm"
					class:text_50={length <= CORD_LINE_TEXT_MAX}
					class:color_c_50={length > CORD_LINE_TEXT_MAX}
				>
					{length} / {CORD_LINE_TEXT_MAX}
				</span>
			{/if}
		</div>
		{#if draft.refusal}
			<p class="color_c_50 font_size_sm mt_xs mb_0" role="alert">{draft.refusal}</p>
		{/if}
	</form>
</section>

<style>
	.log {
		max-height: 40vh;
		overflow-y: auto;
	}
	/* a message of many lines scrolls in place rather than filling the log */
	.message {
		display: block;
		max-height: 20lh;
		overflow-y: auto;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		unicode-bidi: isolate;
	}
</style>
