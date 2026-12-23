<script lang="ts">
	/**
	 * A message's reactions as a row of chips, for a chat message and a line's
	 * text alike: an emoji and a count each, named for who reacted
	 * (`to_cord_reaction_label`). A chip is a toggle that adds or takes back your
	 * own reaction. Nothing renders for a message with none. A log renders it out of
	 * its live region, so a reaction doesn't read the message aloud again.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordReactionEmoji } from '../cord_action_specs.ts';
	import type { CordActorName } from './cord_names.ts';
	import { to_cord_reaction_label } from './cord_reactions.ts';

	const {
		reactions,
		actor_name,
		self_actor_id,
		disabled,
		onreact
	}: {
		/** Each emoji someone reacted with, in the palette's order, with who did, in the order they did. */
		reactions: ReadonlyArray<{ emoji: CordReactionEmoji; actor_ids: ReadonlyArray<Uuid> }>;
		/** An actor as the app names them, "you" for your own. */
		actor_name: (actor_id: Uuid) => CordActorName;
		/** The signed-in actor, whose reactions show pressed. */
		self_actor_id: Uuid | null;
		/**
		 * Whether a chip takes no press now, as while its reaction waits on the
		 * server; absent, never. `aria-disabled`, so focus stays on it.
		 */
		disabled?: (emoji: CordReactionEmoji) => boolean;
		/** Add or take back your own `emoji`. */
		onreact: (emoji: CordReactionEmoji) => void;
	} = $props();
</script>

{#if reactions.length}
	<div class="row_wrap gap_xs mt_xs" role="group" aria-label="reactions">
		{#each reactions as reaction (reaction.emoji)}
			{@const pressed = self_actor_id !== null && reaction.actor_ids.includes(self_actor_id)}
			{@const label = to_cord_reaction_label(
				reaction.emoji,
				reaction.actor_ids.map((actor_id) => actor_name(actor_id))
			)}
			{@const off = disabled?.(reaction.emoji) ?? false}
			<button
				type="button"
				class="reaction sized_sm"
				aria-pressed={pressed}
				aria-label={label}
				aria-disabled={off}
				title={label}
				onclick={() => {
					if (!off) onreact(reaction.emoji);
				}}
			>
				<span aria-hidden="true">{reaction.emoji} {reaction.actor_ids.length}</span>
			</button>
		{/each}
	</div>
{/if}

<style>
	/* your reaction: past the pressed fill, a ring inside its edge, a shape
	   that takes no room, so pressing it moves nothing; the button's own
	   shadow (fuz_css's, which its hover and press set) stays under it */
	.reaction[aria-pressed='true'] {
		box-shadow:
			inset 0 0 0 var(--border_width_2) var(--shade_00),
			var(--shadow, var(--button_shadow));
	}
	/* waiting: fuz_css drops a disabled button's shadow, so the ring stands alone */
	.reaction[aria-pressed='true'][aria-disabled='true'] {
		box-shadow: inset 0 0 0 var(--border_width_2) var(--shade_00);
	}
</style>
