<script lang="ts">
	/**
	 * The small figure of two people that marks a restricted space. Its shape says
	 * nothing on its own, so wherever it shows, say who sees the space in words:
	 * nearby, in a link's name, or as its `label`.
	 *
	 * @module
	 */

	const {
		label
	}: {
		/** Who sees the space, in words, as the glyph's own name; omitted, it's hidden. */
		label?: string;
	} = $props();
</script>

<svg
	class="audience-glyph"
	viewBox="0 0 16 16"
	role={label ? 'img' : undefined}
	aria-label={label}
	aria-hidden={label ? undefined : 'true'}
	focusable="false"
>
	{#if label}<title>{label}</title>{/if}
	<circle cx="6" cy="5" r="2.5" />
	<path d="M1.5 14 a4.5 4.5 0 0 1 9 0" />
	<circle cx="11.5" cy="6" r="2" />
	<path d="M10.5 9.6 a3.8 3.8 0 0 1 4.5 4.4" />
</svg>

<style>
	.audience-glyph {
		display: inline-block;
		flex-shrink: 0;
		width: 1em;
		height: 1em;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
		vertical-align: -0.125em;
	}
</style>
