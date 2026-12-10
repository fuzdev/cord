<script lang="ts">
	/**
	 * A checkbox per member, for choosing who sees a restricted space: the
	 * add form's choice before the space exists, and the settings page's
	 * list after, where each change is sent as it's made. The cord's owners and
	 * stewards always see a restricted space, so the caller offers only its
	 * plain members, and the note under the list says so. A box shows what
	 * the caller says is chosen (`is_checked`), so a change on its way shows
	 * as made and one refused goes back; a member whose change is on its way
	 * holds still (`aria-disabled`, so focus stays).
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordMemberJson } from '../cord_action_specs.ts';
	import { to_cord_member_name } from './cord_space_audience.ts';

	const {
		members,
		legend,
		is_checked,
		onchange,
		is_pending = () => false,
		disabled = false
	}: {
		/** The members to offer, in order: the cord's plain members. */
		members: ReadonlyArray<CordMemberJson>;
		/** The fieldset's legend, naming what's chosen. */
		legend: string;
		/** Whether `actor_id` is chosen. */
		is_checked: (actor_id: Uuid) => boolean;
		/** Called when a member is chosen or let go. */
		onchange: (actor_id: Uuid, checked: boolean) => void;
		/** Whether a change of `actor_id` is on its way, holding its checkbox. */
		is_pending?: (actor_id: Uuid) => boolean;
		/** Holds every checkbox, as while the form submits. */
		disabled?: boolean;
	} = $props();
</script>

<fieldset>
	<legend>{legend}</legend>
	{#each members as member (member.actor_id)}
		{@const held = disabled || is_pending(member.actor_id)}
		<label class="row gap_sm">
			<input
				type="checkbox"
				checked={is_checked(member.actor_id)}
				aria-disabled={held}
				onclick={(e) => {
					// the caller's state says what's checked, so the box shows it
					e.preventDefault();
					if (!held) onchange(member.actor_id, !is_checked(member.actor_id));
				}}
			/>
			<span>
				<bdi>{to_cord_member_name(member)}</bdi>
				{#if member.display_name !== null && member.display_name !== member.username}
					<small class="text_50">@{member.username}</small>
				{/if}
			</span>
		</label>
	{:else}
		<p class="text_50">There's no one else in this cord to choose yet.</p>
	{/each}
	<p class="text_50 font_size_sm">This cord's owners and stewards always see it.</p>
</fieldset>
