<script lang="ts">
	/**
	 * Changing who sees a space, on its settings page, for the cord's owners and
	 * stewards. A restricted space shows its list as a checkbox per plain
	 * member (`CordMemberPicker`; the owners and stewards always see it),
	 * each change sent as it's made (`cord_space_member_add` or `_remove`),
	 * and a button that opens it to everyone in the cord. An open space
	 * offers to choose who sees it: the picker opens over the space's list,
	 * which an open space keeps as its draft (changes to it reach no one
	 * while it's open), and a button keeps the space to the people chosen.
	 * Opening a space keeps its list, so restricting it again brings the
	 * same people back.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordSpaceJson } from '../cord_action_specs.ts';
	import { cord_role_can_manage } from '../cord_roles.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import {
		cord_space_audience_state_context,
		to_cord_space_change_key
	} from './cord_space_audience_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import CordMemberPicker from './CordMemberPicker.svelte';
	import { to_cord_member_name } from './cord_space_audience.ts';

	const {
		space
	}: {
		space: CordSpaceJson;
	} = $props();

	const format_error = use_format_cord_error();
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const audience_state = cord_space_audience_state_context.get();

	// choosing who sees an open space, before it's kept to them
	let choosing = $state.raw(false);
	const picking = $derived(space.restricted || choosing);
	$effect(() => {
		if (!space.restricted) return;
		choosing = false;
	});
	$effect(() => {
		if (picking) audience_state.ensure(space.cord_id, space.id);
	});

	const list = $derived(audience_state.get(space.id));
	const choosable = $derived(
		cord_page.members_loaded
			? cord_page.members_state.members.filter((m) => !cord_role_can_manage(m.role))
			: null
	);
	const pending = $derived(spaces_state.restrict.loading(space.id));
	const restrict_error = $derived(spaces_state.restrict.error(space.id));
	// the refusals of this space's list changes, by the member each named
	const change_errors = $derived(
		(choosable ?? []).flatMap((member) => {
			const error = audience_state.change.error(
				to_cord_space_change_key(space.id, member.actor_id)
			);
			return error ? [{ member, error }] : [];
		})
	);

	const set_listed = (actor_id: Uuid, listed: boolean): void => {
		void audience_state.set_listed(space.cord_id, space.id, actor_id, listed);
	};
	// the buttons that swap places hand focus to the one taking their place
	let refocus_main = false;
	let refocus_choose = false;
	const set_restricted = async (restricted: boolean): Promise<void> => {
		if (pending) return;
		// set before the change lands, as the button it hands to mounts then
		refocus_choose = !restricted;
		const ok = await spaces_state.set_restricted(space.id, restricted);
		if (!ok) refocus_choose = false;
	};
</script>

{#if picking}
	{#if space.restricted}
		<p>Only the people chosen here see this {space.kind}, with this cord's owners and stewards.</p>
	{:else}
		<p>
			Choose who sees this {space.kind}. Until you keep it to them, everyone in this cord still
			does.
		</p>
	{/if}
	{#if choosable && list}
		<CordMemberPicker
			members={choosable}
			legend="the people chosen"
			is_checked={(actor_id) => audience_state.is_listed(space.id, actor_id)}
			is_pending={(actor_id) =>
				audience_state.change.loading(to_cord_space_change_key(space.id, actor_id))}
			onchange={set_listed}
		/>
		{#each change_errors as { member, error } (member.actor_id)}
			<p class="color_c_50 font_size_sm">
				<bdi>{to_cord_member_name(member)}</bdi>: {format_error(error)}
			</p>
		{/each}
	{:else if audience_state.load.error(space.id)}
		<p class="color_c_50 font_size_sm">
			Couldn't load who sees it: {format_error(audience_state.load.error(space.id))}
		</p>
		<button type="button" onclick={() => audience_state.fetch(space.cord_id, space.id)}>
			try again
		</button>
	{:else}
		<p class="text_50">loading…</p>
	{/if}
	<div class="row gap_sm">
		<!-- one button across restricting, so focus stays on it -->
		<button
			type="button"
			aria-disabled={pending}
			onclick={() => set_restricted(!space.restricted)}
			{@attach (el) => {
				if (refocus_main) el.focus();
				refocus_main = false;
			}}
		>
			{space.restricted
				? `open this ${space.kind} to everyone in the cord`
				: `keep this ${space.kind} to the people chosen`}
		</button>
		{#if !space.restricted}
			<button
				type="button"
				onclick={() => {
					refocus_choose = true;
					choosing = false;
				}}
			>
				cancel
			</button>
		{/if}
	</div>
{:else}
	<p>Everyone in this cord sees this {space.kind}.</p>
	<button
		type="button"
		onclick={() => {
			refocus_main = true;
			choosing = true;
		}}
		{@attach (el) => {
			if (refocus_choose) el.focus();
			refocus_choose = false;
		}}
	>
		choose who sees this {space.kind}
	</button>
{/if}
{#if restrict_error}
	<p class="color_c_50 font_size_sm">{format_error(restrict_error)}</p>
{/if}
