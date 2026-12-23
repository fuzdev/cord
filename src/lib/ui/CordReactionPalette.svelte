<script lang="ts">
	/**
	 * The reaction palette under a message, for a chat message and a line's text
	 * alike: each emoji of `CORD_REACTION_EMOJIS` named in words, pressed where
	 * you've reacted with it. It sits in the log's flow so its scroll box never
	 * clips it, framed as its own surface so it doesn't read as the chips. Its
	 * first option takes focus as it opens.
	 *
	 * It doesn't close itself: on `onpick` and `onclose` its owner closes it and
	 * gives focus back to its control.
	 *
	 * @module
	 */

	import { CORD_REACTION_EMOJIS, type CordReactionEmoji } from '../cord_action_specs.ts';
	import { CORD_REACTION_NAMES } from './cord_reactions.ts';
	import { is_key_composing } from './keyboard.ts';

	let {
		id,
		label,
		reacted,
		onpick,
		onclose,
		el = $bindable(null)
	}: {
		/** The id its control's `aria-controls` names. */
		id: string;
		/** Its accessible name, the same as its control's. */
		label: string;
		/** Whether you've reacted with `emoji`. */
		reacted: (emoji: CordReactionEmoji) => boolean;
		/** An emoji was pressed: add your reaction, or take it back if you've `reacted`. */
		onpick: (emoji: CordReactionEmoji) => void;
		/** Escape was pressed on one of its buttons. */
		onclose: () => void;
		/** The palette's element while it's mounted, so its owner can tell whether focus is in it. */
		el?: HTMLElement | null;
	} = $props();
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
	{id}
	class="reaction-palette panel p_xs row_wrap gap_xs mt_xs"
	role="group"
	aria-label={label}
	onkeydown={(e) => {
		if (e.key !== 'Escape' || is_key_composing(e)) return;
		e.preventDefault();
		onclose();
	}}
	{@attach (node) => {
		el = node;
		node.querySelector('button')?.focus();
		return () => {
			if (el === node) el = null;
		};
	}}
>
	{#each CORD_REACTION_EMOJIS as emoji (emoji)}
		<button
			type="button"
			class="sized_sm"
			aria-label={CORD_REACTION_NAMES[emoji]}
			title={CORD_REACTION_NAMES[emoji]}
			aria-pressed={reacted(emoji)}
			onclick={() => onpick(emoji)}
		>
			{emoji}
		</button>
	{/each}
</div>

<style>
	.reaction-palette {
		width: fit-content;
	}
</style>
