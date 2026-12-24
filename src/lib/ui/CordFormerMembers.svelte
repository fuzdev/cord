<script lang="ts">
	/**
	 * A cord's former members, leaving out anyone banned
	 * (`cord_former_member_find`), for its owners and stewards: each one's name,
	 * the role they last held and when it ended, and banning them, with a confirm
	 * step, where the viewer's role can remove that role (a steward bans only
	 * former plain members). The server judges each ban again. After a ban, focus
	 * goes to the next row, or to the heading when none follows, unless it has
	 * moved elsewhere.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { SvelteMap } from 'svelte/reactivity';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import { format_datetime_local } from '@fuzdev/fuz_app/ui/ui_format.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { CORD_ROLE_LABELS, type CordRole, cord_role_can_remove } from '../cord_roles.ts';
	import type { CordFormerMembersState } from './cord_former_members_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import { to_cord_isolated, to_cord_member_name } from './cord_names.ts';

	const format_error = use_format_cord_error();

	const {
		former_members_state,
		role,
		onbanned
	}: {
		former_members_state: CordFormerMembersState;
		/** The viewer's role in the cord. */
		role: CordRole;
		/** Called once a ban succeeds, so a bans list can catch up. */
		onbanned?: () => void;
	} = $props();

	// row elements by actor id, for focus after a ban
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

	const ban = async (actor_id: Uuid): Promise<void> => {
		const list = former_members_state.former_members;
		const next = list[list.findIndex((f) => f.actor_id === actor_id) + 1];
		if (!(await former_members_state.ban_former_member(actor_id))) return;
		onbanned?.();
		await tick();
		// the banned row took focus with it; unless it has moved on since
		if (document.activeElement && document.activeElement !== document.body) return;
		const row = next && row_els.get(next.actor_id);
		(row?.querySelector<HTMLElement>('button') ?? row ?? heading_el)?.focus({
			focusVisible: true
		});
	};
</script>

<section>
	<h3 tabindex="-1" bind:this={heading_el}>former members</h3>
	{#if former_members_state.load.failed && former_members_state.former_members.length === 0}
		<Alert status="error">
			<p>Couldn't load the former members: {format_error(former_members_state.load.error)}</p>
		</Alert>
	{:else if !former_members_state.load.succeeded &&
		former_members_state.former_members.length === 0
	}
		<p class="text_50">loading former members...</p>
	{:else if former_members_state.former_members.length === 0}
		<p class="text_50">Nobody has left this cord.</p>
	{:else}
		<ul class="unstyled">
			{#each former_members_state.former_members as former (former.actor_id)}
				{@const ban_error = former_members_state.ban.error(former.actor_id)}
				<li class="py_xs" tabindex="-1" {@attach ref(former.actor_id)}>
					<div class="row_wrap gap_sm">
						<span>
							<strong><bdi>{to_cord_member_name(former)}</bdi></strong>
							{#if former.display_name !== null && former.display_name !== former.username}
								<small class="text_50">{former.username}</small>
							{/if}
						</span>
						<small class="text_50">
							{CORD_ROLE_LABELS[former.role]} until
							<time datetime={former.left_at} title={format_datetime_local(former.left_at)}>
								{new Date(former.left_at).toLocaleDateString()}
							</time>
						</small>
						{#if cord_role_can_remove(role, former.role)}
							<ConfirmButton
								onconfirm={() => void ban(former.actor_id)}
								title="ban {to_cord_isolated(to_cord_member_name(former))}"
								class="sized_sm"
								label="ban"
								pending={former_members_state.banning(former.actor_id)}
							>
								{#snippet popover_content(_popover, do_confirm)}
									<button
										type="button"
										class="palette_c background-color:var(--paper_100)"
										onclick={() => do_confirm()}
									>
										<span class="py_sm">
											ban <bdi>{to_cord_member_name(former)}</bdi>: no invite link brings them back
										</span>
									</button>
								{/snippet}
							</ConfirmButton>
						{:else}
							<small class="text_50">
								only an owner can ban a former {CORD_ROLE_LABELS[former.role]}
							</small>
						{/if}
					</div>
					{#if ban_error}
						<p class="negative_60 font_size_sm mt_0 mb_0">{format_error(ban_error)}</p>
					{/if}
				</li>
			{/each}
		</ul>
		{#if former_members_state.load.failed}
			<p class="negative_60 font_size_sm">
				Couldn't refresh the former members: {format_error(former_members_state.load.error)}
			</p>
		{/if}
	{/if}
</section>
