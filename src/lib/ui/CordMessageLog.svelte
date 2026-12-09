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

	/**
	 * A rule across the log with a few quiet words, as above the first
	 * message unread.
	 */
	export interface CordMessageLogDivider {
		kind: 'divider';
		key: string | number;
		text: string;
	}

	/** One entry in a `CordMessageLog`. */
	export type CordMessageLogEntry =
		CordMessageLogMessage | CordMessageLogNote | CordMessageLogDivider;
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
	 * log `aria-busy` meanwhile; `bottom` renders below them, out of the live
	 * region too, as where a log sees its bottom come into view. With
	 * `open_at`, the log first shows that entry near its top rather than
	 * the bottom, and stays put as messages arrive until you scroll down;
	 * `top` is told it's `held` until the reader first scrolls the log, or
	 * tries to scroll above its top, so nothing loads above that entry on its
	 * own while it's the one they're meant to see.
	 * With `retry`, a message that failed or whose outcome is unknown offers
	 * to be sent again.
	 *
	 * @module
	 */

	import type { Snippet } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { format_relative_time } from '@fuzdev/fuz_app/ui/ui_format.ts';

	import { cord_message_log_prepended, to_cord_message_log_kept_key } from './cord_message_log.ts';

	const {
		entries,
		label = 'messages',
		live_from,
		busy = false,
		now,
		top,
		bottom,
		open_at,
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
		/**
		 * Above the messages, out of the live region: where earlier ones load.
		 * `held` is true while a log that opened at `open_at` hasn't been
		 * scrolled by the reader yet.
		 */
		top?: Snippet<[log_el: HTMLElement | undefined, held: boolean]>;
		/** Below the messages, out of the live region: where the log's bottom is seen. */
		bottom?: Snippet;
		/**
		 * The key of the entry the log first shows, near its top; absent, it
		 * opens at the bottom.
		 */
		open_at?: string | number;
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
	// the scroll the log last set itself, so a scroll event that lands
	// elsewhere is the reader's
	let scroll_set: number | null = null;
	let reader_scrolled = $state.raw(false);
	/**
	 * Whether a log that opened at `open_at` is still where it opened,
	 * unscrolled by the reader.
	 */
	const held = $derived(open_at !== undefined && !reader_scrolled);
	const on_scroll = (): void => {
		if (!log_el) return;
		pinned = log_el.scrollHeight - log_el.scrollTop - log_el.clientHeight <= PINNED_SLACK;
		if (scroll_set === null || Math.abs(log_el.scrollTop - scroll_set) > 1) reader_scrolled = true;
	};
	// at the top a reader's try to go up scrolls nothing, so no scroll event
	// says so: a wheel up, any touch drag (one down would scroll anyway), or a
	// key up releases the hold too. The wheel listener is passive (Svelte's
	// `onwheel` isn't, its `ontouchmove` is), so it never holds up scrolling.
	const on_wheel: Attachment<HTMLElement> = (el) => {
		const listener = (e: WheelEvent): void => {
			if (e.deltaY < 0) reader_scrolled = true;
		};
		el.addEventListener('wheel', listener, { passive: true });
		return () => el.removeEventListener('wheel', listener);
	};
	const on_keydown = (e: KeyboardEvent): void => {
		if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') reader_scrolled = true;
	};
	const scroll_to = (el: HTMLElement, top: number): void => {
		el.scrollTop = top;
		// read back, as the browser clamps it
		scroll_set = el.scrollTop;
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
	// the first time there are entries, `open_at` places them; after that,
	// the pin and the kept distance do
	let opened = false;
	$effect(() => {
		const previous_first = first_key;
		first_key = to_cord_message_log_kept_key(entries);
		if (!log_el) return;
		if (!opened && entries.length) {
			opened = true;
			const anchor =
				open_at === undefined
					? null
					: [...log_el.querySelectorAll<HTMLElement>('[data-key]')].find(
							(el) => el.dataset.key === String(open_at)
						);
			if (anchor) {
				// a little of what was read stays in view above it
				scroll_to(log_el, Math.max(0, anchor.offsetTop - log_el.clientHeight / 4));
				pinned = log_el.scrollHeight - log_el.scrollTop - log_el.clientHeight <= PINNED_SLACK;
				return;
			}
		}
		if (entries.length && pinned) {
			scroll_to(log_el, log_el.scrollHeight);
		} else if (cord_message_log_prepended(previous_first, entries)) {
			scroll_to(log_el, log_el.scrollHeight - from_bottom);
		}
	});

	const history = $derived(live_from === undefined ? [] : entries.slice(0, live_from));
	const live = $derived(live_from === undefined ? entries : entries.slice(live_from));
</script>

<!-- focusable so a keyboard can scroll it, as a scrolling region must be; its
     keydown only notices a key that scrolls up, the keyboard's way to scroll it -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
	class="log"
	role="log"
	aria-live="polite"
	aria-label={label}
	aria-busy={busy || undefined}
	tabindex="0"
	bind:this={log_el}
	onscroll={on_scroll}
	ontouchmove={() => {
		reader_scrolled = true;
	}}
	onkeydown={on_keydown}
	{@attach on_wheel}
>
	{#if top}
		<div aria-live="off">{@render top(log_el, held)}</div>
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
	{#if bottom}
		<div aria-live="off">{@render bottom()}</div>
	{/if}
</div>

{#snippet entry_item(entry: CordMessageLogEntry)}
	{#if entry.kind === 'note'}
		<li class="text_50 font_size_sm" data-key={entry.key}>{entry.text}</li>
	{:else if entry.kind === 'divider'}
		<li class="divider font_size_sm" data-key={entry.key}>{entry.text}</li>
	{:else}
		<li data-key={entry.key}>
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
	/* positioned, so an entry's offset is measured from the log */
	.log {
		position: relative;
		max-height: 40vh;
		overflow-y: auto;
	}
	/* the history and the live list read as one */
	.history {
		margin-bottom: 0;
	}
	/* a rule with its words in line, the words leading */
	.divider {
		display: flex;
		align-items: center;
		gap: var(--space_xs);
	}
	.divider::after {
		content: '';
		flex: 1;
		border-top: 1px solid var(--ink_30);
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
