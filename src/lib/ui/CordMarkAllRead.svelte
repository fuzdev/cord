<script lang="ts">
	/**
	 * The button that marks everything in a thread, or a forum, read. It's there
	 * while there's something to mark, and keeps its room while there isn't, so
	 * nothing moves as it comes and goes. If nothing is left to mark by the time a
	 * press settles, "all read" shows in its place. Focus on the button goes to
	 * that place as the button goes. A failure says so in words under it, in a
	 * line kept for it so nothing moves, for as long as there's something to mark;
	 * the button tries again.
	 *
	 * @module
	 */

	const {
		unread,
		label,
		pending,
		error,
		onpress
	}: {
		/** Whether there's anything to mark. */
		unread: boolean;
		/** The button's accessible name, "mark all read" and where. */
		label: string;
		/** Whether the last press is on its way. */
		pending: boolean;
		/** Why the last press failed, in words; `null` when it didn't. */
		error: string | null;
		onpress: () => void;
	} = $props();

	let place_el: HTMLElement | undefined = $state.raw();
	let button_el: HTMLElement | undefined = $state.raw();
	// whether a press here is what's settling, or took the last of what was unread
	let pressed = $state.raw(false);

	$effect(() => {
		if (unread && !pending) pressed = false;
	});
	// read before the button goes, which would drop its focus to the page
	$effect.pre(() => {
		if (!unread && button_el && button_el === document.activeElement) {
			place_el?.focus({ preventScroll: true });
		}
	});
</script>

<div class="place sized_sm" bind:this={place_el} tabindex="-1">
	{#if unread}
		<!-- aria-disabled, not disabled, so pressing it doesn't take focus off it -->
		<button
			type="button"
			bind:this={button_el}
			aria-label={label}
			aria-disabled={pending}
			onclick={() => {
				if (pending) return;
				pressed = true;
				onpress();
			}}
		>
			mark all read
		</button>
	{:else if pressed}
		<span class="text_50 font_size_sm">all read</span>
	{/if}
</div>
<div class="error font_size_sm">
	{#if unread && error}<p class="negative_60 mb_0" role="alert">{error}</p>{/if}
</div>

<style>
	.place {
		display: flex;
		align-items: center;
		/* only as wide as what it holds, for its focus ring */
		width: fit-content;
		min-height: var(--input_height);
	}
	.place:focus {
		outline: var(--outline_width_focus) solid var(--accent_50);
		outline-offset: var(--outline_offset);
	}
	/* a line of its own, where this shares a row too, there before it's needed */
	.error {
		flex-basis: 100%;
		min-height: 1lh;
	}
</style>
