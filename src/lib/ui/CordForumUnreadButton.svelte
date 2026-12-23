<script lang="ts">
	/**
	 * A thread's "{n} unread", which goes to the next unread post, and above it,
	 * while any of those mention the reader, "@{n}", which goes to the next of
	 * them. They stay in the bottom corner of the view as the thread scrolls.
	 * Each has a row of its own, "{n} unread" the lower, so neither moves as a
	 * number changes or "@{n}" goes.
	 *
	 * Render it in a layer over the posts, for it to stick in, with
	 * `pointer-events: none` so presses reach them (the buttons take theirs
	 * back). Put it ahead of the posts, so a keyboard meets it first. It lies over
	 * what's in that corner, so hide the layer while a control there has focus.
	 *
	 * Focus on a button as it goes moves to the buttons' place. The numbers
	 * aren't announced as they drop, which would talk over what's being read.
	 *
	 * @module
	 */

	import { to_cord_forum_mention_button_label } from './cord_forum_unread.svelte.ts';

	const {
		count,
		mentions = 0,
		onpress,
		onmention
	}: {
		/** How many are unread; with none, neither button shows. */
		count: number;
		/** How many of those mention the reader; "@{n}" shows for any, given `onmention`. */
		mentions?: number;
		onpress: () => void;
		onmention?: () => void;
	} = $props();

	const mention_shown = $derived(count > 0 && mentions > 0 && !!onmention);

	let place_el: HTMLElement | undefined = $state.raw();
	let button_el: HTMLElement | undefined = $state.raw();
	let mention_el: HTMLElement | undefined = $state.raw();

	// read before a button goes, which would drop its focus to the page
	$effect.pre(() => {
		const active = document.activeElement;
		const going =
			(!count && !!button_el && button_el === active) ||
			(!mention_shown && !!mention_el && mention_el === active);
		if (going) place_el?.focus({ preventScroll: true });
	});
</script>

<div class="place sized_sm" bind:this={place_el} tabindex="-1">
	{#if mention_shown}
		<button
			type="button"
			class="unread bold"
			bind:this={mention_el}
			aria-label={to_cord_forum_mention_button_label(mentions)}
			onclick={onmention}
		>
			@{mentions}
		</button>
	{/if}
	<!-- the toast's height, its button centred in it as the toast's is -->
	<div class="low">
		{#if count}
			<button
				type="button"
				class="unread"
				bind:this={button_el}
				aria-label="{count} unread, go to the next"
				onclick={onpress}
			>
				{count} unread
			</button>
		{/if}
	</div>
</div>

<style>
	.place {
		position: sticky;
		bottom: var(--space_sm);
		/* over the content, under the shell's sidebar and its toggle */
		z-index: 1;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		align-items: flex-end;
		gap: var(--space_xs);
		pointer-events: none;
		outline: none;
	}
	.low {
		display: flex;
		justify-content: flex-end;
		align-items: center;
		height: var(--input_height);
	}
	/* too narrow for the toast beside it */
	@media (max-width: 24rem) {
		.place {
			bottom: calc(var(--input_height) + 2 * var(--space_sm));
		}
	}
	.unread {
		/* the button's own fills, opaque, since it lies over words */
		--button_fill: color-mix(in oklab, var(--shade_50) 8%, var(--shade_00));
		--button_fill_hover: color-mix(in oklab, var(--shade_50) 16%, var(--shade_00));
		--button_fill_active: color-mix(in oklab, var(--shade_50) 24%, var(--shade_00));
		box-shadow: var(--pane_shadow);
		pointer-events: auto;
		/* a number that drops doesn't shift under the pointer */
		font-variant-numeric: tabular-nums;
	}
</style>
