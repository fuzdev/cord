<script lang="ts">
	/**
	 * A thread's "{n} unread", which goes to the next unread post, and above
	 * it, while any of those mention the reader, "@{n}", which goes to the next
	 * of them. They stay in the bottom corner of the view as the thread
	 * scrolls, over the content on the side away from where a post's words
	 * start, beside the place of the page's `CordWaitingToast`, or a row above
	 * it where the two wouldn't fit.
	 *
	 * **The pair.** Each sits on a row of its own, its end against the corner,
	 * "{n} unread" the lower: so neither's number changing width, nor "@{n}"
	 * coming or going, moves the other, and "{n} unread", which is there
	 * whenever "@{n}" is, never moves at all. "@{n}" is named in words ("1
	 * unread mentioning you, go to the next"), and goes before "{n} unread" in
	 * the tab order, as it's read top to bottom. Nothing moves as a number
	 * drops and its button goes. Focus on a button as it goes moves to their
	 * place. The numbers aren't announced as they drop, which would talk over
	 * what's being read.
	 *
	 * The page gives it a layer over the posts to stick in, rendered ahead of
	 * them, so a keyboard meets it before them and not after, and hides the
	 * layer while a form or the post's own button has focus.
	 *
	 * Each is one of two ways to its next post: the one it goes to offers the
	 * same, since going back up to this by keyboard would pass everything
	 * between (`CordForumThread`).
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
		/** How many are unread; nothing shows for none. */
		count: number;
		/** How many of those mention the reader; "@{n}" shows for any. */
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
