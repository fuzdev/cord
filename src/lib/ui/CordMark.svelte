<script lang="ts">
	/**
	 * The mark on an item that's new to the reader, such as a reply that has just
	 * taken its place in a thread, or an unread post (`CordForumReading`): a
	 * small outlined word beside its words, and a tint behind the whole item,
	 * both fading once it's been seen (`CordMarks`). The word carries the
	 * meaning, so the tint is never alone.
	 * Render it for every item that could be marked; one never marked renders
	 * nothing, and a faded one keeps the word's room, hidden, so nothing moves as
	 * it fades.
	 *
	 * The tint fills the nearest positioned ancestor, so give the item
	 * `position: relative` and `isolation: isolate`, which keeps the tint behind
	 * its words and over what's outside it.
	 *
	 * @module
	 */

	import { intersect } from '@fuzdev/fuz_ui/intersect.svelte.ts';

	import type { CordMarks } from './cord_marks.svelte.ts';

	const {
		marks,
		key,
		word = 'new'
	}: {
		/** The page's marks, which this reports to as it comes into view. */
		marks: CordMarks;
		/** The item's key in `marks`. */
		key: string;
		/** What the mark says. */
		word?: string;
	} = $props();

	const status = $derived(marks.status(key));
</script>

{#if status}
	<span
		class="mark"
		class:faded={status === 'faded'}
		{@attach intersect(() =>
			status === 'standing'
				? {
						onintersect: ({ intersecting }) => marks.set_in_view(key, intersecting),
						ondisconnect: () => marks.set_in_view(key, false)
					}
				: null
		)}
	>
		{word}
	</span>
{/if}

<style>
	.mark {
		padding: 0 var(--space_xs);
		border: var(--border_width) solid var(--accent_50);
		border-radius: var(--border_radius_xs);
		font-size: var(--font_size_sm);
		font-weight: normal;
		color: var(--text_80);
		white-space: nowrap;
		transition:
			opacity var(--duration_5, 0s) ease-out,
			visibility 0s var(--duration_5, 0s);
	}
	.mark::before {
		content: '';
		position: absolute;
		inset: calc(-1 * var(--space_xs3)) calc(-1 * var(--space_xs));
		z-index: -1;
		border-radius: var(--border_radius_xs);
		background: var(--accent_05);
	}
	.faded {
		opacity: 0;
		visibility: hidden;
	}
</style>
