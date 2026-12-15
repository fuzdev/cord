<script lang="ts">
	/**
	 * A post waiting for approval's controls, over the cord's
	 * `CordHoldsState`: for its author, `edit` and `withdraw` while it waits
	 * and `edit` and `dismiss` once it wasn't approved, withdraw and dismiss
	 * erasing it, so each confirms first in a popover ("yes, withdraw it");
	 * for the cord's owners and
	 * stewards deciding another's, `approve` and, while it waits, `decline`.
	 * Each is named for what it acts on (`target`, "your waiting reply from
	 * …"), as `CordMessageControls` names a written post's. One approved and
	 * not yet shown written offers nothing. A failure's words are the page's,
	 * from the state's slots.
	 *
	 * The edit button carries `data-edit-key`, the hold's id, which
	 * `use_cord_edit_focus` sends focus back to as its edit closes. Once an
	 * approval, a decline, a withdrawal, or a dismissal pressed here lands,
	 * focus goes on past the post, or to its post's own controls for a held
	 * edit withdrawn or dismissed (`plan_cord_hold_focus`).
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';

	import type { CordHoldJson } from '../cord_action_specs.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import { plan_cord_hold_focus } from './cord_message_focus.svelte.ts';

	const {
		hold,
		target,
		decider = false,
		onedit
	}: {
		hold: CordHoldJson;
		/** What the controls act on, as their names say it. */
		target: string;
		/** Whether the viewer decides it, an owner or steward on another's post; else they wrote it. */
		decider?: boolean;
		/** Opens the author's edit; absent, none is offered. */
		onedit?: () => void;
	} = $props();

	const holds = cord_holds_state_context.get();

	const open = $derived(hold.state === 'waiting' || hold.state === 'refused');
	const withdraw_verb = $derived(hold.state === 'refused' ? 'dismiss' : 'withdraw');
	const approving = $derived(holds.hold_approve.loading(hold.id));
	const refusing = $derived(holds.hold_refuse.loading(hold.id));

	let controls: HTMLElement | undefined = $state();

	/** Run a verb on the hold, moving focus past it once it lands; `own`, its author's. */
	const act = async (
		verb: (hold: CordHoldJson) => Promise<boolean>,
		own = false
	): Promise<void> => {
		const focus = controls ? plan_cord_hold_focus(controls, own) : null;
		if (!(await verb(hold))) return;
		await tick();
		focus?.();
	};
</script>

<span class="display:contents" bind:this={controls}>
	{#if open}
		{#if decider}
			<!-- aria-disabled, not disabled, so a decision on its way doesn't take focus off it -->
			<button
				type="button"
				class="sized_sm"
				aria-label="approve {target}"
				aria-disabled={approving || refusing || undefined}
				onclick={() => {
					if (!approving && !refusing) void act((h) => holds.approve(h));
				}}
			>
				{approving ? 'approving…' : 'approve'}
			</button>
			{#if hold.state === 'waiting'}
				<button
					type="button"
					class="sized_sm"
					aria-label="decline {target}"
					aria-disabled={approving || refusing || undefined}
					onclick={() => {
						if (!approving && !refusing) void act((h) => holds.refuse(h));
					}}
				>
					{refusing ? 'declining…' : 'decline'}
				</button>
			{/if}
		{:else}
			{#if onedit}
				<button
					type="button"
					class="sized_sm plain"
					aria-label="edit {target}"
					data-edit-key={hold.id}
					onclick={onedit}
				>
					edit
				</button>
			{/if}
			<ConfirmButton
				onconfirm={() => void act((h) => holds.withdraw(h), true)}
				title="{withdraw_verb} {target}"
				aria-label="{withdraw_verb} {target}"
				class="sized_sm plain"
				label={withdraw_verb}
				pending={holds.hold_withdraw.loading(hold.id)}
			>
				{#snippet popover_content(_popover, do_confirm)}
					<button
						type="button"
						class="palette_c background-color:var(--paper_100)"
						onclick={() => do_confirm()}
					>
						<span class="py_sm">yes, {withdraw_verb} it</span>
					</button>
				{/snippet}
			</ConfirmButton>
		{/if}
	{/if}
</span>
