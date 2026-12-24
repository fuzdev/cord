<script lang="ts">
	/**
	 * A cord's bans, for its owners and stewards: each banned person's name,
	 * and lifting the ban, with a confirm step, where the viewer's role is
	 * at least the one the ban was made at (a steward lifts no owner's ban).
	 * Lifting gives back no role; they come back only through an invite link.
	 * After a lift, focus goes to the next ban, or to the heading when none
	 * follows, unless it has moved elsewhere.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { SvelteMap } from 'svelte/reactivity';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordBanJson } from '../cord_action_specs.ts';
	import { CORD_OWNER, type CordRole } from '../cord_roles.ts';
	import type { CordBansState } from './cord_bans_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import { to_cord_isolated, to_cord_member_name } from './cord_names.ts';

	const format_error = use_format_cord_error();

	const {
		bans_state,
		role,
		onlifted
	}: {
		bans_state: CordBansState;
		/** The viewer's role in the cord. */
		role: CordRole;
		/** Called once a ban is lifted, so a former-members list can catch up. */
		onlifted?: () => void;
	} = $props();

	/** Whether the viewer may lift `ban`: an owner any, a steward a steward's. */
	const can_lift = (ban: CordBanJson): boolean =>
		role === CORD_OWNER || ban.banned_as !== CORD_OWNER;

	// row elements by actor id, for focus after a lift
	const row_els: SvelteMap<Uuid, HTMLElement> = new SvelteMap();
	let heading_el: HTMLElement | undefined = $state.raw();

	const ref =
		(actor_id: Uuid): Attachment<HTMLElement> =>
		(el) => {
			row_els.set(actor_id, el);
			return () => {
				if (row_els.get(actor_id) === el) row_els.delete(actor_id);
			};
		};

	const lift = async (actor_id: Uuid): Promise<void> => {
		const bans = bans_state.bans;
		const next = bans[bans.findIndex((b) => b.actor_id === actor_id) + 1];
		if (!(await bans_state.lift(actor_id))) return;
		onlifted?.();
		await tick();
		// the lifted row took focus with it; unless it has moved on since
		if (document.activeElement && document.activeElement !== document.body) return;
		const row = next && row_els.get(next.actor_id);
		(row?.querySelector<HTMLElement>('button') ?? row ?? heading_el)?.focus({
			focusVisible: true
		});
	};
</script>

<section>
	<h3 tabindex="-1" bind:this={heading_el}>banned</h3>
	{#if bans_state.load.failed && bans_state.bans.length === 0}
		<Alert status="error">
			<p>Couldn't load the bans: {format_error(bans_state.load.error)}</p>
		</Alert>
	{:else if !bans_state.load.succeeded && bans_state.bans.length === 0}
		<p class="text_50">loading bans...</p>
	{:else if bans_state.bans.length === 0}
		<p class="text_50">Nobody is banned from this cord.</p>
	{:else}
		<p>
			Someone banned can't join through any invite link. Unbanning lets them back in only through an
			invite link.
		</p>
		<ul class="unstyled">
			{#each bans_state.bans as ban (ban.actor_id)}
				{@const unban_error = bans_state.unban.error(ban.actor_id)}
				<li class="py_xs" tabindex="-1" {@attach ref(ban.actor_id)}>
					<div class="row_wrap gap_sm">
						<span>
							<strong><bdi>{to_cord_member_name(ban)}</bdi></strong>
							{#if ban.display_name !== null && ban.display_name !== ban.username}
								<small class="text_50">{ban.username}</small>
							{/if}
						</span>
						{#if can_lift(ban)}
							<ConfirmButton
								onconfirm={() => void lift(ban.actor_id)}
								title="unban {to_cord_isolated(to_cord_member_name(ban))}"
								class="sized_sm"
								label="unban"
								pending={bans_state.unbanning(ban.actor_id)}
							>
								{#snippet popover_content(_popover, do_confirm)}
									<button
										type="button"
										class="palette_c background-color:var(--paper_100)"
										onclick={() => do_confirm()}
									>
										<span class="py_sm">unban <bdi>{to_cord_member_name(ban)}</bdi></span>
									</button>
								{/snippet}
							</ConfirmButton>
						{:else}
							<small class="text_50">banned by an owner; only an owner can unban</small>
						{/if}
					</div>
					{#if unban_error}
						<p class="negative_60 font_size_sm mt_0 mb_0">{format_error(unban_error)}</p>
					{/if}
				</li>
			{/each}
		</ul>
		{#if bans_state.load.failed}
			<p class="negative_60 font_size_sm">
				Couldn't refresh the bans: {format_error(bans_state.load.error)}
			</p>
		{/if}
	{/if}
</section>
