<script lang="ts">
	/**
	 * The form for adding a space to a cord: its kind, chosen from `kinds`
	 * (the overview's `cord_space_addable_kinds`, the kinds the build mounts
	 * and this frontend can show; never empty, the first chosen at first),
	 * then its name, through `CordNameForm`. The overview shows it open when
	 * the cord has no spaces, and behind an "add a space" button otherwise,
	 * with `oncancel` closing it again.
	 *
	 * @module
	 */

	import { untrack } from 'svelte';
	import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';

	import { CordSpaceName, type CordSpaceKind } from '../cord_action_specs.ts';
	import CordNameForm from './CordNameForm.svelte';
	import { CORD_SPACE_KIND_DESCRIPTIONS } from './cord_spaces_state.svelte.ts';

	const {
		kinds,
		onsubmit,
		oncancel,
		focus_on_mount = false,
		pending = false,
		error = null
	}: {
		/** The kinds to offer, in order; not empty. */
		kinds: ReadonlyArray<CordSpaceKind>;
		/** Called with the chosen kind and the trimmed, valid name; resolves to whether it succeeded. */
		onsubmit: (kind: CordSpaceKind, name: string) => Promise<boolean>;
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
</script>

<CordNameForm
	onsubmit={(name) => onsubmit(kind, name)}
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
	{/snippet}
	{#snippet actions()}
		{#if oncancel}
			<button type="button" onclick={oncancel}>cancel</button>
		{/if}
	{/snippet}
</CordNameForm>
