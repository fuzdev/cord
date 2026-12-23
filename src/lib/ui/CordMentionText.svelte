<script lang="ts">
	/**
	 * A body's runs (`to_cord_mention_segments`), its mentions in bold on a faint
	 * background. Each mention is in its own bidi isolate, so a name written left
	 * to right keeps its place in a body written right to left. It renders inline
	 * and adds no white space, so set `white-space: pre-wrap` on the element
	 * around it to keep the body's own.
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
