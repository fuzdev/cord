<script lang="ts">
	/**
	 * A chat or forum space's approval switch, on its settings page: whether
	 * its members' posts follow the cord's switch or always wait for approval
	 * (`cord_space_approval_set`). A line never asks, so its page shows none.
	 * The cord's owners change it, picking from two buttons, each option's
	 * meaning beside them so what one opens reads before it's pressed; its
	 * stewards see how it stands, what that means, and that the owners change
	 * it. "follow the cord" says which way the cord has it now, live as the
	 * cord's switch flips.
	 *
	 * @module
	 */

	import type { CordKnownSpace } from '../cord_action_specs.ts';
	import { CORD_OWNER } from '../cord_roles.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import {
		CORD_APPROVAL_OWNERS_ONLY,
		CORD_SPACE_APPROVAL_LABEL,
		CORD_SPACE_APPROVAL_OPTIONS,
		to_cord_approval_option_label,
		to_cord_space_approval_note
	} from './cord_approval.ts';
	import ChoiceButtons from './ChoiceButtons.svelte';

	const {
		space
	}: {
		space: CordKnownSpace;
	} = $props();

	const format_error = use_format_cord_error();
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();

	const is_owner = $derived(cord_page.role === CORD_OWNER);
	const error = $derived(spaces_state.approval.error(space.id));
	const cord = $derived(cord_page.cord);
</script>

{#if is_owner}
	<ChoiceButtons
		label={CORD_SPACE_APPROVAL_LABEL}
		options={CORD_SPACE_APPROVAL_OPTIONS}
		value={space.approval}
		onselect={(approval) => {
			// the buttons stay pressable while it's sent, so focus stays; a press meanwhile is dropped
			if (spaces_state.approval.loading(space.id)) return;
			void spaces_state.set_approval(space.id, approval);
		}}
	/>
	{#if cord}
		<!-- what each option means, read before it's pressed -->
		<dl class="notes">
			{#each CORD_SPACE_APPROVAL_OPTIONS as option (option.value)}
				<dt>{option.label}</dt>
				<dd>{to_cord_space_approval_note(option.value, cord.approval_required)}</dd>
			{/each}
		</dl>
	{/if}
	{#if error}
		<p class="negative_60 font_size_sm">{format_error(error)}</p>
	{/if}
{:else}
	<p>
		{CORD_SPACE_APPROVAL_LABEL}:
		<strong>{to_cord_approval_option_label(CORD_SPACE_APPROVAL_OPTIONS, space.approval)}</strong>
	</p>
	{#if cord}
		<p>{to_cord_space_approval_note(space.approval, cord.approval_required)}</p>
	{/if}
	<p class="text_50">{CORD_APPROVAL_OWNERS_ONLY}</p>
{/if}

<style>
	.notes dt {
		font-weight: bold;
	}
	.notes dd {
		margin-inline-start: 0;
		margin-bottom: var(--space_sm);
	}
</style>
