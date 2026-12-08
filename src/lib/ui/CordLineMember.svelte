<script lang="ts">
	/**
	 * One member on a line, as the line's page lists them: their name, whether
	 * their mic is on, whether their camera is, whether they share a screen, and
	 * while this tab is on the line with them, whether they're speaking and how
	 * the connection to them stands. Your own row reads your mic, camera, and
	 * screen directly, so the mic and camera show "starting" too.
	 *
	 * @module
	 */

	import type { RoomMember } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
	import { AudioLevelState, create_stream_level_probe } from '@fuzdev/fuz_ui/audio_level.svelte.ts';

	import { cord_call_state_context } from './cord_call_state.svelte.ts';
	import { parse_cord_line_member_state } from './cord_line_wire.ts';

	const {
		member,
		name,
		self,
		in_call
	}: {
		member: RoomMember;
		name: string;
		/** Whether this row is this tab's own seat. */
		self: boolean;
		/** Whether this tab is on the line with them. */
		in_call: boolean;
	} = $props();

	const call_state = cord_call_state_context.get();
	const { mic, camera, remote_audio } = call_state;

	const member_state = $derived(parse_cord_line_member_state(member.state));
	const mic_text = $derived(
		self
			? mic.status === 'live'
				? 'mic on'
				: mic.status === 'starting'
					? 'mic starting…'
					: 'mic off'
			: member_state.mic
				? 'mic on'
				: 'mic off'
	);
	// only a camera that's on is worth a word
	const camera_text = $derived(
		self
			? call_state.camera_live
				? 'camera on'
				: camera.status === 'starting'
					? 'camera starting…'
					: null
			: member_state.camera
				? 'camera on'
				: null
	);
	const screen_text = $derived(
		(self ? call_state.screen_live : member_state.screen) ? 'sharing a screen' : null
	);

	const peer = $derived(
		in_call && !self ? call_state.call?.mesh.peers.get(member.member_id) : null
	);
	const connection_text = $derived(
		!peer || peer.connection_state === 'connected'
			? null
			: peer.connection_state === 'failed'
				? "couldn't connect"
				: 'connecting…'
	);

	// your own level, on the call's graph, while your mic is live
	let self_probe: { read: () => number } | null = null;
	const level = new AudioLevelState({
		read: () => (self ? (self_probe?.read() ?? 0) : remote_audio.read_level(member.member_id))
	});
	$effect(() => {
		if (!in_call) return;
		if (self) {
			const { stream } = mic;
			const { context } = remote_audio;
			if (!stream || !context || mic.status !== 'live') return;
			const probe = create_stream_level_probe(context, stream);
			self_probe = probe;
			const stop = level.start();
			return () => {
				stop();
				self_probe = null;
				probe.close();
			};
		}
		return level.start();
	});
</script>

<li class="row gap_sm">
	<span class="speaking" class:on={level.speaking} aria-hidden="true"></span>
	<span class="ellipsis min-width:0">{name}</span>
	{#if self}<span class="text_50">(you)</span>{/if}
	<span class="text_50 font_size_sm">{mic_text}</span>
	{#if camera_text}
		<span class="text_50 font_size_sm">{camera_text}</span>
	{/if}
	{#if screen_text}
		<span class="text_50 font_size_sm">{screen_text}</span>
	{/if}
	{#if connection_text}
		<span class="text_50 font_size_sm">{connection_text}</span>
	{/if}
</li>

<style>
	.speaking {
		flex: none;
		width: var(--space_sm);
		height: var(--space_sm);
		border-radius: 50%;
		background-color: var(--ink_10);
	}
	.speaking.on {
		background-color: var(--palette_b_60);
	}
</style>
