<script lang="ts">
	/**
	 * A space's page: a header row (the glyph of a restricted space, the
	 * space's name, the keep control while its tab is a preview, and for the
	 * cord's owners and stewards a gear to the space's settings page, named
	 * "manage {space}"), who sees it (`CordSpaceAudience`, with a "change"
	 * link to the settings page's who-sees-it section for owners and
	 * stewards), then the kind's own part (`CordLineSpace` for a line,
	 * `CordChatSpace` for a chat space, `CordForumSpace` for a forum, the last
	 * two keyed by the space so each opens fresh; a forum's threads open on
	 * pages of their own, `s/[space_id]/t/[thread_id]`). Changing who sees it, renaming, and deleting live on the
	 * settings page (`s/[space_id]/settings`), so nothing below the kind's part
	 * manages the space.
	 * A space id the cord's loaded list doesn't have, or a malformed one,
	 * shows the not-found view, as does a space of a kind the build doesn't
	 * mount, which the list leaves out (`CordSpacesState`), so neither kind's
	 * part mounts without its kind. The list loads again whenever the cord's
	 * spaces or who sees them change (`cord_spaces_changed`), so a space
	 * deleted, or closed to the reader, while its page is open turns into the
	 * not-found view, whose words cover both, unless the space was a line this
	 * tab saw the server take (`CordCallState.line_ended`), whose own words
	 * say which (`to_cord_space_not_found_message`).
	 *
	 * @module
	 */

	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import Icon from '@fuzdev/fuz_ui/Icon.svelte';
	import { icon_settings } from '@fuzdev/fuz_ui/icons.ts';

	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { cord_space_tabs_context } from '#lib/ui/cord_space_tabs.svelte.ts';
	import { to_uuid_param } from '#lib/ui/route_params.ts';
	import CordLineSpace from '#lib/ui/CordLineSpace.svelte';
	import CordChatSpace from '#lib/ui/CordChatSpace.svelte';
	import CordForumSpace from '#lib/ui/CordForumSpace.svelte';
	import CordSpaceAudience from '#lib/ui/CordSpaceAudience.svelte';
	import CordAudienceGlyph from '#lib/ui/CordAudienceGlyph.svelte';
	import { CORD_SPACE_AUDIENCE_SECTION_ID } from '#lib/ui/cord_space_audience.ts';
	import { to_cord_isolated } from '#lib/ui/cord_names.ts';
	import { to_cord_space_not_found_message, use_format_cord_error } from '#lib/ui/cord_errors.ts';
	import { cord_call_state_context } from '#lib/ui/cord_call_state.svelte.ts';

	const format_error = use_format_cord_error();

	// the layout mounts this page only for a loaded cord and the viewer's role
	// in it, and loads the cord's spaces
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const space_tabs = cord_space_tabs_context.get();
	// unset in a build without lines
	const call_state = cord_call_state_context.get_maybe();

	const cord = $derived(cord_page.cord);
	const space_id = $derived(to_uuid_param(page.params.space_id));
	const spaces = $derived(cord ? spaces_state.loaded_spaces(cord.id) : null);
	const space = $derived(cord && space_id ? spaces_state.get_space(cord.id, space_id) : undefined);

	// a malformed id names no space, without waiting on the list
	const not_found = $derived(!space_id || (!!spaces && !space));
	const not_found_message = $derived(
		to_cord_space_not_found_message(
			(not_found && space_id && call_state?.line_ended(space_id)) || null
		)
	);
	const list_error = $derived(cord ? spaces_state.list_error_for(cord.id) : null);
	const preview = $derived(!!space && space_tabs.preview_id === space.id);

	// the keep control leaves once the tab is permanent, so focus moves to
	// the space's heading rather than falling to the page
	let heading: HTMLElement | undefined = $state.raw();
	const keep_tab = (): void => {
		if (space_tabs.promote()) heading?.focus();
	};
</script>

<!-- the cord layout's other gates title themselves the same way -->
<svelte:head>
	<title>
		{not_found
			? 'space not found - Cord'
			: space && cord
				? `${space.name} - ${cord.name} - Cord`
				: cord
					? `${cord.name} - Cord`
					: 'Cord'}
	</title>
</svelte:head>

{#if not_found}
	<h2>space not found</h2>
	<p>{not_found_message}</p>
{:else if !space}
	{#if list_error !== null}
		<Alert status="error"><p>Couldn't load the spaces: {format_error(list_error)}</p></Alert>
	{:else}
		<p class="text_50">loading space...</p>
	{/if}
{:else}
	{@const settings_href = resolve('/c/[cord_id]/s/[space_id]/settings', {
		cord_id: space.cord_id,
		space_id: space.id
	})}
	<section>
		<header class="space-header">
			{#if space.restricted}
				<span class="text_50" aria-hidden="true"><CordAudienceGlyph /></span>
			{/if}
			<h2 class="space-name" bind:this={heading} tabindex="-1">{space.name}</h2>
			{#if preview}
				<button type="button" class="sized_sm" onclick={keep_tab}>keep as a permanent tab</button>
			{/if}
			{#if cord_page.can_manage}
				<a
					href={settings_href}
					class="box icon_button font_size_lg"
					aria-label="manage {to_cord_isolated(space.name)}"
					title="manage {to_cord_isolated(space.name)}"
				>
					<Icon data={icon_settings} />
				</a>
			{/if}
		</header>
		<CordSpaceAudience
			{space}
			change_href={cord_page.can_manage
				? `${settings_href}#${CORD_SPACE_AUDIENCE_SECTION_ID}`
				: null}
		/>
		{#if space.kind === 'line'}
			<CordLineSpace {space} />
		{:else if space.kind === 'chat'}
			{#key space.id}
				<CordChatSpace {space} />
			{/key}
		{:else if space.kind === 'forum'}
			{#key space.id}
				<CordForumSpace {space} />
			{/key}
		{/if}
	</section>
{/if}

<style>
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
