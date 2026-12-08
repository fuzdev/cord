<script lang="ts">
	/**
	 * The call's controls, shared by the rail's call bar and the line's page:
	 * the mic toggle, leave, and, while the browser has paused the call's
	 * sound, a button to hear it again, and a note when the call can't
	 * connect (`connect_failed`). The mic reads "starting" from the
	 * press until its first sound, so nobody thinks they're heard before they
	 * are, and turning it off releases the device.
	 *
	 * @module
	 */

	import { LOCAL_MEDIA_SILENT_MESSAGE } from '@fuzdev/fuz_ui/local_media.svelte.ts';

	import { cord_call_state_context } from './cord_call_state.svelte.ts';
	import { CORD_CALL_CONNECT_FAILED_MESSAGE } from './cord_errors.ts';

	const { size }: { size?: 'sm' } = $props();

	const call_state = cord_call_state_context.get();
	const { mic, remote_audio } = call_state;

	const mic_label = $derived(
		mic.status === 'off'
			? 'turn mic on'
			: mic.status === 'starting'
				? 'mic starting…'
				: 'turn mic off'
	);
</script>

<div class="row_wrap gap_sm">
	<button
		type="button"
		class:sized_sm={size === 'sm'}
		aria-pressed={mic.status !== 'off'}
		onclick={() => call_state.toggle_mic()}
	>
		{mic_label}
	</button>
	<button type="button" class:sized_sm={size === 'sm'} onclick={() => call_state.leave()}>
		leave
	</button>
	{#if remote_audio.needs_resume}
		<button type="button" class:sized_sm={size === 'sm'} onclick={() => void remote_audio.resume()}>
			tap to hear the line
		</button>
	{/if}
</div>
{#if call_state.connect_failed}
	<p class="color_c_50 font_size_sm mb_0">{CORD_CALL_CONNECT_FAILED_MESSAGE}</p>
{/if}
{#if mic.error}
	<p class="color_c_50 font_size_sm mb_0">{mic.error.message}</p>
{:else if mic.silent}
	<p class="text_50 font_size_sm mb_0">{LOCAL_MEDIA_SILENT_MESSAGE}</p>
{/if}
