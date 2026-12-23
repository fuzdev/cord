<script lang="ts">
	/**
	 * A held post's controls, over the cord's `CordHoldsState`: for its author,
	 * `edit` and `withdraw` while it waits and `edit` and `dismiss` once it
	 * wasn't approved; for an owner or steward deciding another's, `approve` and,
	 * while it waits, `decline`. Withdraw and dismiss erase what's held, so each
	 * confirms first. One approved and not yet shown written offers nothing.
	 *
	 * A failure isn't shown here: the page words it from the state's slots
	 * (`hold_withdraw`, `hold_approve`, `hold_refuse`).
	 *
	 * Once a verb pressed here lands, focus goes where `plan_cord_hold_focus`
	 * says. The edit button carries `data-edit-key`, the hold's id, for
	 * `use_cord_edit_focus`.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import type { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordHoldJson } from '../cord_action_specs.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import { plan_cord_hold_focus } from './cord_message_focus.svelte.ts';
	import { CORD_SOCKET_LOST_REASON, rpc_error_reason } from './cord_errors.ts';

	const {
		hold,
		target,
		decider = false,
		onedit,
		onwithdraw
	}: {
		hold: CordHoldJson;
		/** What the controls act on, as their names say it. */
		target: string;
		/** Whether the viewer decides it, an owner or steward on another's post; else they wrote it. */
		decider?: boolean;
		/** Opens the author's edit; absent, none is offered. */
		onedit?: () => void;
		/**
		 * Hears the author's withdrawal or dismissal as it's sent, before
		 * anything it changes lands, with whether it went.
		 */
		onwithdraw?: (went: Promise<boolean>) => void;
	} = $props();

	const holds = cord_holds_state_context.get();

	const open = $derived(hold.state === 'waiting' || hold.state === 'refused');
	const withdraw_verb = $derived(hold.state === 'refused' ? 'dismiss' : 'withdraw');
	const approving = $derived(holds.hold_approve.loading(hold.id));
	const refusing = $derived(holds.hold_refuse.loading(hold.id));

	let controls: HTMLElement | undefined = $state();

	// the focus plan of the last verb pressed here, with the state the post was
	// in, until it runs, once: when the verb lands, or fails with the post moved
	// already, or as these controls go with the post, which may come after a
	// failure whose answer was lost. Any other failure drops it.
	let pending: { focus: () => void; id: Uuid; state: CordHoldJson['state'] } | null = null;

	/**
	 * Whether the post `id` has gone or is no longer in `state`. Takes the id,
	 * since the props are gone once the controls are.
	 */
	const moved = (id: Uuid, state: CordHoldJson['state']): boolean => {
		const now = holds.get(id);
		return !now || now.state !== state || !holds.open.some((h) => h.id === id);
	};

	const run_pending = (): void => {
		const plan = pending;
		pending = null;
		if (plan) void tick().then(plan.focus);
	};

	// as the controls go, a plan still pending runs if the post went or
	// moved; a teardown reads state as it was before the change, so that's
	// asked once it's done, and a page going, or rebuilding its list, moves none
	$effect(() => () => {
		const plan = pending;
		if (!plan) return;
		pending = null;
		void tick().then(() => {
			if (moved(plan.id, plan.state)) plan.focus();
		});
	});

	/**
	 * Run a verb on the hold, its failure on `slot`, moving focus past it once
	 * it lands; `own`, its author's.
	 */
	const act = async (
		verb: (hold: CordHoldJson) => Promise<boolean>,
		slot: KeyedAsyncSlot<Uuid, unknown>,
		own = false
	): Promise<void> => {
		const { id, state } = hold;
		pending = controls ? { focus: plan_cord_hold_focus(controls, own), id, state } : null;
		const done = await verb(hold);
		// ran already, as the controls went
		if (!pending) return;
		if (done || moved(id, state)) {
			run_pending();
		} else if (rpc_error_reason(slot.get(id)?.error_data) !== CORD_SOCKET_LOST_REASON) {
			// answered: nothing moved, so nothing later is this press's
			pending = null;
		}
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
					if (!approving && !refusing) void act((h) => holds.approve(h), holds.hold_approve);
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
						if (!approving && !refusing) void act((h) => holds.refuse(h), holds.hold_refuse);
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
				onconfirm={() =>
					void act(
						(h) => {
							const went = holds.withdraw(h);
							onwithdraw?.(went);
							return went;
						},
						holds.hold_withdraw,
						true
					)}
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
