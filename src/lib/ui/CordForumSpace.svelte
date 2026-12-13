<script lang="ts">
	/**
	 * A forum space's own part of its page: its threads and the form to start
	 * one. It builds the space's `CordForumThreadsState`, so the page keys it
	 * by the space, and loads the first page of threads as it opens.
	 *
	 * The threads list by recent activity (pinned ones first, as the server
	 * answers) or newest first, chosen by two links; the order is the URL's
	 * (`?order=new`, activity without it), so it survives a reload and the
	 * back button. "more threads" loads the page after the last one shown.
	 * Each thread is a link to its page, with who started it (named from the
	 * cord's member list, which opening the space refreshes, "you" for your
	 * own), how many replies it has, and when it was last active.
	 *
	 * "start a thread" opens the form (`CordForumThreadForm`), open from the
	 * start while the space has no threads; a thread started there opens its
	 * page, unless the page has closed or the route has left the space by
	 * the time it lands. A thread's link carries the list's order, so its
	 * page's way back returns to it. A read the server refuses because the
	 * space is gone or closed to the reader asks for the cord's spaces again
	 * (`on_space_gone`), so the page turns into its not-found view.
	 *
	 * @module
	 */

	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import { format_relative_time } from '@fuzdev/fuz_app/ui/ui_format.ts';

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type {
		CordForumThreadJson,
		CordForumThreadOrder,
		CordKnownSpace
	} from '../cord_action_specs.ts';
	import { to_uuid_param } from './route_params.ts';
	import { cord_rpc_context } from './rpc.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import { CordForumThreadsState } from './cord_forum_threads_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import { to_cord_isolated } from './cord_names.ts';
	import CordForumThreadForm from './CordForumThreadForm.svelte';

	const format_error = use_format_cord_error();

	const {
		space
	}: {
		/** The forum space; the page keys this component by its id. */
		space: CordKnownSpace;
	} = $props();

	/** How often the relative times catch up, in milliseconds. */
	const NOW_INTERVAL = 30_000;

	const { api } = cord_rpc_context.get();
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const audience_state = cord_space_audience_state_context.get();

	const threads = new CordForumThreadsState({
		api,
		// the space is gone or closed to the reader: the cord's spaces load
		// again, and the page shows it as not found
		on_space_gone: (cord_id) => void spaces_state.reload(cord_id)
	});
	$effect(() => () => threads.reset());

	const cord_id = $derived(space.cord_id);
	const space_id = $derived(space.id);
	const order: CordForumThreadOrder = $derived(
		page.url.searchParams.get('order') === 'new' ? 'new' : 'activity'
	);
	$effect(() => {
		void threads.fetch(cord_id, space_id, order);
	});
	// the member list names who started each thread
	$effect(() => {
		void cord_page.fetch_members(cord_id);
	});
	const audience = $derived(audience_state.parts(space, cord_page.self_actor_id));

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	const space_href = $derived(resolve('/c/[cord_id]/s/[space_id]', { cord_id, space_id }));

	let starting = $state.raw(false);
	const form_open = $derived(starting || (threads.loaded && !threads.threads.length));

	let start_button: HTMLButtonElement | undefined = $state.raw();
	const close_form = (): void => {
		starting = false;
		// focus goes back to the button that opened the form, once it's back
		queueMicrotask(() => start_button?.focus());
	};

	/** A thread's page, carrying the list's order for its back link. */
	const to_thread_href = (thread_id: Uuid): string => {
		const href = resolve('/c/[cord_id]/s/[space_id]/t/[thread_id]', {
			cord_id,
			space_id,
			thread_id
		});
		return order === 'new' ? `${href}?order=new` : href;
	};

	// a start that lands after the page closed, or after the route moved off
	// the space, navigates nowhere
	let mounted = true;
	$effect(() => () => {
		mounted = false;
	});
	const open_started = (thread: CordForumThreadJson): void => {
		if (!mounted || to_uuid_param(page.params.space_id) !== thread.space_id) return;
		void goto(to_thread_href(thread.id));
	};

	/** "{n} replies", one reply singular. */
	const to_replies = (count: number): string => (count === 1 ? '1 reply' : `${count} replies`);
</script>

<p class="text_50 font_size_sm">
	Threads here are kept:
	{#each audience as part, i (i)}{#if part.name}<bdi>{part.text}</bdi>{:else}{part.text}{/if}{/each}
	can read them, and so can the instance's operator.
</p>

<nav class="row gap_sm" aria-label="thread order">
	<a href={space_href} aria-current={order === 'activity' ? 'true' : undefined}>recent activity</a>
	<a href="{space_href}?order=new" aria-current={order === 'new' ? 'true' : undefined}>newest</a>
</nav>

{#if form_open}
	<section>
		<h3>start a thread</h3>
		<CordForumThreadForm
			start={(title, body) => threads.start_thread(title, body)}
			onstarted={open_started}
			oncancel={threads.threads.length ? close_form : undefined}
			autofocus={starting}
		/>
	</section>
{:else if threads.loaded}
	<p>
		<button type="button" bind:this={start_button} onclick={() => (starting = true)}>
			start a thread
		</button>
	</p>
{/if}

{#if !threads.loaded}
	{#if threads.list.error}
		<Alert status="error">
			<p>Couldn't load the threads: {format_error(threads.list.error)}</p>
		</Alert>
		<button type="button" onclick={() => threads.fetch(cord_id, space_id, order)}>try again</button>
	{:else}
		<p class="text_50">loading threads…</p>
	{/if}
{:else if !threads.threads.length}
	<p class="text_50">No threads yet. Start the first one.</p>
{:else}
	<ul class="unstyled column gap_md" aria-label="threads in {to_cord_isolated(space.name)}">
		{#each threads.threads as thread (thread.id)}
			{@const author = cord_page.actor_name(thread.author_id)}
			<li>
				<a href={to_thread_href(thread.id)}>
					<strong><bdi>{thread.title}</bdi></strong>
				</a>
				<div class="text_50 font_size_sm">
					{#if author.name}<bdi>{author.text}</bdi>{:else}{author.text}{/if}
					· {to_replies(thread.reply_count)} · active
					<time datetime={thread.activity_at}>{format_relative_time(thread.activity_at, now)}</time>
				</div>
			</li>
		{/each}
	</ul>
	{#if threads.has_more || threads.more.error}
		<p>
			<!-- aria-disabled, not disabled, so a load doesn't take focus off it -->
			<button
				type="button"
				aria-disabled={threads.more.loading}
				onclick={() => {
					if (!threads.more.loading) void threads.load_more();
				}}
			>
				{threads.more.loading ? 'loading more threads…' : 'more threads'}
			</button>
		</p>
		{#if threads.more.error}
			<p class="color_c_50 font_size_sm" role="alert">
				Couldn't load more threads: {format_error(threads.more.error)}
			</p>
		{/if}
	{/if}
{/if}
