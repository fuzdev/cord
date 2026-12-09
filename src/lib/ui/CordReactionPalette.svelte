<script lang="ts">
	/**
	 * The reaction palette under a message, a chat message's and a line
	 * text's alike, in the log's flow so its scroll box never clips it, framed
	 * as its own surface so it doesn't read as the chips: each emoji of
	 * `CORD_CHAT_REACTION_EMOJIS` named in words, pressed where you've reacted
	 * with it. Its first option takes focus as it opens. A pick, or Escape
	 * (heard as it bubbles from its buttons), is the owner's to close it on,
	 * focus going back to its control.
	 *
	 * @module
	 */

	import { CORD_CHAT_REACTION_EMOJIS, type CordChatReactionEmoji } from '../cord_action_specs.ts';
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
		/** Its accessible name, its control's. */
		label: string;
		/** Whether you've reacted with `emoji`. */
		reacted: (emoji: CordChatReactionEmoji) => boolean;
		/** A pick of `emoji`. */
		onpick: (emoji: CordChatReactionEmoji) => void;
		/** Escape. */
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
	{#each CORD_CHAT_REACTION_EMOJIS as emoji (emoji)}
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
