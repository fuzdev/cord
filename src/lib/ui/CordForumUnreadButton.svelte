<script lang="ts">
	/**
	 * A thread's "{n} unread", which goes to the next unread post. It stays in
	 * the bottom corner of the view as the thread scrolls, over the content on
	 * the side away from where a post's words start, beside the place of the
	 * page's `CordWaitingToast`, or a row above it where the two wouldn't fit.
	 * Nothing moves as its number drops and it goes. Focus on it as it goes
	 * moves to its place. The number isn't announced as it drops, which would
	 * talk over what's being read.
	 *
	 * The page gives it a layer over the posts to stick in, rendered ahead of
	 * them, so a keyboard meets it before them and not after.
	 *
	 * It's one of two ways to the next unread post: the one it goes to offers
	 * the same, since going back up to this by keyboard would pass everything
	 * between (`CordForumThread`).
	 *
	 * @module
	 */

	const {
		count,
		onpress
	}: {
		/** How many are unread; nothing shows for none. */
		count: number;
		onpress: () => void;
	} = $props();

	let place_el: HTMLElement | undefined = $state.raw();
	let button_el: HTMLElement | undefined = $state.raw();

	// read before the button goes, which would drop its focus to the page
	$effect.pre(() => {
		if (!count && button_el && button_el === document.activeElement) {
			place_el?.focus({ preventScroll: true });
		}
	});
</script>

<div class="place sized_sm" bind:this={place_el} tabindex="-1">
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

<style>
	.place {
		position: sticky;
		bottom: var(--space_sm);
		/* over the content, under the shell's sidebar and its toggle */
		z-index: 1;
		display: flex;
		justify-content: flex-end;
		align-items: center;
		height: var(--input_height);
		pointer-events: none;
		outline: none;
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
