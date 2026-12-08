<script lang="ts">
	/**
	 * The form for adding a space to a cord: its kind, chosen from the kinds
	 * this frontend can show, then its name, through `CordNameForm`. The overview shows it
	 * open when the cord has no spaces, and behind an "add a space" button
	 * otherwise, with `oncancel` closing it again.
	 *
	 * @module
	 */

	import { untrack } from 'svelte';

	import { CordSpaceKind, CordSpaceName } from '../cord_action_specs.ts';
	import CordNameForm from './CordNameForm.svelte';

	const {
		onsubmit,
		oncancel,
		focus_on_mount = false,
		pending = false,
		error = null
	}: {
		/** Called with the chosen kind and the trimmed, valid name; resolves to whether it succeeded. */
		onsubmit: (kind: CordSpaceKind, name: string) => Promise<boolean>;
		/** Shows a cancel button that calls this, for a form opened from a button. */
		oncancel?: () => void;
		/** Focus the chosen kind when the form mounts, as when a button opened it. */
		focus_on_mount?: boolean;
		/** True while the submitted request runs. */
		pending?: boolean;
		/** The server's error for the last submit, if any. */
		error?: string | null;
	} = $props();

	/**
	 * Each kind's words, or `null` for a kind this frontend can't show yet, so
	 * isn't offered; keyed by every kind so a new one can't go unconsidered.
	 */
	const SPACE_KINDS: Record<CordSpaceKind, { description: string } | null> = {
		line: {
			description: 'a live room for voice, video, and screenshare, with text that isn’t kept'
		},
		chat: {
			description: 'messages that are kept, for everyone in the cord to read back through'
		}
	};
	const kinds = CordSpaceKind.def.filter((k) => SPACE_KINDS[k] !== null);

	let kind: CordSpaceKind = $state.raw('line');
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
						<strong>{k}</strong> <small class="text_50">{SPACE_KINDS[k]?.description}</small>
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
