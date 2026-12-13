<script lang="ts">
	/**
	 * Who sees a space, at the top of its page: "Seen by everyone in this
	 * cord." for an open one, and for a restricted one its audience in words,
	 * each name in a bidi isolate (`<bdi>`), as `CordMessageLog` names authors
	 * (`CordSpaceAudienceState.parts`: the members chosen, named up to a few
	 * and then counted, then the cord's owners and stewards), under the
	 * page's header, which carries the glyph the rail shows it with. The full
	 * list of who sees a restricted space, each owner and steward marked as
	 * one, is a disclosure under it, which opens by keyboard as by pointer.
	 * A restricted space's list loads as the page opens. For the cord's
	 * owners and stewards, a quiet "change" link beside the line goes to
	 * where it's changed (`change_href`).
	 *
	 * @module
	 */

	import type { CordKnownSpace } from '../cord_action_specs.ts';
	import { CORD_ROLE_LABELS } from '../cord_roles.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import { to_cord_space_viewers } from './cord_space_audience.ts';
	import { to_cord_isolated } from './cord_names.ts';

	const {
		space,
		change_href = null
	}: {
		space: CordKnownSpace;
		/**
		 * Where changing who sees it happens (the settings page's section),
		 * for the cord's owners and stewards; `null`, no link.
		 */
		change_href?: string | null;
	} = $props();

	const cord_page = cord_page_state_context.get();
	const audience_state = cord_space_audience_state_context.get();

	$effect(() => {
		if (space.restricted) audience_state.ensure(space.cord_id, space.id);
	});

	const parts = $derived(audience_state.parts(space, cord_page.self_actor_id));
	const viewers = $derived.by(() => {
		if (!space.restricted) return null;
		const list = audience_state.get(space.id);
		if (!list || !cord_page.members_loaded) return null;
		return to_cord_space_viewers(
			cord_page.members_state.members,
			list.actor_ids,
			cord_page.self_actor_id
		);
	});
</script>

<!-- no wrapper, so the line spaces itself from what follows as a block does -->
<p>
	<span>
		Seen by
		{#each parts as part, i (i)}{#if part.name}<bdi>{part.text}</bdi>{:else}{part.text}{/if}{/each}.
	</span>
	{#if change_href}
		<!-- every caller passes an `href` from `resolve` -->
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
		<a
			href={change_href}
			class="font_size_sm"
			aria-label="change who sees {to_cord_isolated(space.name)}"
			title="change who sees {to_cord_isolated(space.name)}"
		>
			change
		</a>
	{/if}
</p>
{#if viewers}
	<details>
		<summary>everyone who sees this {space.kind}</summary>
		<ul>
			{#each viewers as viewer (viewer.actor_id)}
				<li>
					<bdi>{viewer.name}</bdi
					>{#if viewer.manages}<small class="text_50">, {CORD_ROLE_LABELS[viewer.role]}</small>{/if}
				</li>
			{/each}
		</ul>
	</details>
{/if}
