<script lang="ts" module>
	/**
	 * Where a message in a log stands: this tab's own `pending` on its way,
	 * then `sent`, `failed` (refused, so it never went through), or `unknown`
	 * (the connection dropped before the server answered). One from someone
	 * else is `sent`.
	 */
	export type CordMessageLogStatus = 'pending' | 'sent' | 'failed' | 'unknown';

	/** A message in a `CordMessageLog`, named and in words, ready to show. */
	export interface CordMessageLogMessage {
		kind: 'message';
		/** Stable for the entry's life, so the log keys on it. */
		key: string | number;
		/** Who wrote it, as the log shows them. */
		name: string;
		/** Plain text, shown as written. */
		body: string;
		status: CordMessageLogStatus;
		/** The words for a `failed` or `unknown` send, else `null`. */
		error: string | null;
		/** When it was written, for a log that shows it; absent shows no time. */
		created_at?: string | null;
	}

	/** A quiet line in a log between messages, as when some may be missing. */
	export interface CordMessageLogNote {
		kind: 'note';
		key: string | number;
		text: string;
	}

	/** One entry in a `CordMessageLog`. */
	export type CordMessageLogEntry = CordMessageLogMessage | CordMessageLogNote;
</script>

<script lang="ts">
	/**
	 * A log of messages, a line's text and a chat space's alike: a polite
	 * live region, focusable so a keyboard can scroll it, that stays pinned to
	 * the bottom while you're at the bottom, and stays put while you've
	 * scrolled up to read. Each message is plain text, its name and its body
	 * each in their own bidi isolate, so one written right to left doesn't
	 * reorder its neighbours, and its height is capped so one message of many
	 * lines can't fill the log. No links: a body is never parsed.
	 *
	 * A log that pages in earlier messages (`live_from`) keeps them out of
	 * the live region, so loading a page isn't meant to read the page aloud:
	 * entries before `live_from` sit in a list with `aria-live="off"`, which
	 * ARIA's nearest-ancestor rule takes out of the log's region, so only the
	 * ones from it on, the messages that join after the log first loaded, are
	 * announced; not yet checked with a screen reader. Entries added at the
	 * top keep the reader's place: the log holds its distance from the bottom
	 * across the update. `top` renders above the messages, out of the live
	 * region, as the place earlier messages load from, and `busy` marks the
	 * log `aria-busy` meanwhile. With `retry`, a message that failed or whose
	 * outcome is unknown offers to be sent again.
	 *
	 * @module
	 */

	import type { Snippet } from 'svelte';
	import { format_relative_time } from '@fuzdev/fuz_app/ui/ui_format.ts';

	const {
		entries,
		label = 'messages',
		live_from,
		busy = false,
		now,
		top,
		retry
	}: {
		entries: ReadonlyArray<CordMessageLogEntry>;
		/** The log's accessible name. */
		label?: string;
		/**
		 * The first entry announced as it joins; the ones before it are
		 * history, out of the live region. Absent, every entry is announced.
		 */
		live_from?: number;
		/** Whether earlier messages are loading, as `aria-busy`. */
		busy?: boolean;
		/** The time relative times count from; absent, the time each one renders. */
		now?: number;
		/** Above the messages, out of the live region: where earlier ones load. */
		top?: Snippet<[log_el: HTMLElement | undefined]>;
		/**
		 * Sends a `failed` or `unknown` message again; absent, the log offers
		 * no retry.
		 */
		retry?: (key: string | number) => void;
	} = $props();

	/** How near the bottom, in pixels, still counts as at the bottom, for the pin. */
	const PINNED_SLACK = 16;

	let log_el: HTMLElement | undefined = $state.raw();
	// read before each update lands, so new text keeps a reader at the
	// bottom there and leaves one who scrolled up where they are
	let pinned = true;
	const on_scroll = (): void => {
		if (!log_el) return;
		pinned = log_el.scrollHeight - log_el.scrollTop - log_el.clientHeight <= PINNED_SLACK;
	};

	/** Move focus to the log, as when the control focus was on goes. */
	export const focus = (): void => {
		log_el?.focus();
	};

	/** Bring the log to the bottom with its next update, as your own message does. */
	export const pin = (): void => {
		pinned = true;
	};

	// the distance from the bottom before an update, and the first entry it
	// showed, so entries added at the top keep the reader where they were
	let from_bottom = 0;
	let first_key: string | number | undefined;
	$effect.pre(() => {
		// reading `entries` runs this before each update to them lands
		if (!log_el || !entries.length) return;
		from_bottom = log_el.scrollHeight - log_el.scrollTop;
	});
	$effect(() => {
		const previous_first = first_key;
		first_key = entries[0]?.key;
		if (!log_el) return;
		if (entries.length && pinned) {
			log_el.scrollTop = log_el.scrollHeight;
		} else if (
			previous_first !== undefined &&
			entries.findIndex((e) => e.key === previous_first) > 0
		) {
			log_el.scrollTop = log_el.scrollHeight - from_bottom;
		}
	});

	const history = $derived(live_from === undefined ? [] : entries.slice(0, live_from));
	const live = $derived(live_from === undefined ? entries : entries.slice(live_from));
</script>

<!-- focusable so a keyboard can scroll it, as a scrolling region must be -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
	class="log"
	role="log"
	aria-live="polite"
	aria-label={label}
	aria-busy={busy || undefined}
	tabindex="0"
	bind:this={log_el}
	onscroll={on_scroll}
>
	{#if top}
		<div aria-live="off">{@render top(log_el)}</div>
	{/if}
	{#if live_from !== undefined}
		<ol class="unstyled history" aria-live="off">
			{#each history as entry (entry.key)}
				{@render entry_item(entry)}
			{/each}
		</ol>
	{/if}
	<ol class="unstyled">
		{#each live as entry (entry.key)}
			{@render entry_item(entry)}
		{/each}
	</ol>
</div>

{#snippet entry_item(entry: CordMessageLogEntry)}
	{#if entry.kind === 'note'}
		<li class="text_50 font_size_sm">{entry.text}</li>
	{:else}
		<li>
			<bdi class="text_50">{entry.name}</bdi>
			{#if entry.created_at}
				<time
					class="text_50 font_size_sm"
					datetime={entry.created_at}
					title={new Date(entry.created_at).toLocaleString()}
				>
					{format_relative_time(entry.created_at, now)}
				</time>
			{/if}
			<span class="message" dir="auto">{entry.body}</span>
			{#if entry.status === 'pending'}
				<span class="text_50 font_size_sm" aria-hidden="true">sending…</span>
			{:else if entry.status === 'failed'}
				<span class="color_c_50 font_size_sm">not sent: {entry.error}</span>
			{:else if entry.status === 'unknown'}
				<span class="color_c_50 font_size_sm">{entry.error}</span>
			{/if}
			{#if retry && (entry.status === 'failed' || entry.status === 'unknown')}
				<button type="button" class="sized_sm" onclick={() => retry(entry.key)}>try again</button>
			{/if}
		</li>
	{/if}
{/snippet}

<style>
	.log {
		max-height: 40vh;
		overflow-y: auto;
	}
	/* the history and the live list read as one */
	.history {
		margin-bottom: 0;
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
