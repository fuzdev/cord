<script lang="ts">
	/**
	 * The form for adding a space to a cord: its kind, chosen from `kinds`
	 * (the overview's `cord_space_addable_kinds`, the kinds the build mounts
	 * and this frontend can show; never empty, the first chosen at first),
	 * who sees it, everyone in the cord (the default) or only the people
	 * chosen, the second opening a checkbox per plain member (`members`;
	 * the cord's owners and stewards always see it, and the form says so),
	 * then its name, through `CordNameForm`. The overview shows it open when
	 * the cord has no spaces, and behind an "add a space" button otherwise,
	 * with `oncancel` closing it again.
	 *
	 * @module
	 */

	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { CordSpaceName, type CordMemberJson, type CordSpaceKind } from '../cord_action_specs.ts';
	import CordNameForm from './CordNameForm.svelte';
	import CordMemberPicker from './CordMemberPicker.svelte';
	import {
		CORD_SPACE_KIND_DESCRIPTIONS,
		type CordSpaceAudienceChoice
	} from './cord_spaces_state.svelte.ts';

	const {
		kinds,
		members,
		onsubmit,
		oncancel,
		focus_on_mount = false,
		pending = false,
		error = null
	}: {
		/** The kinds to offer, in order; not empty. */
		kinds: ReadonlyArray<CordSpaceKind>;
		/**
		 * The members who can be chosen to see a restricted space: the cord's
		 * plain members, in order; `null` while the member list loads.
		 */
		members: ReadonlyArray<CordMemberJson> | null;
		/**
		 * Called with the chosen kind, the trimmed, valid name, and who sees it;
		 * resolves to whether it succeeded.
		 */
		onsubmit: (
			kind: CordSpaceKind,
			name: string,
			audience: CordSpaceAudienceChoice
		) => Promise<boolean>;
		/** Shows a cancel button that calls this, for a form opened from a button. */
		oncancel?: () => void;
		/** Focus the chosen kind when the form mounts, as when a button opened it. */
		focus_on_mount?: boolean;
		/** True while the submitted request runs. */
		pending?: boolean;
		/** The server's error for the last submit, if any. */
		error?: RequestError | null;
	} = $props();

	// the first kind offered, chosen once: the overview keys no form to a
	// changing list (the build's kinds are fixed)
	let kind: CordSpaceKind = $state.raw(untrack(() => kinds[0]!));
	let restricted = $state.raw(false);
	const chosen: SvelteSet<Uuid> = new SvelteSet();

	const submit = (name: string): Promise<boolean> => {
		// only the chosen who are still offered: one who left meanwhile isn't sent
		const offered = new Set(members?.map((m) => m.actor_id));
		return onsubmit(
			kind,
			name,
			restricted
				? { restricted: true, actor_ids: [...chosen].filter((id) => offered.has(id)) }
				: { restricted: false }
		);
	};
</script>

<CordNameForm
	onsubmit={submit}
	submit_label="add {kind}"
	schema={CordSpaceName}
	placeholder="{kind} name"
	clear_on_success
	{pending}
	{error}
>
	{#snippet fields()}
		<fieldset>
			<legend>kind</legend>
			{#each kinds as k (k)}
				<label class="row gap_sm">
					<input
						type="radio"
						name="space_kind"
						value={k}
						bind:group={kind}
						aria-disabled={pending}
						onclick={(e) => {
							// the kind holds while a create runs, keeping focus where it is,
							// as the name field does
							if (pending) e.preventDefault();
						}}
						{@attach (el) => {
							// once, at mount: untracked, so a later pick doesn't rerun it
							if (untrack(() => focus_on_mount && k === kind)) el.focus();
						}}
					/>
					<span>
						<strong>{k}</strong> <small class="text_50">{CORD_SPACE_KIND_DESCRIPTIONS[k]}</small>
					</span>
				</label>
			{/each}
		</fieldset>
		<fieldset>
			<legend>who sees it</legend>
			<label class="row gap_sm">
				<input
					type="radio"
					name="space_audience"
					value={false}
					bind:group={restricted}
					aria-disabled={pending}
					onclick={(e) => {
						if (pending) e.preventDefault();
					}}
				/>
				<span>Everyone in this cord</span>
			</label>
			<label class="row gap_sm">
				<input
					type="radio"
					name="space_audience"
					value={true}
					bind:group={restricted}
					aria-disabled={pending}
					onclick={(e) => {
						if (pending) e.preventDefault();
					}}
				/>
				<span>Only the people you choose</span>
			</label>
		</fieldset>
		{#if restricted}
			{#if members}
				<CordMemberPicker
					{members}
					legend="the people who see it"
					is_checked={(actor_id) => chosen.has(actor_id)}
					onchange={(actor_id, checked) => {
						if (checked) chosen.add(actor_id);
						else chosen.delete(actor_id);
					}}
					disabled={pending}
				/>
			{:else}
				<p class="text_50">loading the cord's members…</p>
			{/if}
		{/if}
	{/snippet}
	{#snippet actions()}
		{#if oncancel}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
	{/snippet}
</CordNameForm>
