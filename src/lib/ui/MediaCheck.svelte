<script lang="ts">
	/**
	 * A local check of the mic, camera, and screen share: the camera on
	 * screen, a live mic level, a recording to play back, a WebRTC call to
	 * itself, the devices the browser offers, and what each track actually
	 * got. Nothing leaves the browser, so it needs no account.
	 *
	 * The mic, the camera, and the screen are each a fuz_ui `LocalMedia`,
	 * and the devices, permissions, and picks a `MediaDevicesState`; the
	 * failures read through fuz_ui's media error words. The mic's level and
	 * the recording and loopback read the mic's and camera's tracks as one
	 * stream.
	 *
	 * Browser APIs run only from the mount and the buttons, so the page
	 * prerenders.
	 *
	 * @module
	 */

	import { onMount } from 'svelte';
	import { can_choose_audio_output } from '@fuzdev/fuz_ui/audio_output.ts';
	import { LocalMedia, LOCAL_MEDIA_SILENT_MESSAGE } from '@fuzdev/fuz_ui/local_media.svelte.ts';
	import { MediaDevicesState } from '@fuzdev/fuz_ui/media_devices.svelte.ts';
	import { to_media_access_error } from '@fuzdev/fuz_ui/media_errors.ts';

	import MediaMic from './MediaMic.svelte';
	import MediaRecording from './MediaRecording.svelte';
	import MediaLoopback from './MediaLoopback.svelte';
	import MediaSpeakerTest from './MediaSpeakerTest.svelte';

	const RESOLUTIONS = [
		{ label: '640×480', width: 640, height: 480 },
		{ label: '1280×720', width: 1280, height: 720 },
		{ label: '1920×1080', width: 1920, height: 1080 },
		{ label: '3840×2160', width: 3840, height: 2160 }
	];
	const ASPECT_RATIOS = [
		{ label: '4:3', value: 4 / 3 },
		{ label: '16:9', value: 16 / 9 }
	];
	const FRAME_RATES = [15, 24, 30, 60];

	// read on mount, since the page prerenders
	let supported = $state.raw(true);
	let secure = $state.raw(true);
	let has_display_media = $state.raw(false);
	let has_webrtc = $state.raw(false);
	let can_output = $state.raw(false);
	let browser_rows: Array<[string, string]> = $state.raw([]);

	// the devices on offer, the permissions, and the picks; it reads nothing
	// until the mount listens
	const devices = new MediaDevicesState();
	const { audio_inputs, video_inputs, audio_outputs } = $derived(devices);
	// the output device for everything this page plays, empty for the default
	const sink_id = $derived(devices.selection.audiooutput);
	let output_error: string | null = $state.raw(null);

	let want_audio = $state(true);
	let want_video = $state(true);
	let echo_cancellation = $state(true);
	let noise_suppression = $state(true);
	let auto_gain_control = $state(true);
	// indexes into the lists above, or -1 for the camera's own choice
	let resolution_index = $state(-1);
	let aspect_index = $state(-1);
	let frame_rate = $state(0);
	let video_error: string | null = $state.raw(null);

	// each off until started, and released by stop; the processing and the
	// picked devices are read at each start
	const mic = new LocalMedia({
		kind: 'mic',
		track_constraints: () => ({
			deviceId: devices.to_device_constraint('audioinput'),
			echoCancellation: echo_cancellation,
			noiseSuppression: noise_suppression,
			autoGainControl: auto_gain_control
		})
	});
	const camera = new LocalMedia({
		kind: 'camera',
		track_constraints: () => to_video_constraints()
	});
	const screen = new LocalMedia({
		kind: 'screen',
		display_options: () => ({ video: true, audio: true })
	});

	// the mic's and camera's tracks as one stream, for the recording and the
	// loopback: made once per start, so they mount once, and kept through a
	// device's unplug, so a recording in progress isn't lost
	let stream: MediaStream | null = $state.raw(null);
	let starting = $state.raw(false);
	let error: string | null = $state.raw(null);
	const start_error = $derived(error ?? mic.error?.message ?? camera.error?.message ?? null);

	// the camera's measured frames
	let video_el: HTMLVideoElement | undefined = $state();
	let video_size = $state.raw('');
	let fps: number | null = $state.raw(null);

	let screen_el: HTMLVideoElement | undefined = $state();

	// the camera's average brightness, 0 to 1
	let brightness: number | null = $state.raw(null);
	const DIM_BRIGHTNESS = 0.25;

	interface TrackInfo {
		label: string;
		state: string;
		muted: boolean;
		settings: Array<[string, string]>;
		capabilities: Array<[string, string]>;
	}

	const HIDDEN_KEYS = new Set(['deviceId', 'groupId']);
	const format_setting = (value: unknown): string => {
		if (Array.isArray(value)) return value.join(', ');
		if (typeof value === 'number') return String(Math.round(value * 1000) / 1000);
		if (value && typeof value === 'object') {
			// a capability range
			const { min, max } = value as { min?: number; max?: number };
			return `${format_setting(min)} – ${format_setting(max)}`;
		}
		return String(value);
	};
	const to_rows = (record: object): Array<[string, string]> =>
		Object.entries(record)
			.filter(([key]) => !HIDDEN_KEYS.has(key))
			.map(([key, value]) => [key, format_setting(value)]);

	const to_track_info = (track: MediaStreamTrack, muted: boolean): TrackInfo => ({
		label: track.label,
		state: track.readyState,
		muted,
		settings: to_rows(track.getSettings()),
		// Firefox has no `getCapabilities`
		capabilities: 'getCapabilities' in track ? to_rows(track.getCapabilities()) : []
	});

	// bumped when a track's settings change in place, so its table reads them again
	let settings_version = $state.raw(0);
	const audio_track_info = $derived(
		settings_version >= 0 && mic.track ? to_track_info(mic.track, mic.track_muted) : null
	);
	const video_track_info = $derived(
		settings_version >= 0 && camera.track ? to_track_info(camera.track, camera.track_muted) : null
	);
	const screen_info = $derived(
		screen.track ? to_track_info(screen.track, screen.track_muted) : null
	);

	// Linux lists a "Monitor of" input for every output: it records what plays
	const is_output_monitor = (d: MediaDeviceInfo): boolean => d.label.startsWith('Monitor of ');

	const to_video_constraints = (): MediaTrackConstraints => {
		const resolution = RESOLUTIONS[resolution_index];
		const aspect = ASPECT_RATIOS[aspect_index];
		return {
			deviceId: devices.to_device_constraint('videoinput'),
			width: resolution ? { ideal: resolution.width } : undefined,
			height: resolution ? { ideal: resolution.height } : undefined,
			aspectRatio: aspect ? { ideal: aspect.value } : undefined,
			frameRate: frame_rate ? { ideal: frame_rate } : undefined
		};
	};

	// the camera's size and rate change live, without a restart
	const apply_video_constraints = async (): Promise<void> => {
		const track = camera.track;
		if (!track) return;
		video_error = null;
		const { deviceId: _, ...constraints } = to_video_constraints();
		try {
			await track.applyConstraints(constraints);
		} catch (err) {
			video_error = to_media_access_error(err, 'camera').message;
		}
		fps = null;
		settings_version++;
	};

	// bumped by each stop, so a start a stop overtook acquires nothing more
	let generation = 0;

	const stop = (): void => {
		generation++;
		mic.stop();
		camera.stop();
		stream = null;
		video_error = null;
		video_size = '';
		fps = null;
		brightness = null;
	};

	const start = async (): Promise<void> => {
		if (starting) return;
		stop();
		error = null;
		if (!want_audio && !want_video) {
			error = 'Pick the mic, the camera, or both.';
			return;
		}
		starting = true;
		// read after this start's own stop above
		const current = generation;
		try {
			// one after the other, so a refusal of one still leaves the other to ask
			if (want_audio) await mic.start();
			if (current !== generation) return;
			if (want_video) await camera.start();
			if (current !== generation) return;
			const tracks = [...(mic.stream?.getTracks() ?? []), ...(camera.stream?.getTracks() ?? [])];
			stream = tracks.length ? new MediaStream(tracks) : null;
			// labels arrive only once a permission is granted
			await devices.refresh();
		} finally {
			starting = false;
		}
	};

	$effect(() => {
		if (video_el) video_el.srcObject = camera.stream;
	});
	$effect(() => {
		if (screen_el) screen_el.srcObject = screen.stream;
	});

	// counts the frames the camera actually delivers, where the browser can
	$effect(() => {
		const el = video_el;
		if (!el || !camera.track) return;
		if (!('requestVideoFrameCallback' in el)) return;
		let handle: number;
		let window_start = 0;
		let window_frames = 0;
		const on_frame = (now: number): void => {
			video_size = `${el.videoWidth}×${el.videoHeight}`;
			if (!window_start) window_start = now;
			window_frames++;
			if (now - window_start >= 1000) {
				fps = Math.round((window_frames * 1000) / (now - window_start));
				window_start = now;
				window_frames = 0;
			}
			handle = el.requestVideoFrameCallback(on_frame);
		};
		handle = el.requestVideoFrameCallback(on_frame);
		return () => el.cancelVideoFrameCallback(handle);
	});

	const selected_label = (list: Array<MediaDeviceInfo>, id: string): string =>
		list.find((d) => d.deviceId === id)?.label || '(unnamed)';

	// Firefox asks the viewer for an output it hasn't listed yet
	const pick_output = async (): Promise<void> => {
		output_error = null;
		const picked = await devices.pick_audio_output();
		if (!picked.ok) output_error = picked.error.message;
	};

	// samples a tiny copy of the frame twice a second
	$effect(() => {
		const el = video_el;
		if (!el || !camera.track) return;
		const canvas = document.createElement('canvas');
		canvas.width = 32;
		canvas.height = 18;
		const g = canvas.getContext('2d', { willReadFrequently: true });
		if (!g) return;
		const timer = setInterval(() => {
			if (el.readyState < 2) return;
			g.drawImage(el, 0, 0, canvas.width, canvas.height);
			const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
			let sum = 0;
			for (let i = 0; i < data.length; i += 4) {
				sum += 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
			}
			brightness = sum / (data.length / 4) / 255;
		}, 500);
		return () => clearInterval(timer);
	});

	const BROWSERS: Array<[RegExp, string]> = [
		[/Edg\/([\d.]+)/, 'Edge'],
		[/Firefox\/([\d.]+)/, 'Firefox'],
		[/Chrome\/([\d.]+)/, 'Chromium'],
		[/Version\/([\d.]+).*Safari/, 'Safari']
	];
	const to_browser_name = (ua: string): string => {
		for (const [pattern, name] of BROWSERS) {
			const match = pattern.exec(ua);
			if (match) return `${name} ${match[1]}`;
		}
		return ua;
	};
	// the codecs a call can send, without the helpers that ride along
	const CODEC_HELPERS = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03', 'telephone-event', 'cn']);
	const to_codecs = (kind: 'audio' | 'video'): string => {
		const codecs = RTCRtpSender.getCapabilities(kind)?.codecs ?? [];
		const names = codecs
			.map((c) => c.mimeType.split('/')[1] ?? c.mimeType)
			.filter((name) => !CODEC_HELPERS.has(name.toLowerCase()));
		return [...new Set(names)].join(', ') || '–';
	};
	const to_browser_rows = (): Array<[string, string]> => {
		const rows: Array<[string, string]> = [
			['browser', to_browser_name(navigator.userAgent)],
			['CPU threads', String(navigator.hardwareConcurrency || '–')]
		];
		// Chromium's own estimate of the connection
		const connection = (
			navigator as Navigator & {
				connection?: { effectiveType?: string; downlink?: number; rtt?: number };
			}
		).connection;
		if (connection?.effectiveType) {
			rows.push([
				'connection',
				`${connection.effectiveType} · ~${connection.downlink} Mbps · ~${connection.rtt} ms (the browser’s estimate)`
			]);
		}
		if ('RTCRtpSender' in window && 'getCapabilities' in RTCRtpSender) {
			rows.push(['audio codecs', to_codecs('audio')], ['video codecs', to_codecs('video')]);
		}
		return rows;
	};

	onMount(() => {
		secure = window.isSecureContext;
		can_output = can_choose_audio_output();
		browser_rows = to_browser_rows();
		supported = !!navigator.mediaDevices?.getUserMedia;
		has_display_media = !!navigator.mediaDevices?.getDisplayMedia;
		has_webrtc = 'RTCPeerConnection' in window;
		if (!supported) return;
		const unlisten = devices.listen();
		return () => {
			unlisten();
			stop();
			screen.stop();
		};
	});
</script>

{#if !supported}
	<p>
		This browser doesn’t offer the mic or camera here.
		{#if !secure}It needs a secure page: <code>https://</code> or <code>localhost</code>.{/if}
	</p>
{:else}
	<div class="av-layout">
		<div class="av-grid">
			<div class="av-column">
				<!-- the feed sits flush to the panel's edges, the text below padded -->
				<section class="panel camera-panel" aria-label="camera">
					{#if video_track_info}
						<!-- mirrored, as a self view reads naturally -->
						<video bind:this={video_el} class="preview flush mirrored" autoplay playsinline muted
						></video>
						<div class="p_md">
							<p class="text_50">{video_track_info.label}</p>
							<p class="font_family_mono font_size_sm">
								{video_size || '…'}{#if fps !== null}
									· {fps} fps measured
								{/if}{#if brightness !== null}
									· brightness {Math.round(brightness * 100)}%
								{/if}
							</p>
							{#if brightness !== null && brightness < DIM_BRIGHTNESS}
								<p class="font_size_sm">
									<strong class="color_e_60">dim</strong>: more light on your face helps the
									picture, and lets the camera keep its frame rate.
								</p>
							{/if}
							{#if video_error}<p class="color_c_50">{video_error}</p>{/if}
							<p class="text_50 font_size_sm">
								The size and frame rate are requests: the camera picks its nearest mode, and the
								real one shows here and under tracks. A camera that can’t keep its frame rate in dim
								light lowers it.
							</p>
						</div>
					{:else}
						<div class="preview flush preview-empty text_50">
							{#if stream}
								the camera is off
							{:else}
								<span>
									press
									<button type="button" class="inline" onclick={start} disabled={starting}>
										start
									</button>
									to see your camera
								</span>
							{/if}
						</div>
					{/if}
				</section>
				{#if audio_track_info && mic.stream}
					<section class="panel p_md">
						<h2 class="mb_lg">mic</h2>
						<p class="text_50">{audio_track_info.label}</p>
						{#if mic.silent}<p class="font_size_sm">{LOCAL_MEDIA_SILENT_MESSAGE}</p>{/if}
						{#key mic.stream}
							<MediaMic stream={mic.stream} {sink_id} />
						{/key}
					</section>
				{/if}
			</div>
			<div class="av-column">
				<section class="panel p_md setup">
					<h2 class="mb_lg">setup</h2>
					<div class="row_wrap gap_md">
						{#if stream}
							<button type="button" onclick={stop}>stop</button>
						{:else}
							<button type="button" onclick={start} disabled={starting}>
								{starting ? 'starting…' : 'start'}
							</button>
						{/if}
						<label class="row gap_xs">
							<input type="checkbox" bind:checked={want_audio} disabled={!!stream} /> mic
						</label>
						<label class="row gap_xs">
							<input type="checkbox" bind:checked={want_video} disabled={!!stream} /> camera
						</label>
					</div>
					<fieldset>
						<legend>devices</legend>
						<div class="fields">
							<label>
								<div class="title">mic</div>
								<select
									value={devices.selection.audioinput}
									onchange={(e) => devices.select('audioinput', e.currentTarget.value)}
									disabled={!!stream || !want_audio}
								>
									<option value="">default</option>
									{#each audio_inputs as d, i (d.deviceId)}
										<option value={d.deviceId}>
											{d.label || `mic ${i + 1}`}{is_output_monitor(d)
												? ' (computer audio, not a mic)'
												: ''}
										</option>
									{/each}
								</select>
							</label>
							<label>
								<div class="title">camera</div>
								<select
									value={devices.selection.videoinput}
									onchange={(e) => devices.select('videoinput', e.currentTarget.value)}
									disabled={!!stream || !want_video}
								>
									<option value="">default</option>
									{#each video_inputs as d, i (d.deviceId)}
										<option value={d.deviceId}>{d.label || `camera ${i + 1}`}</option>
									{/each}
								</select>
							</label>
							<label>
								<div class="title">speakers</div>
								<select
									value={sink_id}
									onchange={(e) => devices.select('audiooutput', e.currentTarget.value)}
									disabled={!can_output}
								>
									<option value="">default</option>
									{#each audio_outputs as d, i (d.deviceId)}
										{#if d.deviceId !== 'default'}
											<option value={d.deviceId}>{d.label || `output ${i + 1}`}</option>
										{/if}
									{/each}
								</select>
							</label>
						</div>
						{#if !can_output}
							<p class="text_50 font_size_sm">
								This browser plays through the system’s default output only.
							</p>
						{:else if devices.can_pick_audio_output}
							<p class="font_size_sm">
								Not listed?
								<button type="button" class="inline" onclick={pick_output}>choose an output</button>
							</p>
						{/if}
						{#if output_error}<p class="color_c_50">{output_error}</p>{/if}
						<MediaSpeakerTest {sink_id} />
					</fieldset>
					<fieldset>
						<legend>camera</legend>
						<div class="fields">
							<label>
								<div class="title">size</div>
								<select
									bind:value={resolution_index}
									onchange={apply_video_constraints}
									disabled={!want_video}
								>
									<option value={-1}>camera’s choice</option>
									{#each RESOLUTIONS as r, i (r.label)}
										<option value={i}>{r.label}</option>
									{/each}
								</select>
							</label>
							<label>
								<div class="title">shape</div>
								<select
									bind:value={aspect_index}
									onchange={apply_video_constraints}
									disabled={!want_video}
								>
									<option value={-1}>camera’s choice</option>
									{#each ASPECT_RATIOS as a, i (a.label)}
										<option value={i}>{a.label}</option>
									{/each}
								</select>
							</label>
							<label>
								<div class="title">frame rate</div>
								<select
									bind:value={frame_rate}
									onchange={apply_video_constraints}
									disabled={!want_video}
								>
									<option value={0}>camera’s choice</option>
									{#each FRAME_RATES as rate (rate)}
										<option value={rate}>{rate} fps</option>
									{/each}
								</select>
							</label>
						</div>
					</fieldset>
					<fieldset>
						<legend>mic processing</legend>
						<div class="row_wrap gap_lg">
							<label class="row">
								<input type="checkbox" bind:checked={echo_cancellation} disabled={!!stream} /> echo
								cancellation
							</label>
							<label class="row">
								<input type="checkbox" bind:checked={noise_suppression} disabled={!!stream} /> noise
								suppression
							</label>
							<label class="row">
								<input type="checkbox" bind:checked={auto_gain_control} disabled={!!stream} /> auto
								gain
							</label>
						</div>
						<p class="text_50 font_size_sm">These take effect on the next start.</p>
					</fieldset>
					{#if start_error}<p class="color_c_50">{start_error}</p>{/if}
				</section>
				{#if stream}
					<section class="panel p_md">
						<h2 class="mb_lg">record and play back</h2>
						<MediaRecording {stream} {sink_id} />
					</section>
					<section class="panel p_md">
						<h2 class="mb_lg">tracks</h2>
						<div class="row_wrap gap_xl align-items:start">
							{#if audio_track_info}{@render track_table(audio_track_info)}{/if}
							{#if video_track_info}{@render track_table(video_track_info)}{/if}
						</div>
					</section>
				{/if}
				<section class="panel p_md">
					<h2 class="mb_lg">screen share</h2>
					{#if screen.stream}
						<video bind:this={screen_el} class="preview" autoplay playsinline muted></video>
						<button type="button" onclick={() => screen.stop()}>stop sharing</button>
						{#if screen_info}{@render track_table(screen_info)}{/if}
					{:else}
						<button type="button" onclick={() => void screen.start()}>
							share a screen or window
						</button>
					{/if}
					{#if screen.error}<p class="color_c_50">{screen.error.message}</p>{/if}
				</section>
				{#if stream}
					<section class="panel p_md">
						<h2 class="mb_lg">WebRTC loopback</h2>
						<MediaLoopback {stream} {sink_id} />
					</section>
				{/if}

				<section class="panel p_md">
					<h2 class="mb_lg">browser</h2>
					<table class="font_size_sm">
						<tbody>
							<tr>
								<th scope="row">secure page</th>
								<td>{secure ? 'yes' : 'no'}</td>
							</tr>
							<tr>
								<th scope="row">mic permission</th>
								<td>{devices.microphone_permission}</td>
							</tr>
							<tr>
								<th scope="row">camera permission</th>
								<td>{devices.camera_permission}</td>
							</tr>
							<tr>
								<th scope="row">screen share</th>
								<td>{has_display_media ? 'yes' : 'no'}</td>
							</tr>
							<tr>
								<th scope="row">WebRTC</th>
								<td>{has_webrtc ? 'yes' : 'no'}</td>
							</tr>
							{#each browser_rows as [key, value] (key)}
								<tr>
									<th scope="row">{key}</th>
									<td>{value}</td>
								</tr>
							{/each}
							{#if mic.device_id}
								<tr>
									<th scope="row">using mic</th>
									<td>{selected_label(audio_inputs, mic.device_id)}</td>
								</tr>
							{/if}
							{#if camera.device_id}
								<tr>
									<th scope="row">using camera</th>
									<td>{selected_label(video_inputs, camera.device_id)}</td>
								</tr>
							{/if}
						</tbody>
					</table>
					<h3 class="mb_lg">devices</h3>
					{#if !devices.devices.length}
						<p class="text_50">none found</p>
					{:else}
						<ul class="font_size_sm">
							{#each [...audio_inputs, ...video_inputs, ...audio_outputs] as d, i (d.kind +
								d.deviceId +
								i
							)}
								<li>
									<span class="text_50">{d.kind}</span>
									{d.label || '(name hidden until a permission is granted)'}
								</li>
							{/each}
						</ul>
					{/if}
				</section>
			</div>
		</div>
	</div>
{/if}

{#snippet track_table(info: TrackInfo)}
	<div>
		<table class="font_size_sm">
			<caption class="text-align:left">{info.label}</caption>
			<tbody>
				<tr>
					<th scope="row">state</th>
					<td>{info.state}{info.muted ? ' (muted by the source)' : ''}</td>
				</tr>
				{#each info.settings as [key, value] (key)}
					<tr>
						<th scope="row">{key}</th>
						<td class="font_family_mono">{value}</td>
					</tr>
				{/each}
			</tbody>
		</table>
		{#if info.capabilities.length}
			<details>
				<summary class="font_size_sm">what it can do</summary>
				<table class="font_size_sm">
					<tbody>
						{#each info.capabilities as [key, value] (key)}
							<tr>
								<th scope="row">{key}</th>
								<td class="font_family_mono">{value}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</details>
		{/if}
	</div>
{/snippet}

<style>
	/* browsers center a `th` by default and fuz_css doesn't set this by default */
	th[scope='row'] {
		text-align: left;
	}
	/* two columns once the page is wide enough, one below; the page scrolls */
	.av-layout {
		container-type: inline-size;
	}
	.av-grid {
		display: grid;
		gap: var(--space_lg);
		align-items: start;
	}
	@container (min-width: 1100px) {
		.av-grid {
			grid-template-columns: 1fr 1fr;
		}
	}
	.av-column {
		display: flex;
		flex-direction: column;
		gap: var(--space_lg);
		min-width: 0;
	}
	/* the column's gap spaces the panels */
	.av-column > :global(section) {
		margin: 0;
	}
	.av-column h2 {
		font-size: var(--font_size_lg);
		margin-top: 0;
	}
	.setup fieldset {
		gap: var(--space_md);
		margin-top: var(--space_xl);
		padding: 0;
	}
	.setup legend {
		font-size: var(--font_size_md);
		font-weight: 600;
		margin-bottom: var(--space_sm);
	}
	.setup :global(p) {
		margin: 0;
	}
	/* the selects share a row while there's room, each wide enough to read */
	.fields {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
		gap: var(--space_md);
	}
	.av-column h3 {
		font-size: var(--font_size_md);
	}
	.preview {
		display: block;
		width: 100%;
		max-height: 50vh;
		border-radius: var(--border_radius_xs);
	}
	.camera-panel {
		overflow: hidden;
	}
	.flush {
		border-radius: 0;
	}
	.preview-empty {
		display: flex;
		align-items: center;
		justify-content: center;
		aspect-ratio: 16 / 9;
		background: var(--ink_10);
	}
	.mirrored {
		transform: scaleX(-1);
	}
</style>
