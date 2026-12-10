<script lang="ts">
	/**
	 * One video on a line's page, a camera or a shared screen: the video, a
	 * placeholder until its first frame, and whose it is (the name in a bidi
	 * isolate). Your own camera is mirrored, as a self view reads naturally,
	 * and says "(you)". The video is muted: a call's sound plays through its
	 * `RemoteAudio`.
	 *
	 * @module
	 */

	const {
		track,
		name,
		screen = false,
		self
	}: {
		/** The camera's or the screen's video track. */
		track: MediaStreamTrack;
		/** Whose camera or screen it is. */
		name: string;
		/** Whether it's a shared screen, captioned "{name}'s screen". */
		screen?: boolean;
		/** Whether this is this tab's own camera, shown mirrored. */
		self: boolean;
	} = $props();

	let video_el: HTMLVideoElement | undefined = $state.raw();
	let loaded = $state(false);

	// a new track starts over at the placeholder
	$effect(() => {
		const el = video_el;
		if (!el) return;
		loaded = false;
		el.srcObject = new MediaStream([track]);
		return () => {
			el.srcObject = null;
		};
	});
</script>

<figure class="tile">
	<video
		bind:this={video_el}
		class:mirrored={self}
		class:loaded
		muted
		playsinline
		autoplay
		onloadeddata={() => (loaded = true)}
	></video>
	{#if !loaded}
		<div class="placeholder text_50 font_size_sm" aria-hidden="true">starting…</div>
	{/if}
	<figcaption class="row gap_xs p_xs font_size_sm">
		<span class="ellipsis min-width:0">
			<bdi>{name}</bdi>{#if screen}'s screen{/if}
		</span>
		{#if self}<span class="text_50">(you)</span>{/if}
	</figcaption>
</figure>

<style>
	.tile {
		position: relative;
		margin: 0;
		overflow: hidden;
		border-radius: var(--border_radius_xs);
		background-color: var(--ink_10);
	}
	video {
		display: block;
		width: 100%;
		aspect-ratio: 16 / 9;
		/* letterboxed, so a phone's portrait camera shows whole */
		object-fit: contain;
		/* transparent rather than hidden until its first frame, so iOS still plays it */
		opacity: 0;
	}
	video.loaded {
		opacity: 1;
	}
	.mirrored {
		transform: scaleX(-1);
	}
	.placeholder {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
	}
	figcaption {
		position: absolute;
		left: 0;
		bottom: 0;
		max-width: 100%;
		background-color: var(--paper_80);
	}
</style>
