<script lang="ts">
	/**
	 * A line's own part of its page, where you join it: who's on it (from a
	 * watch this holds, so it shows before you join), Join, which turns
	 * nothing on, disabled while the line's watch sees it full, and once
	 * you're on it, the call's controls, the camera's and the screen's on
	 * buttons among them (only here, so you see yourself as the camera
	 * starts), the stage while a peer shares a screen (`CordLineStage`), a
	 * tile for each camera that's on (`CordCallState.camera_tiles`), and the
	 * call's text (`CordLineText`), which this holds in view
	 * (`CordCallState.view_texts`) while it shows the call, so the call bar
	 * counts only what came while it wasn't open. Joining another line from
	 * here leaves the one you're on. A call the server ended on this line
	 * says why.
	 *
	 * @module
	 */

	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';

	import { CORD_LINE_MEMBER_MAX, type CordKnownSpace } from '../cord_action_specs.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_call_state_context, type CordCallPhase } from './cord_call_state.svelte.ts';
	import { to_cord_call_ended_message, to_cord_watch_ended_message } from './cord_errors.ts';
	import {
		to_cord_actor_name,
		to_cord_placeholder_name,
		type CordActorName
	} from './cord_reactions.ts';
	import CordCallControls from './CordCallControls.svelte';
	import CordLineMember from './CordLineMember.svelte';
	import CordLineTile from './CordLineTile.svelte';
	import CordLineStage from './CordLineStage.svelte';
	import CordLineText from './CordLineText.svelte';

	const {
		space
	}: {
		/** The line. */
		space: CordKnownSpace;
	} = $props();

	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const call_state = cord_call_state_context.get();
	const get_texts = fuz_app_texts_context.get();

	// who's on the line, before you join and after
	const line_id = $derived(space.id);
	$effect(() => call_state.watch(line_id));
	const on_line = $derived(call_state.is_on(line_id));
	const call = $derived(on_line ? call_state.call : null);
	const members = $derived(call_state.occupancy(line_id));
	// one who joined the cord since its member list loaded has it loaded again
	$effect(() => {
		if (members)
			cord_page.ensure_actors(
				space.cord_id,
				members.map((m) => m.actor_id)
			);
	});
	// a watch the server ended or refused shows no one, and says why
	const line_room = $derived(call_state.line_room(line_id));
	const watch_note = $derived(
		!line_room || line_room.watching || line_room.want_watch
			? null
			: to_cord_watch_ended_message(line_room.watch_ended, line_room.watch_error, get_texts())
	);
	const other_call = $derived(!on_line ? call_state.call : null);
	const full = $derived(call_state.is_full(line_id, cord_page.self_actor_id));
	const ended = $derived(call_state.ended?.line.space_id === line_id ? call_state.ended : null);
	const line_status_words: Record<CordCallPhase, string> = {
		joining: 'Joining…',
		reconnecting: 'The connection dropped. Reconnecting…',
		mic_off: 'Your mic is off: you hear the line, and nobody hears you.',
		mic_starting: "Your mic is starting. Nobody hears you until it's on.",
		mic_live: "Your mic is on: everyone on this line who's connected to you hears you."
	};
	// the page shows it only while it's on this line's call
	const line_status = $derived.by(() => {
		const { phase } = call_state;
		return phase ? line_status_words[phase] : null;
	});
	const camera_status = $derived(
		call_state.camera_live
			? "Your camera is on: everyone on this line who's connected to you sees you."
			: null
	);
	const screen_status = $derived(
		call_state.screen_has_sound
			? "You're sharing your screen and its sound: everyone on this line who's connected to you sees it and hears it."
			: call_state.screen_live
				? "You're sharing your screen: everyone on this line who's connected to you sees it."
				: null
	);
	// a tile for each camera that's on, and the stage while a peer shares, while
	// this tab is on the line
	const tiles = $derived(call ? call_state.camera_tiles : []);
	const stage_share = $derived(call ? call_state.stage_share : null);
	// the call's text is in view while this page shows the call
	$effect(() => (call ? call_state.view_texts() : undefined));
	/**
	 * A member by their actor, from the cord's member list: someone the room
	 * didn't know, or the list doesn't hold (not loaded yet, or still being
	 * loaded again for someone who joined since), is "someone".
	 */
	const actor_name = (actor_id: Uuid | null): CordActorName => {
		const member = actor_id ? cord_page.members_state.get_member(actor_id) : undefined;
		return member ? to_cord_actor_name(member) : to_cord_placeholder_name('someone');
	};
	const member_name = (actor_id: Uuid | null): string => actor_name(actor_id).text;
	const line_name = (space_id: string): string | null =>
		spaces_state.find_loaded_space(space_id)?.name ?? null;

	const join = (): void => {
		const s = space;
		const c = cord_page.cord;
		if (!c) return;
		call_state.join({ cord_id: c.id, space_id: s.id, cord_name: c.name, space_name: s.name });
	};
</script>

{#if call}
	<p role="status">
		{line_status}{#if camera_status}
			{' '}{camera_status}
		{/if}{#if screen_status}
			{' '}{screen_status}
		{/if}
	</p>
	<CordCallControls offer_video />
{:else}
	{#if ended}
		<Alert status={ended.reason === 'refused' ? 'error' : 'inform'}>
			<p>{to_cord_call_ended_message(ended, line_name, get_texts())}</p>
		</Alert>
	{/if}
	<p>
		A line is a live room for voice, video, and shared screens. Joining turns nothing on: you hear
		whoever's talking and see whoever has their camera on or shares a screen, and your mic, camera,
		and screen stay off until you turn them on.
	</p>
	<p>Text on a line reaches only whoever's on it, so you'll see what's said after you join.</p>
	{#if other_call}
		<p class="text_50">
			You're on <bdi>{other_call.line.space_name}</bdi> now. Joining this line leaves that one.
		</p>
	{/if}
	<button type="button" onclick={join} disabled={full}>join</button>
	{#if full}
		<p class="text_50">This line is full: {CORD_LINE_MEMBER_MAX} people are on it.</p>
	{/if}
{/if}
{#if stage_share}
	<CordLineStage main={stage_share} shares={call_state.screen_shares} {member_name} />
{/if}
{#if tiles.length}
	<div class="tiles">
		{#each tiles as tile (tile.member.member_id)}
			<CordLineTile track={tile.track} name={member_name(tile.member.actor_id)} self={tile.self} />
		{/each}
	</div>
{/if}
{#if call}
	<CordLineText {actor_name} />
{/if}
<h3>on the line</h3>
{#if members === null}
	<p class="text_50">{watch_note ?? "checking who's here…"}</p>
{:else if members.length === 0}
	<p class="text_50">Nobody's on the line right now.</p>
{:else}
	<ul class="unstyled">
		{#each members as member (member.member_id)}
			<CordLineMember
				{member}
				name={member_name(member.actor_id)}
				self={call?.room.seat?.member_id === member.member_id}
				in_call={!!call?.room.seat}
			/>
		{/each}
	</ul>
{/if}
<p class="text_50 font_size_sm">
	Calls connect your browser to each person on the line, so they can see your IP address, and you
	theirs. The server keeps nothing from a call, text included: it passes text along without storing
	it. To reach across networks, calls use the STUN and TURN servers the instance runs, if any; some
	networks connect only through a relay, so a call there needs the instance to run one.
</p>

<style>
	/* side by side while there's room, one column at phone width; the tiles
	   share the width, so one camera on shows large */
	.tiles {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
		gap: var(--space_md);
		margin: var(--space_lg) 0;
	}
</style>
