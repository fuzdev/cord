<script lang="ts">
	/**
	 * The stage on a line's page: one peer's shared screen, large, with a
	 * volume for its sound, and while others share too, each of theirs small
	 * beside it, a click on one pinning it here until it ends, and a click on
	 * the newest going back to following new shares. Which one is large is
	 * `CordCallState.stage_share`: the pinned one, else the newest.
	 * Your own screen isn't shown; the page says you're sharing instead.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import {
		cord_call_state_context,
		to_cord_screen_audio_id,
		type CordScreenShare
	} from './cord_call_state.svelte.ts';
	import CordLineTile from './CordLineTile.svelte';
	import { to_cord_isolated } from './cord_names.ts';

	const {
		main,
		shares,
		member_name
	}: {
		/** The screen shown large. */
		main: CordScreenShare;
		/** Every screen to show, `main` among them, newest first (`CordCallState.screen_shares`). */
		shares: ReadonlyArray<CordScreenShare>;
		member_name: (actor_id: Uuid) => string;
	} = $props();

	const call_state = cord_call_state_context.get();
	const { remote_audio } = call_state;

	const main_name = $derived(member_name(main.member.actor_id));
	const audio_id = $derived(to_cord_screen_audio_id(main.member.member_id));
	const volume_id = $props.id();
	const others = $derived(shares.filter((s) => s.member.member_id !== main.member.member_id));
</script>

<section class="stage" aria-label="shared screens">
	<CordLineTile track={main.track} name={main_name} screen self={false} />
	<div class="row gap_sm font_size_sm">
		<label for={volume_id} class="mb_0 ellipsis min-width:0">
			sound from <bdi>{main_name}</bdi>'s screen
		</label>
		<input
			class="volume"
			id={volume_id}
			type="range"
			min="0"
			max="1"
			step="0.05"
			value={remote_audio.get_volume(audio_id)}
			oninput={(e) => remote_audio.set_volume(audio_id, e.currentTarget.valueAsNumber)}
		/>
	</div>
	{#if others.length}
		<ul class="unstyled thumbnails">
			{#each others as share (share.member.member_id)}
				{@const name = member_name(share.member.actor_id)}
				<li class="thumbnail">
					<CordLineTile track={share.track} {name} screen self={false} />
					<button
						type="button"
						class="pick"
						aria-label="show {to_cord_isolated(name)}'s screen"
						onclick={() =>
							call_state.pin_screen(share === shares[0] ? null : share.member.member_id)}
					></button>
				</li>
			{/each}
		</ul>
	{/if}
</section>

<style>
	.stage {
		display: flex;
		flex-direction: column;
		gap: var(--space_sm);
		margin: var(--space_lg) 0;
	}
	/* a short slider beside the whole label */
	.volume {
		flex: 0 1 12rem;
		min-width: 6rem;
	}
	.thumbnails {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 10rem), 1fr));
		gap: var(--space_sm);
	}
	.thumbnail {
		position: relative;
	}
	/* the whole thumbnail is the button, over the video */
	.pick {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		min-height: 0;
		padding: 0;
		border: none;
		background: transparent;
		box-shadow: none;
	}
</style>
