<script lang="ts">
	/**
	 * The call's controls, shared by the rail's call bar and the line's page:
	 * the mic and camera toggles, leave, and, while the browser has paused the
	 * call's sound, a button to hear it again, and a note when the call can't
	 * connect (`connect_failed`). The mic reads "starting" from the
	 * press until its first sound, so nobody thinks they're heard before they
	 * are, and turning either off releases the device.
	 *
	 * The camera turns on only where `offer_camera` is set, the line's page,
	 * so you see yourself as it starts; elsewhere (the rail) its button shows
	 * only while it's on, to turn it off. While `CORD_LINE_VIDEO_MAX` others
	 * have theirs on, the on button is disabled, with a note.
	 *
	 * @module
	 */

	import { LOCAL_MEDIA_SILENT_MESSAGE } from '@fuzdev/fuz_ui/local_media.svelte.ts';

	import { CORD_LINE_VIDEO_MAX, cord_call_state_context } from './cord_call_state.svelte.ts';
	import { CORD_CALL_CONNECT_FAILED_MESSAGE } from './cord_errors.ts';

	const {
		size,
		offer_camera = false
	}: {
		size?: 'sm';
		/** Whether the camera may turn on here, not only off. */
		offer_camera?: boolean;
	} = $props();

	const call_state = cord_call_state_context.get();
	const { mic, camera, remote_audio } = call_state;

	const mic_label = $derived(
		mic.status === 'off'
			? 'turn mic on'
			: mic.status === 'starting'
				? 'mic starting…'
				: 'turn mic off'
	);
	const camera_label = $derived(
		camera.status === 'off'
			? 'turn camera on'
			: camera.status === 'starting'
				? 'camera starting…'
				: 'turn camera off'
	);
	const camera_capped = $derived(call_state.camera_capped);
	const cap_note_id = $props.id();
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
	{#if offer_camera || camera.status !== 'off'}
		<button
			type="button"
			class:sized_sm={size === 'sm'}
			aria-pressed={camera.status !== 'off'}
			disabled={camera_capped}
			aria-describedby={offer_camera && camera_capped ? cap_note_id : undefined}
			onclick={() => call_state.toggle_camera()}
		>
			{camera_label}
		</button>
	{/if}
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
{#if camera.error}
	<p class="color_c_50 font_size_sm mb_0">{camera.error.message}</p>
{:else if offer_camera && camera_capped}
	<p id={cap_note_id} class="text_50 font_size_sm mb_0">
		{CORD_LINE_VIDEO_MAX} others have their cameras on, as many as a line asks for at once. Yours
		can go on when one goes off.
	</p>
{/if}
