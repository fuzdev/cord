<script lang="ts">
	/**
	 * Whether this cord's members see you online, on its overview: three
	 * choices, to follow your account's setting (saying what it comes to
	 * now), to show you here, or to hide you here, whatever the account's
	 * setting says. Choosing changes nothing until "save", since arrowing
	 * through radio buttons picks each one on the way; the save sets or
	 * clears the cord's override (`CordPresenceState.set_cord`). Links to
	 * `/account`, where the account's setting lives. A failed load offers to
	 * try again, as `/account` does.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';

	import {
		cord_presence_state_context,
		to_cord_presence_choice,
		to_cord_presence_override,
		type CordPresenceChoice
	} from './cord_presence_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';

	const {
		cord_id
	}: {
		cord_id: Uuid;
	} = $props();

	const format_error = use_format_cord_error();
	const presence_state = cord_presence_state_context.get();

	const current = $derived(to_cord_presence_choice(presence_state.override(cord_id)));
	// the choice made and not yet saved, if any
	let draft: CordPresenceChoice | null = $state.raw(null);
	const chosen = $derived(draft ?? current);
	const saving = $derived(presence_state.save_cord.loading(cord_id));
	const error = $derived(presence_state.save_cord.error(cord_id));
	const shown = $derived(presence_state.shown_in(cord_id));
	const group_name = $props.id();

	const save = async (e: SubmitEvent): Promise<void> => {
		e.preventDefault();
		if (draft === null || draft === current || saving) return;
		const choice = draft;
		if (await presence_state.set_cord(cord_id, to_cord_presence_override(choice))) {
			if (draft === choice) draft = null;
		}
	};
</script>

<section>
	<h2>being seen online here</h2>
	{#if presence_state.loaded}
		<p>
			{shown
				? 'The members of this cord can see when you have Cord open.'
				: "The members of this cord don't see when you have Cord open."}
		</p>
		<form onsubmit={save}>
			<fieldset>
				<legend>in this cord</legend>
				<label class="row gap_sm">
					<input
						type="radio"
						name={group_name}
						value="follow"
						checked={chosen === 'follow'}
						onchange={() => (draft = 'follow')}
					/>
					<span>
						follow my account setting
						<small class="text_50">
							({presence_state.visible ? 'right now, shown' : 'right now, hidden'})
						</small>
					</span>
				</label>
				<label class="row gap_sm">
					<input
						type="radio"
						name={group_name}
						value="shown"
						checked={chosen === 'shown'}
						onchange={() => (draft = 'shown')}
					/>
					show me here
				</label>
				<label class="row gap_sm">
					<input
						type="radio"
						name={group_name}
						value="hidden"
						checked={chosen === 'hidden'}
						onchange={() => (draft = 'hidden')}
					/>
					hide me here
				</label>
			</fieldset>
			<div class="row gap_sm">
				<PendingButton type="submit" pending={saving} disabled={chosen === current}>
					save
				</PendingButton>
				{#if chosen !== current}
					<small class="text_50">not saved yet</small>
				{/if}
			</div>
		</form>
		{#if error}
			<p class="negative_60 font_size_sm">Couldn't save that: {format_error(error)}</p>
		{/if}
		<p class="text_50 font_size_sm">
			Your account setting is on <a href={resolve('/account')}>your account page</a>.
		</p>
	{:else if presence_state.load.error}
		<Alert status="error">
			<p>Couldn't load whether you're seen here: {format_error(presence_state.load.error)}</p>
		</Alert>
		<button
			type="button"
			disabled={presence_state.load.loading}
			onclick={() => void presence_state.fetch()}
		>
			try again
		</button>
	{:else}
		<p class="text_50">loading…</p>
	{/if}
</section>
