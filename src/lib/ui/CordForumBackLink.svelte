<script lang="ts">
	/**
	 * The way back from a thread's page to its forum space, keeping the thread
	 * list's order the page was opened with (`?order=new`).
	 *
	 * @module
	 */

	import { page } from '$app/state';
	import { resolve } from '$app/paths';

	import type { CordKnownSpace } from '../cord_action_specs.ts';

	const {
		space
	}: {
		/** The forum space. */
		space: CordKnownSpace;
	} = $props();

	const space_href = $derived(
		resolve('/c/[cord_id]/s/[space_id]', { cord_id: space.cord_id, space_id: space.id })
	);
	const back_href = $derived(
		page.url.searchParams.get('order') === 'new' ? `${space_href}?order=new` : space_href
	);
</script>

<p><a href={back_href}>back to <bdi>{space.name}</bdi></a></p>
