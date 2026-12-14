<script lang="ts">
	/**
	 * A page's line saying its catch-up failed and is being tried again
	 * (`CordCatchUp`), at the end of the page, where its coming moves nothing.
	 * Its going mustn't either: for a reader at the page's end, a shorter page
	 * would pull everything they see down. So the room the line took stays,
	 * empty, unseen and unread, once it has shown.
	 *
	 * Its words are announced as they come, from an alert that stays mounted
	 * while there are none, so render this for as long as the page could fail
	 * to catch up, and not only once it has.
	 *
	 * @module
	 */

	const {
		words
	}: {
		/** What failed and why; empty for nothing. */
		words: string;
	} = $props();

	let height = $state.raw(0);
	/** The most room the words have taken, in pixels. */
	let room = $state.raw(0);
	$effect(() => {
		if (height > room) room = height;
	});
</script>

<div role="alert" class="notice" bind:offsetHeight={height} style:min-height="{room}px">
	{#if words}
		<p class="color_c_50 font_size_sm">{words}</p>
	{/if}
</div>

<style>
	/* holds the line's margins, so its height is all the room it takes */
	.notice {
		display: flow-root;
	}
</style>
