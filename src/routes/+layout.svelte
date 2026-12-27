<script lang="ts">
	import 'virtual:fuz.css';
	import '@fuzdev/fuz_code/theme.css';

	import ThemeRoot from '@fuzdev/fuz_ui/ThemeRoot.svelte';
	import { SiteState, site_context } from '@fuzdev/fuz_ui/site.svelte.ts';
	import { auth_state_context } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
	import AppShell from '@fuzdev/fuz_ui/AppShell.svelte';
	import { onMount, type Snippet } from 'svelte';
	import pkg_json from 'virtual:pkg.json';
	import { PUBLIC_CORD_SITE } from '$app/env/public';

	import { merge_frontend_action_handlers } from '@fuzdev/fuz_app/actions/frontend_rpc_client.ts';
	import { create_presence_rpc } from '@fuzdev/fuz_app/actions/presence_rpc.ts';
	import { to_room_notification_handlers } from '@fuzdev/fuz_app/actions/room_rpc.ts';
	import { create_cord_rpc, cord_rpc_context } from '#lib/ui/rpc.ts';
	import { CordAuthState, cord_auth_state_context } from '#lib/ui/cord_auth_state.svelte.ts';
	import { CordSocket } from '#lib/ui/cord_socket.svelte.ts';
	import { cord_join_session_storage, forget_cord_join } from '#lib/ui/cord_join_state.svelte.ts';
	import { CordsState, cords_state_context } from '#lib/ui/cords_state.svelte.ts';
	import { CordSpacesState, cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import {
		CordSpaceAudienceState,
		cord_space_audience_state_context
	} from '#lib/ui/cord_space_audience_state.svelte.ts';
	import {
		CordSpaceTabs,
		cord_space_tabs_context,
		cord_space_tabs_local_storage
	} from '#lib/ui/cord_space_tabs.svelte.ts';
	import { CordCallState, cord_call_state_context } from '#lib/ui/cord_call_state.svelte.ts';
	import {
		CordSubscriptionsState,
		cord_subscriptions_state_context,
		create_cord_subscription_handlers
	} from '#lib/ui/cord_subscriptions_state.svelte.ts';
	import {
		CordChatReadState,
		cord_chat_read_state_context
	} from '#lib/ui/cord_chat_read_state.svelte.ts';
	import {
		CordForumReadState,
		cord_forum_read_state_context
	} from '#lib/ui/cord_forum_read_state.svelte.ts';
	import { cord_space_read_states_context } from '#lib/ui/cord_space_read_states.ts';
	import {
		CordPresenceState,
		cord_presence_state_context
	} from '#lib/ui/cord_presence_state.svelte.ts';
	import {
		CordPageVisibility,
		cord_page_visibility_context
	} from '#lib/ui/cord_page_visibility.svelte.ts';
	import CordNav from '#lib/ui/CordNav.svelte';
	import { CORD_KIND_MOUNTS_ALL } from '#lib/cord_action_specs.ts';
	import type { FrontendActionHandlers } from '#lib/frontend_action_types.ts';
	import { logo_cord } from '@fuzdev/fuz_ui/logos.ts';

	const {
		children
	}: {
		children: Snippet;
	} = $props();

	// `glyph` and `repo_url` derive from `pkg_json`.
	site_context.set(new SiteState({ icon: logo_cord, pkg_json }));

	// One RPC client and one auth state for the whole site, shared by context.
	// Pages prerender before any session exists; the browser checks it once
	// on mount, and `session_checked` marks when that settles. The one auth
	// state goes in both contexts: fuz_app's components read `auth_state_context`.
	const auth_state = cord_auth_state_context.set(new CordAuthState());
	auth_state_context.set(auth_state);
	// the signed-in account's WebSocket, which carries all of its requests;
	// when the server may have ended the session, it asks the auth state,
	// which signs out a session that's gone or moves to whoever's it is now,
	// and the socket follows the account the auth state is left on
	const signed_in_account_id = (): string | null =>
		auth_state.signed_in ? (auth_state.account?.id ?? null) : null;
	const socket = new CordSocket({
		recheck_session: (signal) => auth_state.recheck_session(signal),
		get_account_id: signed_in_account_id
	});
	// the space kinds this build shows, and so the verbs it sends: every kind,
	// as `cordd` mounts them. A build over a server that leaves a kind out
	// names the same set here; the lib's views read it from the RPC handle.
	const mounts = CORD_KIND_MOUNTS_ALL;
	// the line this tab is on and the lines it watches, over the same socket,
	// here so a call survives navigation; the room notifications reach its
	// current room client. A build without lines has none, so nothing watches
	// or joins a line and the client lists no room notification.
	const call_state = mounts.line
		? cord_call_state_context.set(new CordCallState({ socket }))
		: null;
	// the pushes' handlers, filled in below once the subscriptions exist; the
	// client reads them at each dispatch
	const handlers: FrontendActionHandlers = {};
	const { api } = cord_rpc_context.set(create_cord_rpc({ socket, mounts, handlers }));

	// a join link and its redemption stored in this tab belong to whoever was
	// signed in or signing up, so a logout through `auth_state.logout` on any
	// page forgets them, as does fuz_app's `AccountSessions` when it revokes
	// this session or all of them; a session that ends another way (an
	// expiry, a revocation from elsewhere) doesn't call it
	auth_state.on_logout(() => forget_cord_join(cord_join_session_storage()));

	// the signed-in account's cords, shared by the rail and the home page:
	// forgotten whenever the account changes, then loaded for whoever signed in
	const cords_state = cords_state_context.set(new CordsState({ api }));
	// whether the members of your cords see you online, loaded on sign-in
	const presence_state = cord_presence_state_context.set(new CordPresenceState({ api }));
	// the cords this tab hears live, every cord in the rail, on the socket's
	// current connection, whatever kinds the build mounts; a cord the server
	// took this account out of leaves the rail, as leaving does. Each cord's
	// watch says who's online there, and its hold puts this tab there
	const subscriptions = cord_subscriptions_state_context.set(
		new CordSubscriptionsState({
			rpc: create_presence_rpc(socket),
			get_cord_ids: () => cords_state.cords.map((c) => c.id),
			on_ended: (cord_id) => cords_state.remove_cord(cord_id),
			// a cord's spaces, or who sees them, changed: its unread counts load
			// again (a new subscription reads them already, so only a push
			// does), and the spaces with the listener below
			on_spaces_changed: ({ cord_id }) => {
				for (const read_state of Object.values(read_states)) read_state.reload(cord_id);
			}
		})
	);
	// whether this page is visible: a chat message or a forum's post counts as
	// read only once it's been in view on a visible page
	const visibility = cord_page_visibility_context.set(new CordPageVisibility());
	// what's left to read in each space of the rail's cords, a state per kind
	// mounted that has something to read, loaded as each cord's subscription is
	// answered and as the page comes back into view, and counted as messages,
	// threads, and replies are pushed
	const read_options = {
		api,
		get_cord_ids: () => cords_state.cords.map((c) => c.id),
		get_subscribed: () => subscriptions.subscribed,
		visibility,
		get_self_actor_id: () => auth_state.actor?.id ?? null
	};
	const chat_read_state = mounts.chat
		? cord_chat_read_state_context.set(new CordChatReadState(read_options))
		: undefined;
	const forum_read_state = mounts.forum
		? cord_forum_read_state_context.set(new CordForumReadState(read_options))
		: undefined;
	// each hears every push of its kind, whichever space is open, before its page
	if (chat_read_state) {
		subscriptions.listen_all_spaces('cord_chat_event', (params) =>
			chat_read_state.receive_chat_event(params)
		);
	}
	if (forum_read_state) {
		subscriptions.listen_all_spaces('cord_forum_event', (params) =>
			forum_read_state.receive_forum_event(params)
		);
	}
	// the rail's, whatever the kinds
	const read_states = cord_space_read_states_context.set({
		...(chat_read_state && { chat: chat_read_state }),
		...(forum_read_state && { forum: forum_read_state })
	});
	// a cord's set's pushes go to the subscriptions, a line's room events to
	// the call state's room client, and a revoked role grant rechecks the
	// session, which reads again the role grants the gates go by
	Object.assign(
		handlers,
		merge_frontend_action_handlers(
			create_cord_subscription_handlers(subscriptions),
			call_state
				? to_room_notification_handlers((method, params) =>
						call_state.rooms.receive(method, params)
					)
				: {},
			{ role_grant_revoked: { receive: () => void socket.recheck_session() } }
		)
	);
	// the spaces of the cord you're on, and its space tabs, live here rather
	// than in the cord layout because the rail nests them; the cord layout
	// keys both to the route's cord
	const spaces_state = cord_spaces_state_context.set(new CordSpacesState({ api, mounts }));
	// who sees the restricted spaces in view, which the rail names as the
	// space's page does
	const audience_state = cord_space_audience_state_context.set(new CordSpaceAudienceState({ api }));
	// a cord's spaces, or who sees them, changed, or may have while the socket
	// was down: everything showing them loads again, quietly, so a space
	// closed to you leaves the rail and its page, live, while the cord's
	// subscription stays
	subscriptions.listen_spaces_changed(({ cord_id }) => {
		void spaces_state.reload(cord_id);
		void audience_state.reload_cord(cord_id);
	});
	const space_tabs = cord_space_tabs_context.set(
		new CordSpaceTabs({ get_storage: cord_space_tabs_local_storage })
	);
	const account_id = $derived(signed_in_account_id());
	// the socket is open while an account is signed in, replaced when another
	// signs in; effects don't run while prerendering, so no socket opens there.
	// It runs before the fetch below, though a request made first would open
	// the socket itself (`get_account_id`).
	$effect(() => {
		socket.set_account(account_id);
	});
	$effect(() => {
		cords_state.reset();
		spaces_state.reset();
		audience_state.reset();
		space_tabs.reset();
		call_state?.reset();
		subscriptions.reset();
		presence_state.reset();
		for (const read_state of Object.values(read_states)) read_state.reset();
		if (account_id) {
			void cords_state.fetch();
			void presence_state.fetch();
		}
	});
	// a 4001 close, or reconnects that keep failing: ask whether the session
	// is still live
	$effect(() => {
		socket.recheck_session_if_in_doubt();
	});

	// the static site has no server, so no session is ever checked: it stays
	// unsettled, no account signs in, and none of the effects above sends a
	// request
	onMount(() => {
		if (!PUBLIC_CORD_SITE) void auth_state.check_session();
	});
</script>

<svelte:head>
	<title>Cord</title>
</svelte:head>

<ThemeRoot>
	<AppShell keyboard_shortcut="`">
		{#snippet sidebar()}
			<CordNav />
		{/snippet}
		{@render children()}
	</AppShell>
</ThemeRoot>

<style>
	/* the shell's sidebar toggle is fixed at the viewport's bottom-left corner,
	   an `--input_height` square, so the page and the rail each end that far
	   above the foot, and scrolling to the end brings the last control clear
	   of the toggle */
	:global(.app-shell-content),
	:global(.app-shell-sidebar) {
		padding-bottom: var(--input_height);
	}
</style>
