<script lang="ts">
	/**
	 * The layout for a cord's pages. It owns the one `CordPageState`, loads
	 * the cord and its members once for every tab, and provides the state
	 * through `cord_page_state_context`. The session gates, the not-found
	 * page (a cord you aren't in reads the same as a missing one), and the
	 * loading and error states render here without the tab pages, each with
	 * its own title, so a page mounts only for the route's loaded cord and
	 * the viewer's role in it. The state's cord is the route's alone, so a
	 * navigation to another cord unmounts the tab page in the same update,
	 * before any fetch for the new cord, and the new cord's page mounts
	 * only once that cord loads: no tab page mounts against a cord the route
	 * has left. The invites and settings tabs show only to the cord's owners
	 * and stewards, and their pages guard themselves too, since anyone can
	 * open their URLs.
	 *
	 * The overview tab sits at the section's root, so `Tab`'s descendant
	 * matching would keep it lit on every other tab's page; it takes an
	 * exact-only `selected` from `page.route.id`.
	 *
	 * The cord is read again, quietly, on each `cord_spaces_changed` its
	 * subscription hears (`CordState.reload`), so a flip of its approval
	 * switch, or a change of the viewer's role, reaches an open page; and on
	 * each new subscription to it after the first, as the root reads its
	 * spaces, their lists, and its members again, since a push may have been
	 * missed while the socket was down (`listen_spaces_changed`).
	 *
	 * The cord's spaces load with the cord, into the root layout's
	 * `CordSpacesState` (the rail nests them), and the cord's members are lent
	 * to the root's `CordSpaceAudienceState`, so the rail names who sees a
	 * restricted space as its page does. After the management tabs,
	 * the strip shows the space tabs, which `CordSpaceTabStrip` renders and
	 * keeps: keyed to the viewer's account and the route's cord, the route's
	 * space in the preview tab, and closing a tab.
	 *
	 * In a build that mounts chat or the forum, the layout keeps the cord's
	 * `CordHoldsState` (what waits for approval), given by
	 * `cord_holds_state_context` to the waiting page and the spaces' views,
	 * read as the cord loads and kept live from its pushes: a hold's own, and
	 * chat's and the forum's, whose written posts take the place of the holds
	 * they answer, read again as the viewer's role changes or the cord's
	 * spaces do, and forgotten as the layout goes. The "waiting" tab shows
	 * to everyone while the cord asks for approval, any of its spaces always
	 * does or makes the viewer's posts wait, or anything the viewer can read
	 * waits; for the cord's owners and stewards it counts what waits for them
	 * to decide.
	 *
	 * @module
	 */

	import { untrack, type Snippet } from 'svelte';
	import { deep_equal } from '@fuzdev/fuz_util/deep_equal.ts';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';

	import { cord_auth_state_context } from '#lib/ui/cord_auth_state.svelte.ts';
	import { cord_rpc_context } from '#lib/ui/rpc.ts';
	import { cords_state_context } from '#lib/ui/cords_state.svelte.ts';
	import { CordPageState, cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { cord_space_audience_state_context } from '#lib/ui/cord_space_audience_state.svelte.ts';
	import { cord_subscriptions_state_context } from '#lib/ui/cord_subscriptions_state.svelte.ts';
	import { CordHoldsState, cord_holds_state_context } from '#lib/ui/cord_holds_state.svelte.ts';
	import { to_cord_holds_known } from '#lib/ui/cord_holds.ts';
	import { to_uuid_param } from '#lib/ui/route_params.ts';
	import Tabs from '#lib/ui/Tabs.svelte';
	import Tab from '#lib/ui/Tab.svelte';
	import CordSpaceTabStrip from '#lib/ui/CordSpaceTabStrip.svelte';
	import { use_format_cord_error } from '#lib/ui/cord_errors.ts';

	const format_error = use_format_cord_error();

	const { children }: { children: Snippet } = $props();

	const auth_state = cord_auth_state_context.get();
	const { api, mounts } = cord_rpc_context.get();
	const subscriptions = cord_subscriptions_state_context.get_maybe();

	// the account's cord list, shared with the rail, follows what these pages learn
	const cords_state = cords_state_context.get();

	// a malformed id can't name a cord, so it reads as not found without a request
	const cord_page = cord_page_state_context.set(
		new CordPageState({
			api,
			get_cord_id: () => to_uuid_param(page.params.cord_id),
			get_self_actor_id: () => auth_state.actor?.id ?? null,
			// a rename answered after a move to another cord still reaches the rail
			on_renamed: (cord) => cords_state.put_cord(cord)
		})
	);
	const { cord_state } = cord_page;

	// ids compare lowercase, so an uppercase URL loads the cord, but the rail
	// and the tabs match hrefs, which the server's lowercase ids build: move
	// to the lowercase URL in place (every other segment is lowercase already)
	$effect(() => {
		const { pathname, search, hash } = page.url;
		const lower = pathname.toLowerCase();
		if (lower === pathname || !cord_page.cord_id) return;
		void goto(lower + search + hash, { replace: true, reset: false });
	});

	const account_id = $derived(auth_state.signed_in ? auth_state.account?.id : undefined);
	$effect(() => {
		const { cord_id } = cord_page;
		if (account_id && cord_id) void cord_state.fetch(cord_id);
	});

	// a cord the server doesn't find for you leaves the rail, so a stale entry
	// heals on click (`remove_cord` is a no-op once it's gone)
	$effect(() => {
		const { cord_id } = cord_page;
		if (cord_page.not_found && cord_id) cords_state.remove_cord(cord_id);
	});

	// `fetch_members` reads nothing trackably, so this reruns only when the cord changes
	const loaded_cord_id = $derived(cord_page.cord?.id);
	$effect(() => {
		if (loaded_cord_id) void cord_page.fetch_members(loaded_cord_id);
	});

	// the rail's entry follows the page's view of the cord: its name, loaded
	// or renamed here, and the viewer's role, from the member list once it's
	// loaded; untracked, since `put_cord` reads and writes the list
	$effect(() => {
		const { cord, role } = cord_page;
		if (!cord || !role) return;
		const current = role === cord.role ? cord : { ...cord, role };
		untrack(() => cords_state.put_cord(current));
	});

	// another's change to the cord (its approval switch, someone's role)
	// pushes `cord_spaces_changed`, so the open cord is read again then,
	// quietly, what's shown standing meanwhile, and on a new subscription,
	// which may have missed one; the root reloads the spaces, and the members
	// with them
	$effect(() => {
		if (!subscriptions) return;
		return subscriptions.listen_spaces_changed(({ cord_id }) => void cord_state.reload(cord_id));
	});

	// the cord's spaces load with it; `refresh` reads nothing trackably and
	// skips a load already running, as the overview's own refresh may be
	const spaces_state = cord_spaces_state_context.get();
	$effect(() => {
		if (loaded_cord_id) void spaces_state.refresh(loaded_cord_id);
	});

	// the cord's members name who sees each restricted space, in the rail as
	// on the space's page, so the rail borrows this layout's list while it's
	// the route's cord
	const audience_state = cord_space_audience_state_context.get();
	$effect(() => {
		if (!loaded_cord_id) return;
		const cord_id = loaded_cord_id;
		return audience_state.lend_members(
			cord_id,
			() => (cord_page.members_loaded ? cord_page.members_state.members : null),
			// roles decide who an owner or steward is, so a spaces change loads
			// the members again with the lists
			() => cord_page.members_state.fetch(cord_id)
		);
	});

	// what waits for approval, with a kind that holds posts mounted
	const holds =
		mounts.chat || mounts.forum ? cord_holds_state_context.set(new CordHoldsState({ api })) : null;
	// read afresh for each account, since what one may read isn't another's
	$effect(() => {
		if (!holds) return;
		holds.reset();
		if (account_id && loaded_cord_id) void holds.fetch(loaded_cord_id);
	});
	// forgotten as the layout goes, so no account's holds outlive its pages
	$effect(() => () => holds?.reset());
	// what may be read changes with the viewer's role, so a read lists what a
	// new role reads; and a space deleted drops its holds with no hold's push,
	// heard only as the cord's spaces change, so a change to the spaces reads
	// again too (a member removed, banned, or leaving pushes nothing to others,
	// and their holds stay until the next read)
	let holds_read_for: {
		cord_id: string;
		can_manage: boolean;
		spaces: ReadonlyArray<unknown>;
	} | null = null;
	$effect(() => {
		if (!holds || !account_id || !loaded_cord_id || !cord_page.role) return;
		const { can_manage } = cord_page;
		const spaces = spaces_state.loaded_spaces(loaded_cord_id);
		if (!spaces) return;
		const last = holds_read_for;
		holds_read_for = { cord_id: loaded_cord_id, can_manage, spaces };
		if (last?.cord_id !== loaded_cord_id) return;
		// a list read again just as it was changes nothing, so a new
		// subscription, whose catch-up reads the holds anyway, reads them once
		if (last.can_manage !== can_manage || !deep_equal(last.spaces, spaces))
			void holds.fetch(loaded_cord_id);
	});
	$effect(() => {
		if (loaded_cord_id)
			holds?.set_subscribed(subscriptions?.subscribed_since(loaded_cord_id) ?? null);
	});
	$effect(() => {
		if (!holds || !subscriptions) return;
		const stops = [
			subscriptions.listen_all_spaces('cord_hold_event', (params) => holds.receive(params)),
			// an approved post written by its kind takes its hold's place
			subscriptions.listen_all_spaces('cord_chat_event', (params) =>
				holds.note_written(params.cord_id, params.message)
			),
			subscriptions.listen_all_spaces('cord_forum_event', (params) => {
				if (params.post) holds.note_written(params.cord_id, params.post);
			})
		];
		return () => {
			for (const stop of stops) stop();
		};
	});
	/** What the viewer can read that waits or was refused, less what's dropped and not yet read again. */
	const known_holds = $derived.by(() => {
		if (!holds || !loaded_cord_id || holds.loaded_cord_id !== loaded_cord_id) return [];
		const spaces = spaces_state.loaded_spaces(loaded_cord_id) ?? [];
		return to_cord_holds_known(
			holds.open,
			new Set(spaces.map((s) => s.id)),
			cord_page.members_loaded ? (actor_id) => !!cord_page.members_state.get_member(actor_id) : null
		);
	});
	const waiting_shown = $derived.by(() => {
		const { cord } = cord_page;
		if (!holds || !cord) return false;
		if (cord.approval_required || known_holds.length) return true;
		const spaces = spaces_state.loaded_spaces(cord.id) ?? [];
		return spaces.some((s) => s.approval === 'always' || s.posts_wait);
	});
	/** What waits for an owner or steward to decide, others' alone. */
	const waiting_count = $derived(
		cord_page.can_manage
			? known_holds.filter((h) => h.state === 'waiting' && h.author_id !== cord_page.self_actor_id)
					.length
			: 0
	);

	const strip_id = $props.id();

	// whether a tab page renders, rather than one of this layout's own states
	const signed_in = $derived(auth_state.session_checked && auth_state.signed_in);
	const signed_in_not_found = $derived(signed_in && cord_page.not_found);
	const tab_page_shown = $derived(
		signed_in &&
			!cord_page.not_found &&
			!cord_page.load_failed &&
			!!cord_page.cord &&
			!!cord_page.role
	);
</script>

<!-- the tab pages title themselves; the root layout's title isn't restored
     when one unmounts, so each of this layout's own states sets one -->
<svelte:head>
	{#if !tab_page_shown}
		<title>{signed_in_not_found ? 'cord not found - Cord' : 'Cord'}</title>
	{/if}
</svelte:head>

<main class="width_atmost_md mx_auto p_lg">
	{#if !auth_state.session_checked}
		<p class="text_50">checking session...</p>
	{:else if !auth_state.signed_in}
		<p>You're not signed in. <a href={resolve('/login')}>Log in</a></p>
	{:else if cord_page.not_found}
		<h1>cord not found</h1>
		<p>There's no cord here, or you're not in it.</p>
	{:else if cord_page.load_failed}
		<Alert status="error">
			<p>Couldn't load the cord: {format_error(cord_state.load.error)}</p>
		</Alert>
	{:else if !cord_page.cord}
		<p class="text_50">loading cord...</p>
	{:else if cord_page.role}
		{@const cord_id = cord_page.cord.id}
		<h1>{cord_page.cord.name}</h1>
		<Tabs label="cord pages" id={strip_id}>
			<Tab href={resolve('/c/[cord_id]', { cord_id })} selected={page.route.id === '/c/[cord_id]'}>
				overview
			</Tab>
			<Tab href={resolve('/c/[cord_id]/members', { cord_id })}>members</Tab>
			{#if waiting_shown}
				<Tab href={resolve('/c/[cord_id]/waiting', { cord_id })}>
					waiting{#if waiting_count}
						<span class="count" aria-hidden="true">{waiting_count}</span>
						<span class="sr_only">{`, ${waiting_count} to decide`}</span>
					{/if}
				</Tab>
			{/if}
			{#if cord_page.can_manage}
				<Tab href={resolve('/c/[cord_id]/invites', { cord_id })}>invites</Tab>
				<Tab href={resolve('/c/[cord_id]/settings', { cord_id })}>settings</Tab>
			{/if}
			<CordSpaceTabStrip {cord_id} {account_id} {strip_id} />
		</Tabs>
		{@render children()}
	{/if}
</main>

<style>
	/* a count beside the tab's word, set apart by its shape */
	.count {
		margin-left: var(--space_xs);
		padding-inline: var(--space_xs);
		border: var(--border_width) solid var(--border_color);
		border-radius: var(--border_radius_lg);
		font-size: var(--font_size_sm);
	}
</style>
