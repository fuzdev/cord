<script lang="ts">
	/**
	 * The call's controls, shared by the rail's call bar and the line's page:
	 * the mic and camera toggles, sharing the screen, leave, and, while the
	 * browser has paused the call's sound, a button to hear it again, and a note
	 * when the call can't connect (`connect_failed`). The mic reads "starting"
	 * from the press until its first sound, so nobody thinks they're heard
	 * before they are, and turning any of them off releases the device.
	 *
	 * The camera and the screen turn on only where `offer_video` is set, the
	 * line's page, so you see yourself as the camera starts; elsewhere (the
	 * rail) each one's button shows only while it's on, to turn it off. The
	 * share button hides where the browser can't share a screen (phones). While
	 * `CORD_LINE_VIDEO_MAX` cameras and screens are on, yours included, a
	 * button that would turn on another is disabled, with a note.
	 *
	 * @module
	 */

	import { LOCAL_MEDIA_SILENT_MESSAGE } from '@fuzdev/fuz_ui/local_media.svelte.ts';

	import { CORD_LINE_VIDEO_MAX, cord_call_state_context } from './cord_call_state.svelte.ts';
	import { CORD_CALL_CONNECT_FAILED_MESSAGE } from './cord_errors.ts';

	const {
		size,
		offer_video = false
	}: {
		size?: 'sm';
		/** Whether the camera and the screen may turn on here, not only off. */
		offer_video?: boolean;
	} = $props();

	const call_state = cord_call_state_context.get();
	const { mic, camera, screen, remote_audio } = call_state;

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
	const screen_label = $derived(
		screen.status === 'off'
			? 'share your screen'
			: screen.status === 'starting'
				? 'choosing a screen…'
				: 'stop sharing'
	);
	const video_capped = $derived(call_state.video_capped);
	const camera_held = $derived(camera.status === 'off' && video_capped);
	const screen_held = $derived(screen.status === 'off' && video_capped);
	const offer_screen = $derived(offer_video && call_state.can_share_screen);
	// the note shows where something it holds back is offered
	const cap_noted = $derived(offer_video && (camera_held || (offer_screen && screen_held)));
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
	{#if offer_video || camera.status !== 'off'}
		<button
			type="button"
			class:sized_sm={size === 'sm'}
			aria-pressed={camera.status !== 'off'}
			disabled={camera_held}
			aria-describedby={cap_noted && camera_held ? cap_note_id : undefined}
			onclick={() => call_state.toggle_camera()}
		>
			{camera_label}
		</button>
	{/if}
	{#if offer_screen || screen.status !== 'off'}
		<button
			type="button"
			class:sized_sm={size === 'sm'}
			aria-pressed={screen.status !== 'off'}
			disabled={screen_held}
			aria-describedby={cap_noted && screen_held ? cap_note_id : undefined}
			onclick={() => call_state.toggle_screen()}
		>
			{screen_label}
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
	<p class="negative_60 font_size_sm mb_0">{CORD_CALL_CONNECT_FAILED_MESSAGE}</p>
{/if}
{#if mic.error}
	<p class="negative_60 font_size_sm mb_0">{mic.error.message}</p>
{:else if mic.silent}
	<p class="text_50 font_size_sm mb_0">{LOCAL_MEDIA_SILENT_MESSAGE}</p>
{/if}
{#if camera.error}
	<p class="negative_60 font_size_sm mb_0">{camera.error.message}</p>
{/if}
{#if screen.error}
	<p class="negative_60 font_size_sm mb_0">{screen.error.message}</p>
{/if}
{#if cap_noted}
	<p id={cap_note_id} class="text_50 font_size_sm mb_0">
		{CORD_LINE_VIDEO_MAX} cameras and screens are on, the most a line allows. Another can turn on
		when one turns off.
	</p>
{/if}
