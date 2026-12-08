<script lang="ts">
	/**
	 * A space's page: its name and kind, the keep control for its preview
	 * tab, and for the cord's owners and stewards, renaming and deleting it.
	 * A line's page is where you join it: who's on it (from a watch the page
	 * holds, so it shows before you join), Join, which turns nothing on,
	 * disabled while the line's watch sees it full, and once you're on it, the
	 * call's controls, the camera's and the screen's on buttons among them
	 * (only here, so you see yourself as the camera starts), the stage while a
	 * peer shares a screen (`CordLineStage`), a tile for each camera that's
	 * on (`CordCallState.camera_tiles`), and the call's text (`CordLineText`),
	 * which the page holds in view (`CordCallState.view_texts`) while it shows
	 * the call, so the call bar counts only what came while it wasn't open.
	 * Joining another line from here leaves the one you're on. A call the
	 * server ended on this line says why. A chat space's page shows its name,
	 * the keep control, and the managing sections, and nothing of its
	 * messages yet.
	 * A space id the cord's loaded list doesn't have, or a malformed one,
	 * shows the not-found view; a space deleted from its own page shows a
	 * quiet line instead until the move to the overview lands.
	 *
	 * @module
	 */

	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import ConfirmButton from '@fuzdev/fuz_app/ui/ConfirmButton.svelte';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { CORD_LINE_MEMBER_MAX, CordSpaceName } from '#lib/cord_action_specs.ts';
	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { cord_space_tabs_context } from '#lib/ui/cord_space_tabs.svelte.ts';
	import { to_uuid_param } from '#lib/ui/route_params.ts';
	import CordNameForm from '#lib/ui/CordNameForm.svelte';
	import { cord_call_state_context, type CordCallPhase } from '#lib/ui/cord_call_state.svelte.ts';
	import { to_cord_call_ended_message, to_cord_watch_ended_message } from '#lib/ui/cord_errors.ts';
	import CordCallControls from '#lib/ui/CordCallControls.svelte';
	import CordLineMember from '#lib/ui/CordLineMember.svelte';
	import CordLineTile from '#lib/ui/CordLineTile.svelte';
	import CordLineStage from '#lib/ui/CordLineStage.svelte';
	import CordLineText from '#lib/ui/CordLineText.svelte';

	// the layout mounts this page only for a loaded cord and the viewer's role
	// in it, and loads the cord's spaces
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const space_tabs = cord_space_tabs_context.get();

	const cord = $derived(cord_page.cord);
	const space_id = $derived(to_uuid_param(page.params.space_id));
	const spaces = $derived(cord ? spaces_state.loaded_spaces(cord.id) : null);
	const space = $derived(cord && space_id ? spaces_state.get_space(cord.id, space_id) : undefined);

	// a space deleted here leaves the list before the navigation away lands,
	// so its page holds a quiet view meanwhile rather than flashing not-found
	let deleting_id: Uuid | null = $state.raw(null);
	const deleted = $derived(!!space_id && space_id === deleting_id && !space);

	// a malformed id names no space, without waiting on the list
	const not_found = $derived(!deleted && (!space_id || (!!spaces && !space)));
	const list_error = $derived(cord ? spaces_state.list_error_for(cord.id) : null);
	const preview = $derived(!!space && space_tabs.preview_id === space.id);

	// the keep control leaves once the tab is permanent, so focus moves to
	// the space's heading rather than falling to the page
	let heading: HTMLElement | undefined = $state.raw();
	const keep_tab = (): void => {
		if (space_tabs.promote()) heading?.focus();
	};

	const call_state = cord_call_state_context.get();

	// who's on the line, before you join and after
	const line_id = $derived(space?.kind === 'line' ? space.id : null);
	$effect(() => (line_id ? call_state.watch(line_id) : undefined));
	const on_line = $derived(!!line_id && call_state.is_on(line_id));
	const call = $derived(on_line ? call_state.call : null);
	const members = $derived(line_id ? call_state.occupancy(line_id) : null);
	// a watch the server ended or refused shows no one, and says why
	const line_room = $derived(line_id ? call_state.line_room(line_id) : undefined);
	const watch_note = $derived(
		!line_room || line_room.watching || line_room.want_watch
			? null
			: to_cord_watch_ended_message(line_room.watch_ended, line_room.error)
	);
	const other_call = $derived(!on_line ? call_state.call : null);
	const full = $derived(!!line_id && call_state.is_full(line_id, cord_page.self_actor_id));
	const ended = $derived(
		line_id && call_state.ended?.line.space_id === line_id ? call_state.ended : null
	);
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
	const member_name = (actor_id: Uuid | null): string => {
		const member = actor_id ? cord_page.members_state.get_member(actor_id) : undefined;
		return member ? (member.display_name ?? member.username) : 'someone';
	};
	const line_name = (space_id: string): string | null =>
		spaces_state.find_loaded_space(space_id)?.name ?? null;

	const join = (): void => {
		const s = space;
		const c = cord;
		if (!s || !c) return;
		call_state.join({ cord_id: c.id, space_id: s.id, cord_name: c.name, space_name: s.name });
	};

	// goes to the overview only while the route still shows the deleted space
	const delete_space = async (): Promise<void> => {
		const s = space;
		if (!s) return;
		deleting_id = s.id;
		const gone = await spaces_state.delete_space(s.id);
		if (gone && space_id === s.id) {
			await goto(resolve('/c/[cord_id]', { cord_id: s.cord_id }));
			return;
		}
		deleting_id = null;
	};
</script>

<!-- the cord layout's other gates title themselves the same way -->
<svelte:head>
	<title>
		{not_found
			? 'space not found - Cord'
			: space && cord
				? `${space.name} - ${cord.name} - Cord`
				: cord
					? `${cord.name} - Cord`
					: 'Cord'}
	</title>
</svelte:head>

{#if deleted}
	<p class="text_50">deleted</p>
{:else if not_found}
	<h2>space not found</h2>
	<p>There's no space here. It may have been deleted.</p>
{:else if !space}
	{#if list_error !== null}
		<Alert status="error"><p>Couldn't load the spaces: {list_error}</p></Alert>
	{:else}
		<p class="text_50">loading space...</p>
	{/if}
{:else}
	<section>
		<h2 bind:this={heading} tabindex="-1">{space.name}</h2>
		{#if space.kind === 'line'}
			{@render line_body()}
		{/if}
		{#if preview}
			<button type="button" class="sized_sm" onclick={keep_tab}>keep as a permanent tab</button>
		{/if}
	</section>
	{#if cord_page.can_manage}
		<section>
			<h3>rename</h3>
			{#key space.id}
				<CordNameForm
					onsubmit={(name) => spaces_state.rename_space(space.id, name)}
					submit_label="rename"
					schema={CordSpaceName}
					placeholder="{space.kind} name"
					initial_name={space.name}
					pending={spaces_state.rename.loading(space.id)}
					error={spaces_state.rename.error(space.id)}
				/>
			{/key}
		</section>
		<section>
			<h3>delete</h3>
			<p>Deleting this {space.kind} takes it away for everyone in the cord.</p>
			<ConfirmButton
				onconfirm={delete_space}
				title="delete this {space.kind}"
				label="delete this {space.kind}"
				pending={spaces_state.delete.loading(space.id)}
			>
				{#snippet popover_content(_popover, do_confirm)}
					<button
						type="button"
						class="palette_c background-color:var(--paper_100)"
						onclick={() => do_confirm()}
					>
						<span class="py_sm">yes, delete it</span>
					</button>
				{/snippet}
			</ConfirmButton>
			{#if spaces_state.delete.error(space.id)}
				<p class="color_c_50 font_size_sm">{spaces_state.delete.error(space.id)}</p>
			{/if}
		</section>
	{/if}
{/if}

<!-- a line's own part of its page: joining, the call, and who's on it -->
{#snippet line_body()}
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
				<p>{to_cord_call_ended_message(ended, line_name)}</p>
			</Alert>
		{/if}
		<p>
			A line is a live room for voice, video, and shared screens. Joining turns nothing on: you hear
			whoever's talking and see whoever has their camera on or shares a screen, and your mic,
			camera, and screen stay off until you turn them on.
		</p>
		<p>Text on a line reaches only whoever's on it, so you'll see what's said after you join.</p>
		{#if other_call}
			<p class="text_50">
				You're on {other_call.line.space_name} now. Joining this line leaves that one.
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
				<CordLineTile
					track={tile.track}
					name={member_name(tile.member.actor_id)}
					self={tile.self}
				/>
			{/each}
		</div>
	{/if}
	{#if call}
		<CordLineText {member_name} />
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
		theirs. The server keeps nothing from a call, text included: it passes text along without
		storing it. To reach across networks, calls use the STUN and TURN servers the instance runs, if
		any; some networks connect only through a relay, so a call there needs the instance to run one.
	</p>
{/snippet}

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
