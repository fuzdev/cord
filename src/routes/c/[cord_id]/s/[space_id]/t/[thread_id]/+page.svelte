<script lang="ts">
	/**
	 * A forum thread's page (`CordForumThread`, keyed by the space and the thread
	 * so each opens fresh). Its space must be a forum space the cord's loaded
	 * list holds: a space id that list lacks, a malformed one, or a space of
	 * another kind shows the space page's not-found view, as the space page does,
	 * and turns into it live when the space is deleted or closed to the reader
	 * (`cord_spaces_changed`, or a read the server refuses). A thread the space
	 * doesn't hold shows the component's own not-found view, and a malformed
	 * thread id the same one here. The space's tab stays current here (`Tab`
	 * selects on any page under its link), and the tab strip reads the route's
	 * `space_id`.
	 *
	 * @module
	 */

	import { page } from '$app/state';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';

	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { to_uuid_param } from '#lib/ui/route_params.ts';
	import type { CordForumThreadJson } from '#lib/cord_action_specs.ts';
	import { CORD_FORUM_THREAD_DELETED } from '#lib/ui/cord_forum_thread_list.ts';
	import CordForumBackLink from '#lib/ui/CordForumBackLink.svelte';
	import CordForumThread from '#lib/ui/CordForumThread.svelte';
	import {
		CORD_FORUM_THREAD_NOT_FOUND_MESSAGE,
		CORD_SPACE_NOT_FOUND_MESSAGE,
		use_format_cord_error
	} from '#lib/ui/cord_errors.ts';

	const format_error = use_format_cord_error();

	// the layout mounts this page only for a loaded cord and the viewer's role
	// in it, and loads the cord's spaces
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();

	const cord = $derived(cord_page.cord);
	const space_id = $derived(to_uuid_param(page.params.space_id));
	const thread_id = $derived(to_uuid_param(page.params.thread_id));
	const spaces = $derived(cord ? spaces_state.loaded_spaces(cord.id) : null);
	const space = $derived(cord && space_id ? spaces_state.get_space(cord.id, space_id) : undefined);

	// a malformed id names no space, without waiting on the list
	const not_found = $derived(!space_id || (!!spaces && (!space || space.kind !== 'forum')));
	const list_error = $derived(cord ? spaces_state.list_error_for(cord.id) : null);

	// the thread, once its page has loaded it, for the title
	let thread: CordForumThreadJson | null | undefined = $state.raw();
</script>

<!-- the cord layout's other gates title themselves the same way -->
<svelte:head>
	<title>
		{not_found
			? 'space not found - Cord'
			: thread === null || (space && !thread_id)
				? 'thread not found - Cord'
				: thread && space && cord
					? `${thread.title || CORD_FORUM_THREAD_DELETED} - ${space.name} - ${cord.name} - Cord`
					: cord
						? `${cord.name} - Cord`
						: 'Cord'}
	</title>
</svelte:head>

{#if not_found}
	<h2>space not found</h2>
	<p>{CORD_SPACE_NOT_FOUND_MESSAGE}</p>
{:else if !space}
	{#if list_error !== null}
		<Alert status="error"><p>Couldn't load the spaces: {format_error(list_error)}</p></Alert>
	{:else}
		<p class="text_50">loading thread…</p>
	{/if}
{:else if !thread_id}
	<CordForumBackLink {space} />
	<h2>thread not found</h2>
	<p>{CORD_FORUM_THREAD_NOT_FOUND_MESSAGE}</p>
{:else}
	{#key `${space.id}:${thread_id}`}
		<CordForumThread {space} {thread_id} onfound={(found) => (thread = found)} />
	{/key}
{/if}
