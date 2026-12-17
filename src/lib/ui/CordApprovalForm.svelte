<script lang="ts">
	/**
	 * The cord's approval switch, on its settings page: whether its members'
	 * posts in chat and forums wait for an owner's or steward's approval
	 * (`cord_approval_set`). Its owners change it, picking from two buttons,
	 * with what each means beside them, so turning it off says what it opens
	 * before it's pressed. Its stewards see how it stands, what that means,
	 * and that the owners change it. It follows the cord as `CordState` keeps
	 * it, so another owner's flip shows here live.
	 *
	 * @module
	 */

	import { CORD_OWNER } from '../cord_roles.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import {
		CORD_APPROVAL_LABEL,
		CORD_APPROVAL_OFF_NOTE,
		CORD_APPROVAL_ON_NOTE,
		CORD_APPROVAL_OPTIONS,
		CORD_APPROVAL_OWNERS_ONLY,
		to_cord_approval_option_label
	} from './cord_approval.ts';
	import ChoiceButtons from './ChoiceButtons.svelte';

	const format_error = use_format_cord_error();
	const cord_page = cord_page_state_context.get();
	const { cord_state } = cord_page;

	const cord = $derived(cord_page.cord);
	const is_owner = $derived(cord_page.role === CORD_OWNER);
	const note = (required: boolean): string =>
		required ? CORD_APPROVAL_ON_NOTE : CORD_APPROVAL_OFF_NOTE;

	const set_approval = (required: boolean): void => {
		// the buttons stay pressable while it's sent, so focus stays; a press meanwhile is dropped
		if (cord_state.approval.loading) return;
		void cord_state.set_approval(required);
	};
</script>

{#if cord}
	{#if is_owner}
		<ChoiceButtons
			label={CORD_APPROVAL_LABEL}
			options={CORD_APPROVAL_OPTIONS}
			value={cord.approval_required}
			onselect={set_approval}
		/>
		<!-- what each option means, read before it's pressed -->
		<dl class="notes">
			{#each CORD_APPROVAL_OPTIONS as option (option.value)}
				<dt>{option.label}</dt>
				<dd>{note(option.value)}</dd>
			{/each}
		</dl>
		{#if cord_state.approval.error}
			<p class="negative_60 font_size_sm">{format_error(cord_state.approval.error)}</p>
		{/if}
	{:else}
		<p>
			{CORD_APPROVAL_LABEL}:
			<strong>
				{to_cord_approval_option_label(CORD_APPROVAL_OPTIONS, cord.approval_required)}
			</strong>
		</p>
		<p>{note(cord.approval_required)}</p>
		<p class="text_50">{CORD_APPROVAL_OWNERS_ONLY}</p>
	{/if}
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
