<script lang="ts">
	/**
	 * The rail on every page: home, your cords, the spaces and roster of the cord
	 * you're on, and the links for signed in or signed out. While this tab is on a
	 * line it holds the call bar (`CordCallControls`).
	 *
	 * Pages prerender signed out, so until the first session check settles,
	 * and between a login's `verified` and its account loading, the rail
	 * shows only the links both shapes share; the rest arrive with the
	 * session rather than one shape flashing before the other. The static
	 * site (`cord_site.ts`) never checks a session, so it keeps that shape,
	 * which links only to its own pages.
	 *
	 * A space's link says how many are on a line (`CordCallState.occupancy`),
	 * what's left to read (`CordSpaceReadStates`), and who sees a restricted one
	 * (`CordSpaceAudienceState.phrase`). A cord's own unread mark shows only while
	 * no spaces are nested under it.
	 *
	 * @module
	 */

	import { goto } from '$app/navigation';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import Svg from '@fuzdev/fuz_ui/Svg.svelte';
	import { site_context } from '@fuzdev/fuz_ui/site.svelte.ts';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
	import { href_contains_current_page, href_is_current_page } from '@fuzdev/fuz_ui/page_helpers.ts';

	import { cord_auth_state_context } from './cord_auth_state.svelte.ts';
	import { cords_state_context } from './cords_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_space_tabs_context } from './cord_space_tabs.svelte.ts';
	import { cord_rpc_context } from './rpc.ts';
	import { CORD_SOCKET_RECONNECTING_DELAY } from './cord_socket.svelte.ts';
	import { cord_call_state_context, type CordCallPhase } from './cord_call_state.svelte.ts';
	import { to_cord_call_ended_message, use_format_cord_error } from './cord_errors.ts';
	import CordCallControls from './CordCallControls.svelte';
	import { cord_space_read_states_context } from './cord_space_read_states.ts';
	import { prevent_double_click_selection } from './double_click.ts';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import CordAudienceGlyph from './CordAudienceGlyph.svelte';
	import CordNavRoster from './CordNavRoster.svelte';
	import { to_cord_isolated } from './cord_names.ts';

	const site = site_context.get();
	const get_texts = fuz_app_texts_context.get();
	const format_error = use_format_cord_error();
	const auth_state = cord_auth_state_context.get();
	const cords_state = cords_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const space_tabs = cord_space_tabs_context.get();
	const audience_state = cord_space_audience_state_context.get();
	const { socket } = cord_rpc_context.get();
	// none in a build without lines
	const call_state = cord_call_state_context.get_maybe();
	// what's left to read, by kind, for the kinds the build mounts
	const read_states = cord_space_read_states_context.get();
	const read_states_all = Object.values(read_states);

	const signed_out = $derived(auth_state.session_checked && !auth_state.verified);

	const is_selected = (href: string): boolean => href_contains_current_page(href, page.url);
	const to_aria_current = (href: string): 'page' | undefined =>
		href_is_current_page(href, page.url) ? 'page' : undefined;

	// a blip passes unremarked; a socket down for longer gets a quiet line
	const socket_down = $derived(auth_state.signed_in && !socket.connected && !socket.superseded);
	let reconnecting_shown = $state.raw(false);
	$effect(() => {
		reconnecting_shown = false;
		if (!socket_down) return;
		const timer = setTimeout(() => {
			reconnecting_shown = true;
		}, CORD_SOCKET_RECONNECTING_DELAY);
		return () => clearTimeout(timer);
	});

	const paused = $derived(auth_state.signed_in && socket.superseded);

	// the cord you're on, whose spaces nest under it
	const selected_cord_id = $derived(
		cords_state.cords.find((cord) => is_selected(resolve('/c/[cord_id]', { cord_id: cord.id })))
			?.id ?? null
	);
	// the lines the rail shows, which it watches
	const shown_line_ids = $derived.by((): Array<Uuid> => {
		if (!call_state || !auth_state.signed_in || !selected_cord_id) return [];
		const spaces = spaces_state.loaded_spaces(selected_cord_id) ?? [];
		return spaces.filter((space) => space.kind === 'line').map((space) => space.id);
	});
	// a watch per line shown, let go when it goes; a release and a re-watch in
	// one rerun send nothing, since a released watch lingers
	$effect(() => {
		if (!call_state) return;
		const releases = shown_line_ids.map((space_id) => call_state.watch(space_id));
		return () => {
			for (const release of releases) release();
		};
	});

	// a restricted space shown names who sees it, from its list
	$effect(() => {
		if (!auth_state.signed_in || !selected_cord_id) return;
		for (const space of spaces_state.loaded_spaces(selected_cord_id) ?? []) {
			if (space.restricted) audience_state.ensure(space.cord_id, space.id);
		}
	});

	// a line deleted, or closed to you, while it shows ends its watch, so the
	// list catches up without waiting on the cord's `cord_spaces_changed`
	const shown_line_closed = $derived(
		shown_line_ids.some((space_id) => {
			const watch_ended = call_state?.line_room(space_id)?.watch_ended;
			return watch_ended === 'room_closed' || watch_ended === 'access_ended';
		})
	);
	$effect(() => {
		if (shown_line_closed && selected_cord_id) void spaces_state.reload(selected_cord_id);
	});

	// the call's line and cord, by the names the loaded lists have now
	const call = $derived(call_state?.call ?? null);
	// what came on the call while the line's page wasn't open
	const unread = $derived(call_state?.unread ?? 0);
	const call_cord_name = $derived(
		call
			? (cords_state.cords.find((c) => c.id === call.line.cord_id)?.name ?? call.line.cord_name)
			: ''
	);
	const call_space_name = $derived(
		call
			? (spaces_state.get_space(call.line.cord_id, call.line.space_id)?.name ??
					call.line.space_name)
			: ''
	);
	const call_status_words: Record<CordCallPhase, string> = {
		joining: 'joining…',
		reconnecting: 'reconnecting…',
		mic_off: 'on the line, your mic is off',
		mic_starting: 'on the line, your mic is starting…',
		mic_live: 'on the line, your mic is on'
	};
	const call_status = $derived.by(() => {
		if (!call_state) return '';
		const { phase } = call_state;
		if (!phase) return '';
		const words = call_status_words[phase];
		if (!phase.startsWith('mic_')) return words;
		const camera = call_state.camera_live ? ', camera on' : '';
		const screen = call_state.screen_live ? ', sharing your screen' : '';
		return words + camera + screen;
	});
	/**
	 * A line's name from whichever cord's list is loaded: a seat is
	 * instance-wide, so a move may go to another cord's line.
	 */
	const line_name = (space_id: string): string | null =>
		spaces_state.find_loaded_space(space_id)?.name ?? null;

	let logging_out = $state.raw(false);

	/**
	 * Log out, then go home, since the signed-in page left behind has nothing
	 * to show.
	 */
	const log_out = async (): Promise<void> => {
		if (logging_out) return;
		logging_out = true;
		try {
			await auth_state.logout();
		} finally {
			logging_out = false;
		}
		await goto(resolve('/'));
	};
</script>

<nav class="unstyled" aria-label="site">
	<a
		href={resolve('/')}
		class="menuitem font_size_lg justify-content:flex-start gap_sm"
		class:selected={href_is_current_page(resolve('/'), page.url)}
		aria-current={to_aria_current(resolve('/'))}
	>
		{#if site.icon}<Svg data={site.icon} size="var(--icon_size_sm)" label="" inline />{/if}
		Cord
	</a>
	{#if auth_state.signed_in}
		<div class="px_xs text_50 font_size_sm" role="status">
			{#if paused}
				paused while Cord is open in many other tabs or devices
			{:else if reconnecting_shown}
				reconnecting…
			{/if}
		</div>
		{#if paused}
			<div class="px_xs">
				<button type="button" class="sized_sm" onclick={() => socket.reopen()}>
					reconnect here
				</button>
			</div>
		{/if}
		{#if call}
			{@const line_href = resolve('/c/[cord_id]/s/[space_id]', {
				cord_id: call.line.cord_id,
				space_id: call.line.space_id
			})}
			<section class="call-bar panel p_md mt_xs mb_0" aria-label="call">
				<a href={line_href} class="ellipsis" title={call_space_name}>{call_space_name}</a>
				<div class="text_50 font_size_sm ellipsis" title={call_cord_name}>
					in <bdi>{call_cord_name}</bdi>
				</div>
				<div class="font_size_sm" role="status">{call_status}</div>
				{#if unread}
					<a
						href={line_href}
						class="font_size_sm"
						aria-label="{unread} new {unread === 1 ? 'message' : 'messages'} on {to_cord_isolated(
							call_space_name
						)}"
					>
						{unread} new
					</a>
				{/if}
				<CordCallControls size="sm" />
			</section>
		{:else if call_state?.ended}
			{@const { ended } = call_state}
			<section class="call-bar panel p_md mt_xs mb_0" aria-label="call">
				<p class="font_size_sm" role="status">
					{to_cord_call_ended_message(ended, line_name, get_texts())}
				</p>
				<button type="button" class="sized_sm" onclick={() => call_state.dismiss_ended()}>
					ok
				</button>
			</section>
		{/if}
		<div class="px_xs pt_sm text_50 font_size_sm">cords</div>
		<ul class="unstyled pl_md">
			{#each cords_state.cords as cord (cord.id)}
				{@const href = resolve('/c/[cord_id]', { cord_id: cord.id })}
				{@const spaces =
					cord.id === selected_cord_id ? spaces_state.loaded_spaces(cord.id) : undefined}
				<!-- the dot only where the spaces and their counts aren't nested below -->
				{@const marked = !spaces?.length && read_states_all.some((s) => s.cord_has_unread(cord.id))}
				{@const mentioned = marked && read_states_all.some((s) => s.cord_has_mention(cord.id))}
				{@const cord_label = mentioned
					? `${to_cord_isolated(cord.name)}, unread, mentioning you`
					: marked
						? `${to_cord_isolated(cord.name)}, unread`
						: undefined}
				<li>
					<a
						{href}
						class="menuitem"
						class:selected={is_selected(href)}
						aria-current={to_aria_current(href)}
						title={cord_label ?? cord.name}
						aria-label={cord_label}
					>
						<span class="ellipsis min-width:0">{cord.name}</span>
						{#if mentioned}
							<span class="font_size_sm bold" aria-hidden="true">@</span>
						{:else if marked}
							<span class="unread-mark" aria-hidden="true"></span>
						{/if}
					</a>
					{#if cord.id === selected_cord_id}
						{#if spaces?.length}
							<ul class="unstyled pl_md">
								{#each spaces as space (space.id)}
									{@const space_href = resolve('/c/[cord_id]/s/[space_id]', {
										cord_id: cord.id,
										space_id: space.id
									})}
									{@const on_line =
										space.kind === 'line' ? (call_state?.occupancy(space.id)?.length ?? 0) : 0}
									{@const unread = read_states[space.kind]?.space_unread(space.id)}
									{@const audience = space.restricted
										? `seen by ${audience_state.phrase(space, auth_state.actor?.id ?? null, true)}`
										: null}
									{@const state_words = on_line > 0 ? `${on_line} on the line` : unread?.words}
									{@const label =
										audience || state_words
											? [to_cord_isolated(space.name), audience, state_words]
													.filter(Boolean)
													.join(', ')
											: undefined}
									<li>
										<a
											href={space_href}
											class="menuitem"
											class:selected={is_selected(space_href)}
											aria-current={to_aria_current(space_href)}
											title={label ?? space.name}
											aria-label={label}
											onmousedown={prevent_double_click_selection}
											ondblclick={(e) => {
												e.preventDefault();
												space_tabs.open(cord.id, space.id, 'permanent');
											}}
										>
											<span class="ellipsis min-width:0">{space.name}</span>
											{#if space.restricted}
												<span class="text_50 font_size_sm row" aria-hidden="true">
													<CordAudienceGlyph />
												</span>
											{/if}
											{#if on_line > 0}
												<span class="text_50 font_size_sm" aria-hidden="true">{on_line}</span>
											{:else if unread}
												<span
													class={['font_size_sm', unread.mentions && 'bold']}
													aria-hidden="true"
												>
													{unread.mentions ? '@' : ''}{unread.count}
												</span>
											{/if}
										</a>
									</li>
								{/each}
							</ul>
						{/if}
						<CordNavRoster
							cord_id={cord.id}
							cord_name={cord.name}
							self_actor_id={auth_state.actor?.id ?? null}
						/>
					{/if}
				</li>
			{:else}
				<!-- the slot keeps its error through a retry, so the button stays
					mounted, and `aria-disabled` rather than `disabled` keeps it focusable -->
				{#if cords_state.load.error !== null}
					<li>
						<button
							type="button"
							class="plain menuitem text_50"
							title={format_error(cords_state.load.error)}
							aria-disabled={cords_state.load.loading}
							onclick={() => {
								if (!cords_state.load.loading) void cords_state.fetch();
							}}
						>
							{cords_state.load.loading ? 'retrying…' : "couldn't load, retry"}
						</button>
					</li>
				{:else if cords_state.loaded}
					<li class="px_xs text_50">none yet</li>
				{/if}
			{/each}
		</ul>
		<hr class="nav-separator unstyled" />
		{@render menu_link(resolve('/account'), 'account')}
		{#if auth_state.is_admin}
			{@render menu_link(resolve('/admin'), 'admin')}
		{/if}
		{@render menu_link(resolve('/av'), 'a/v check')}
		{@render menu_link(resolve('/about'), 'about')}
		<button
			type="button"
			class="plain menuitem text_50"
			aria-disabled={logging_out}
			onclick={log_out}
		>
			log out
		</button>
	{:else if signed_out}
		{#if auth_state.needs_bootstrap}
			{@render menu_link(resolve('/admin'), 'claim this instance')}
		{/if}
		{@render menu_link(resolve('/login'), 'log in')}
		{@render menu_link(resolve('/signup'), 'sign up')}
		<hr class="nav-separator unstyled" />
		{@render menu_link(resolve('/av'), 'a/v check')}
		{@render menu_link(resolve('/about'), 'about')}
	{:else}
		{@render menu_link(resolve('/av'), 'a/v check')}
		{@render menu_link(resolve('/about'), 'about')}
	{/if}
</nav>

<!-- every caller passes an `href` from `resolve` -->
<!-- eslint-disable svelte/no-navigation-without-resolve -->
{#snippet menu_link(href: string, label: string, class_name = '')}
	<a
		{href}
		class={['menuitem', class_name]}
		class:selected={is_selected(href)}
		aria-current={to_aria_current(href)}
	>
		{label}
	</a>
{/snippet}

<!-- eslint-enable svelte/no-navigation-without-resolve -->

<style>
	.call-bar {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: var(--space_xs);
	}
	/* a small dot, in the text's own colour, beside a cord with something unread */
	.unread-mark {
		flex-shrink: 0;
		width: var(--space_xs);
		height: var(--space_xs);
		border-radius: 50%;
		background-color: currentColor;
	}
	.nav-separator {
		margin: var(--space_md) 0;
		border-top: 1px solid var(--ink_10);
	}
</style>
