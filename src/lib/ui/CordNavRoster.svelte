<script lang="ts">
	/**
	 * Who's online in the cord you're on, under it in the rail: a short list,
	 * you first while you're shown, then the members by name, each with a
	 * ring (`CordOnlineMark`), under the words "online here", which name the
	 * list (with the cord's name, for a screen reader), so the ring means
	 * nothing by itself. Past
	 * `CORD_RAIL_ONLINE_SHOWN` people, the rest are counted, linking to the
	 * members tab, which marks everyone online. Nobody online, or no roster
	 * yet, says nothing.
	 *
	 * Names come from the cord's member list, which the cord layout lends to
	 * `CordSpaceAudienceState`; someone it doesn't hold yet is "someone"
	 * until it loads again.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
	import { resolve } from '$app/paths';

	import { cord_subscriptions_state_context } from './cord_subscriptions_state.svelte.ts';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import { CORD_RAIL_ONLINE_SHOWN, to_cord_online_entries } from './cord_online.ts';
	import { to_cord_actor_label } from './cord_reactions.ts';
	import CordOnlineMark from './CordOnlineMark.svelte';

	const {
		cord_id,
		cord_name,
		self_actor_id
	}: {
		cord_id: Uuid;
		/** The cord's name, in the list's accessible name ("online here, in …"). */
		cord_name: string;
		/** The signed-in actor, named "you". */
		self_actor_id: Uuid | null;
	} = $props();

	const subscriptions = cord_subscriptions_state_context.get();
	const audience_state = cord_space_audience_state_context.get();

	const entries = $derived(
		to_cord_online_entries(
			subscriptions.online(cord_id) ?? [],
			audience_state.members_of(cord_id),
			self_actor_id
		)
	);
	const shown = $derived(
		entries.length > CORD_RAIL_ONLINE_SHOWN ? entries.slice(0, CORD_RAIL_ONLINE_SHOWN - 1) : entries
	);
	const more = $derived(entries.length - shown.length);
	const heading_id = $props.id();
</script>

{#if entries.length}
	<div class="px_xs pt_xs text_50 font_size_sm" id={heading_id}>
		online here<span class="sr_only">, in <bdi>{cord_name}</bdi></span>
	</div>
	<ul class="unstyled pl_md font_size_sm" aria-labelledby={heading_id}>
		{#each shown as entry (entry.actor_id)}
			<li class="row gap_xs px_xs min-width:0">
				<CordOnlineMark />
				<span class="ellipsis min-width:0" title={to_cord_actor_label(entry.name)}>
					{#if entry.name.name}<bdi>{entry.name.text}</bdi>{:else}{entry.name.text}{/if}
				</span>
			</li>
		{/each}
		{#if more > 0}
			<li class="px_xs">
				<a href={resolve('/c/[cord_id]/members', { cord_id })}>and {more} more</a>
			</li>
		{/if}
	</ul>
{/if}
