<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';

	import { CORD_ROLE_LABELS, cord_role_can_manage } from '#lib/cord_roles.ts';
	import type { CordSpaceKind } from '#lib/cord_action_specs.ts';
	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import {
		cord_space_addable_kinds,
		cord_spaces_state_context,
		type CordSpaceAudienceChoice
	} from '#lib/ui/cord_spaces_state.svelte.ts';
	import { cord_rpc_context } from '#lib/ui/rpc.ts';
	import CordSpaceAddForm from '#lib/ui/CordSpaceAddForm.svelte';
	import CordPresenceCordForm from '#lib/ui/CordPresenceCordForm.svelte';
	import CordAudienceGlyph from '#lib/ui/CordAudienceGlyph.svelte';
	import { cord_space_audience_state_context } from '#lib/ui/cord_space_audience_state.svelte.ts';
	import { to_cord_isolated } from '#lib/ui/cord_names.ts';
	import { use_format_cord_error } from '#lib/ui/cord_errors.ts';

	const format_error = use_format_cord_error();

	// the layout mounts this page only for a loaded cord and the viewer's role in it
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const { mounts } = cord_rpc_context.get();
	// the kinds to offer, mounted and shown here; with none, no form to add one
	const addable_kinds = cord_space_addable_kinds(mounts);
	const can_add = $derived(cord_page.can_manage && addable_kinds.length > 0);

	// opening the overview refreshes the list, so a space added or deleted
	// elsewhere catches up (and its tab drops); a refresh keeps the loaded list
	// up, and `refresh` reads nothing trackably, so this reruns only when the
	// cord changes
	const cord_id = $derived(cord_page.cord?.id);
	$effect(() => {
		if (cord_id) void spaces_state.refresh(cord_id);
	});

	const spaces = $derived(cord_id ? spaces_state.loaded_spaces(cord_id) : null);

	// a restricted space names who sees it, as the rail does, from its list
	const audience_state = cord_space_audience_state_context.get();
	$effect(() => {
		for (const space of spaces ?? []) {
			if (space.restricted) audience_state.ensure(space.cord_id, space.id);
		}
	});
	const list_error = $derived(cord_id ? spaces_state.list_error_for(cord_id) : null);

	// with spaces, the add form opens from a button; an empty cord shows it open
	let adding = $state.raw(false);
	// a cancel hands focus back to the button the form replaced
	let refocus_add_button = false;
	// a cancel while the create runs lets it finish but stays on this page
	let create_cancelled = false;
	// emptied elsewhere, the cord shows the form open: forget the button's
	// form, so it doesn't reopen by itself when a space comes back
	$effect(() => {
		if (spaces?.length !== 0) return;
		adding = false;
		refocus_add_button = false;
	});

	// a new space opens in the preview tab, by its URL, unless the form was
	// cancelled or the route has moved on while the create ran
	// who a restricted space can be kept to: the plain members, since the
	// owners and stewards always see it
	const choosable = $derived(
		cord_page.members_loaded
			? cord_page.members_state.members.filter((m) => !cord_role_can_manage(m.role))
			: null
	);

	const add_space = async (
		kind: CordSpaceKind,
		name: string,
		audience: CordSpaceAudienceChoice
	): Promise<boolean> => {
		create_cancelled = false;
		const space = await spaces_state.create_space(kind, name, audience);
		if (!space) return false;
		adding = false;
		if (create_cancelled) return true;
		if (page.route.id !== '/c/[cord_id]' || cord_page.cord_id !== space.cord_id) return true;
		await goto(
			resolve('/c/[cord_id]/s/[space_id]', { cord_id: space.cord_id, space_id: space.id })
		);
		return true;
	};
</script>

<svelte:head>
	<title>{cord_page.cord ? `${cord_page.cord.name} - Cord` : 'Cord'}</title>
</svelte:head>

{#if cord_page.role}
	<p>You're its <strong>{CORD_ROLE_LABELS[cord_page.role]}</strong>.</p>
{/if}
<section>
	<h2>spaces</h2>
	<!-- a refresh keeps the loaded list up, and its error shows beside it -->
	{#if list_error !== null}
		<Alert status="error"><p>Couldn't load the spaces: {format_error(list_error)}</p></Alert>
	{/if}
	{#if !cord_id || !spaces}
		{#if list_error === null}
			<p class="text_50">loading spaces...</p>
		{/if}
	{:else if spaces.length > 0}
		<ul>
			{#each spaces as space (space.id)}
				{@const audience = space.restricted
					? `${to_cord_isolated(space.name)}, seen by ${audience_state.phrase(space, cord_page.self_actor_id, true)}`
					: undefined}
				<li>
					<a
						href={resolve('/c/[cord_id]/s/[space_id]', { cord_id, space_id: space.id })}
						aria-label={audience}
						title={audience}
					>
						<bdi>{space.name}</bdi>
					</a>
					{#if space.restricted}
						<span class="text_50" aria-hidden="true"><CordAudienceGlyph /></span>
					{/if}
					<small class="text_50">{space.kind}</small>
				</li>
			{/each}
		</ul>
	{:else if can_add}
		<p>
			No spaces yet. Add one to begin{#if mounts.line}: a line is a live room for voice{/if}.
		</p>
		<CordSpaceAddForm
			kinds={addable_kinds}
			members={choosable}
			onsubmit={add_space}
			pending={spaces_state.create.loading}
			error={spaces_state.create.error}
		/>
	{:else if cord_page.can_manage}
		<p>No spaces yet.</p>
	{:else}
		<p>No spaces yet. The cord's owners and stewards add them.</p>
	{/if}
</section>
{#if can_add && spaces && spaces.length > 0}
	{#if adding}
		<section>
			<h2>add a space</h2>
			<CordSpaceAddForm
				kinds={addable_kinds}
				members={choosable}
				onsubmit={add_space}
				focus_on_mount
				oncancel={() => {
					refocus_add_button = true;
					adding = false;
					if (spaces_state.create.loading) create_cancelled = true;
					// a failed attempt's error doesn't greet the next open; a create
					// still running keeps going
					if (!spaces_state.create.loading) spaces_state.create.reset();
				}}
				pending={spaces_state.create.loading}
				error={spaces_state.create.error}
			/>
		</section>
	{:else}
		<button
			type="button"
			onclick={() => (adding = true)}
			{@attach (el) => {
				if (refocus_add_button) el.focus();
				refocus_add_button = false;
			}}
		>
			add a space
		</button>
	{/if}
{/if}
{#if cord_id}
	<CordPresenceCordForm {cord_id} />
{/if}
