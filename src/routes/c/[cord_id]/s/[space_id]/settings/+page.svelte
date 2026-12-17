<script lang="ts">
	/**
	 * A space's settings, for the cord's owners and stewards: who sees it
	 * (`CordSpaceAudienceForm`, in the section the space page's "change" link
	 * opens at), whether its posts wait for approval (`CordSpaceApprovalForm`,
	 * a chat or forum space's), its name, and deleting it, with a link back
	 * to the space. The space page's gear ("manage {space}") opens it. The
	 * cord layout mounts it only for a loaded cord and the viewer's role in
	 * it, but anyone in the cord can open its URL, so it guards itself as the
	 * cord's settings tab does: anyone else sees a quiet line and nothing is
	 * fetched for them.
	 * A space the reader can't see, or that's gone, shows the space page's
	 * not-found view, by the same rules (the cord's loaded spaces); a space
	 * deleted here shows a quiet line until the move to the overview lands.
	 * The space's tab stays current here (`Tab` selects on any page under its
	 * link), and the tab strip reads the route's `space_id`, so the space
	 * stays its preview or permanent tab as before.
	 *
	 * @module
	 */

	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import ConfirmButton from '@fuzdev/fuz_ui/ConfirmButton.svelte';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { CordSpaceName } from '#lib/cord_action_specs.ts';
	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { to_uuid_param } from '#lib/ui/route_params.ts';
	import CordNameForm from '#lib/ui/CordNameForm.svelte';
	import CordSpaceAudienceForm from '#lib/ui/CordSpaceAudienceForm.svelte';
	import CordSpaceApprovalForm from '#lib/ui/CordSpaceApprovalForm.svelte';
	import { CORD_APPROVAL_HEADING } from '#lib/ui/cord_approval.ts';
	import { CORD_SPACE_AUDIENCE_SECTION_ID } from '#lib/ui/cord_space_audience.ts';
	import { CORD_SPACE_NOT_FOUND_MESSAGE, use_format_cord_error } from '#lib/ui/cord_errors.ts';

	const format_error = use_format_cord_error();

	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();

	const cord = $derived(cord_page.cord);
	const space_id = $derived(to_uuid_param(page.params.space_id));
	const spaces = $derived(cord ? spaces_state.loaded_spaces(cord.id) : null);
	const space = $derived(cord && space_id ? spaces_state.get_space(cord.id, space_id) : undefined);

	// a space deleted here leaves the list before the navigation away lands,
	// so the page holds a quiet view meanwhile rather than flashing not-found
	let deleting_id: Uuid | null = $state.raw(null);
	const deleted = $derived(!!space_id && space_id === deleting_id && !space);
	const not_found = $derived(!deleted && (!space_id || (!!spaces && !space)));
	const list_error = $derived(cord ? spaces_state.list_error_for(cord.id) : null);

	// goes to the overview only while the route still shows the deleted space
	const delete_space = async (): Promise<void> => {
		const s = space;
		if (!s) return;
		deleting_id = s.id;
		const gone = await spaces_state.delete_space(s.id);
		if (gone && space_id === s.id) {
			await goto(resolve('/c/[cord_id]', { cord_id: s.cord_id }));
			return;
		}
		deleting_id = null;
	};
</script>

<svelte:head>
	<title>
		{not_found
			? 'space not found - Cord'
			: space && cord
				? `settings - ${space.name} - ${cord.name} - Cord`
				: cord
					? `settings - ${cord.name} - Cord`
					: 'settings - Cord'}
	</title>
</svelte:head>

{#if deleted}
	<p class="text_50">deleted</p>
{:else if not_found}
	<h2>space not found</h2>
	<p>{CORD_SPACE_NOT_FOUND_MESSAGE}</p>
{:else if !space}
	{#if list_error !== null}
		<Alert status="error"><p>Couldn't load the spaces: {format_error(list_error)}</p></Alert>
	{:else}
		<p class="text_50">loading space...</p>
	{/if}
{:else if !cord_page.can_manage}
	<p class="text_50">Only this cord's owners and stewards manage its spaces.</p>
{:else}
	<!-- spaced as the space page's header row and the line under it, so the
	     gear's move doesn't jump; not a section of its own, whose margin would
	     double the gap under it -->
	<header class="space-header">
		<h2 class="space-name">manage <bdi>{space.name}</bdi></h2>
	</header>
	<p>
		<a href={resolve('/c/[cord_id]/s/[space_id]', { cord_id: space.cord_id, space_id: space.id })}>
			back to <bdi>{space.name}</bdi>
		</a>
	</p>
	<section id={CORD_SPACE_AUDIENCE_SECTION_ID}>
		<!-- as close under the line above as the space page's next block sits -->
		<h3 class="mt_0">who sees it</h3>
		{#key space.id}
			<CordSpaceAudienceForm {space} />
		{/key}
	</section>
	{#if space.kind !== 'line'}
		<!-- a line's text is never held, so a line has no switch -->
		<section>
			<h3>{CORD_APPROVAL_HEADING}</h3>
			<CordSpaceApprovalForm {space} />
		</section>
	{/if}
	<section>
		<h3>rename</h3>
		{#key space.id}
			<CordNameForm
				onsubmit={(name) => spaces_state.rename_space(space.id, name)}
				submit_label="rename"
				schema={CordSpaceName}
				placeholder="{space.kind} name"
				initial_name={space.name}
				pending={spaces_state.rename.loading(space.id)}
				error={spaces_state.rename.error(space.id)}
			/>
		{/key}
	</section>
	<section>
		<h3>delete</h3>
		<p>Deleting this {space.kind} takes it away for everyone who sees it.</p>
		<ConfirmButton
			onconfirm={delete_space}
			title="delete this {space.kind}"
			label="delete this {space.kind}"
			pending={spaces_state.delete.loading(space.id)}
		>
			{#snippet popover_content(_popover, do_confirm)}
				<button
					type="button"
					class="palette_c background-color:var(--paper_100)"
					onclick={() => do_confirm()}
				>
					<span class="py_sm">yes, delete it</span>
				</button>
			{/snippet}
		</ConfirmButton>
		{#if spaces_state.delete.error(space.id)}
			<p class="negative_60 font_size_sm">
				{format_error(spaces_state.delete.error(space.id))}
			</p>
		{/if}
	</section>
{/if}

<style>
	/* the space page's header row's spacing */
	.space-header {
		display: flex;
		align-items: center;
		gap: var(--space_sm);
	}
	.space-name {
		flex: 1;
		min-width: 0;
		margin: 0;
	}
</style>
