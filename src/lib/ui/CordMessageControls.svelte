<script lang="ts">
	/**
	 * A message's or a post's own controls, chat's and a forum's alike:
	 * `edit`, then `delete` for your own or `remove` for someone else's, each
	 * named for what it acts on (`target`, "your message from …", "bea's post
	 * from …"), so a list doesn't read a row of bare verbs. A delete or a
	 * remove confirms first, in a popover ("yes, delete it", "yes, remove
	 * it"). `children` comes before them, as chat's `react` does.
	 *
	 * The edit button carries `data-edit-key`, which `use_cord_edit_focus` sends
	 * focus back to as its edit closes; where focus goes once a confirmed
	 * delete lands is `CordDeleteFocus`'s.
	 *
	 * @module
	 */

	import type { Snippet } from 'svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';

	const {
		target,
		key,
		onedit,
		ondelete,
		delete_verb = null,
		pending = false,
		children
	}: {
		/** What the controls act on, as their names say it: "your message from …". */
		target: string;
		/** The item's key, on the edit button for `use_cord_edit_focus`. */
		key: string;
		/** Opens the edit; absent, no edit is offered. */
		onedit?: () => void;
		/** Runs the confirmed delete or remove. */
		ondelete: () => void;
		/** `delete` for your own, `remove` for someone else's; `null` offers neither. */
		delete_verb?: 'delete' | 'remove' | null;
		/** Whether a delete is on its way. */
		pending?: boolean;
		/** Controls ahead of these. */
		children?: Snippet;
	} = $props();
</script>

{@render children?.()}
{#if onedit}
	<button
		type="button"
		class="sized_sm plain"
		aria-label="edit {target}"
		data-edit-key={key}
		onclick={onedit}
	>
		edit
	</button>
{/if}
{#if delete_verb}
	<ConfirmButton
		onconfirm={ondelete}
		title="{delete_verb} {target}"
		aria-label="{delete_verb} {target}"
		class="sized_sm plain"
		label={delete_verb}
		{pending}
	>
		{#snippet popover_content(_popover, do_confirm)}
			<button
				type="button"
				class="palette_c background-color:var(--paper_100)"
				onclick={() => do_confirm()}
			>
				<span class="py_sm">yes, {delete_verb} it</span>
			</button>
		{/snippet}
	</ConfirmButton>
{/if}
