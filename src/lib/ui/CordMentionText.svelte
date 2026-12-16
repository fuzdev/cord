<script lang="ts">
	/**
	 * A body's runs (`to_cord_mention_segments`), its mentions in bold on a
	 * faint background, each in its own bidi isolate, so the mark isn't colour
	 * alone and a name written left to right keeps its place in a body written
	 * right to left. It renders inline and adds no white space (Svelte drops
	 * what's at a block's start and end), so the element around it keeps the
	 * body's own (`white-space: pre-wrap`). Chat's log and
	 * a forum's posts share it.
	 *
	 * @module
	 */

	import type { CordMentionSegment } from './cord_mentions.ts';

	const {
		segments
	}: {
		/** The runs, whose texts join to the body. */
		segments: ReadonlyArray<CordMentionSegment>;
	} = $props();
</script>

{#each segments as segment, i (i)}
	{#if segment.mention}<bdi class="mention">{segment.text}</bdi>{:else}{segment.text}{/if}
{/each}

<style>
	/* a mention, by weight and a faint ground rather than colour alone */
	.mention {
		font-weight: bold;
		background-color: var(--ink_10);
		border-radius: var(--border_radius_xs);
	}
</style>
