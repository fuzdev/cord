<script lang="ts">
	/**
	 * The account's roster setting, on `/account`: one checkbox, whether the
	 * members of your cords see you online, with what it shows and to whom,
	 * that it's off until you turn it on, that each cord can differ, and what
	 * the instance sees either way. A change saves at once; a refused one
	 * puts the box back and says why.
	 *
	 * @module
	 */

	import Alert from '@fuzdev/fuz_ui/Alert.svelte';

	import { cord_presence_state_context } from './cord_presence_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';

	const format_error = use_format_cord_error();
	const presence_state = cord_presence_state_context.get();
	const checkbox_id = $props.id();

	const onchange = async (e: Event & { currentTarget: HTMLInputElement }): Promise<void> => {
		const input = e.currentTarget;
		const saved = await presence_state.set_visible(input.checked);
		// refused, the box shows the setting as it stands
		if (!saved && presence_state.visible !== null) input.checked = presence_state.visible;
	};
</script>

<section>
	<h2>being seen online</h2>
	<p>
		When this is on, the members of your cords can see when you have Cord open: that you're here,
		and not which space you're in or what you're doing. It's off until you turn it on, and each
		cord's page lets you choose differently there.
	</p>
	<p class="text_50">
		The instance knows when you're connected either way. This decides only what other members see.
	</p>
	{#if presence_state.loaded}
		<label for={checkbox_id} class="row gap_sm">
			<input
				id={checkbox_id}
				type="checkbox"
				checked={presence_state.visible}
				disabled={presence_state.save.loading}
				{onchange}
			/>
			show me as online in my cords
		</label>
		{#if presence_state.save.error}
			<p class="negative_60 font_size_sm">
				Couldn't save that: {format_error(presence_state.save.error)}
			</p>
		{/if}
	{:else if presence_state.load.error}
		<Alert status="error">
			<p>Couldn't load this setting: {format_error(presence_state.load.error)}</p>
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
