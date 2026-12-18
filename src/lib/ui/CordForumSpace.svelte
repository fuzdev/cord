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
	 * The page hears the space's pushes (`CordSubscriptionsState.listen`),
	 * and the state catches up on what one could have missed. A row shown
	 * changes its title, and its count and time, on a line that never wraps,
	 * where it stands, and never moves. One whose every post is deleted leaves
	 * from there, and one whose title went with its opening post reads as
	 * `CORD_FORUM_THREAD_DELETED`. New threads, and the order new activity
	 * gives, wait behind a `CordWaitingToast` below the list, which counts the
	 * threads a press adds or moves, as new threads when all of them are, and
	 * isn't there when it would change nothing. Pressing it puts the list in
	 * order, marks those threads (`CordMark`, "new" or "new replies", fading
	 * once seen), brings the list's start into view, and takes focus to the
	 * first of them.
	 *
	 * A pinned thread lists first in the activity order, and a row says
	 * "locked" and "pinned" as quiet words beside its title, as the thread's
	 * page says them under its title. A press that only moves rows, a pin's
	 * or an unpin's, says only that the order changed, and marks nothing.
	 *
	 * In a build whose root has the forum's read state (`CordForumReadState`),
	 * a row says how many of its thread's posts are unread, the opening one
	 * among them, as "· @3 unread", bold, while any of them mentions you
	 * ("3 unread, 1 mentioning you" to a screen reader), and "mark all read" (`CordMarkAllRead`) marks the whole forum,
	 * the threads not listed yet included.
	 *
	 * Where approval is asked, a thread of yours that waits has no place in
	 * the list's order yet, so it shows in a small section of its own above
	 * the list, "Your threads waiting", from the start's answer at once and
	 * then from the cord's `CordHoldsState`: its title and words in full,
	 * marked "waiting for approval", or "not approved" with a line saying only
	 * you see it and how long it's kept, with `edit` (its title and post) and
	 * `withdraw` or `dismiss` (`CordHeldPost`). Once approved it lists as any
	 * new thread does, and leaves the section as its written copy arrives.
	 *
	 * The form's post offers the members who see the space as an `@username`
	 * is typed (`CordSpaceMentions`), its title none.
	 *
	 * Where the caller's posts wait for approval (the space's `posts_wait`),
	 * the form that starts a thread says so in a quiet line before anything's written
	 * (`to_cord_posts_wait_note`), following the space live as its list
	 * reloads.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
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
	import { cord_forum_read_state_context } from './cord_forum_read_state.svelte.ts';
	import { to_cord_forum_unread_words } from './cord_forum_unread.svelte.ts';
	import { CordSpaceMentions } from './cord_mentions.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import {
		to_cord_forum_held_threads,
		to_cord_hold_edit_rules,
		to_cord_hold_target,
		to_cord_space_holds_by
	} from './cord_holds.ts';
	import CordHeldPost from './CordHeldPost.svelte';
	import {
		CORD_FORUM_THREAD_DELETED,
		to_cord_forum_thread_flags
	} from './cord_forum_thread_list.ts';
	import { CordForumThreadsState } from './cord_forum_threads_state.svelte.ts';
	import { use_format_cord_catch_up_error, use_format_cord_error } from './cord_errors.ts';
	import { to_cord_isolated } from './cord_names.ts';
	import { cord_page_visibility_context } from './cord_page_visibility.svelte.ts';
	import { cord_subscriptions_state_context } from './cord_subscriptions_state.svelte.ts';
	import { CordMarks } from './cord_marks.svelte.ts';
	import type { CordTextSent } from './cord_text_draft.svelte.ts';
	import { to_cord_new_threads_words, to_cord_thread_mark_word } from './cord_waiting_toast.ts';
	import CordCatchUpNotice from './CordCatchUpNotice.svelte';
	import CordMarkAllRead from './CordMarkAllRead.svelte';
	import CordMark from './CordMark.svelte';
	import CordWaitingToast from './CordWaitingToast.svelte';
	import CordForumThreadForm from './CordForumThreadForm.svelte';
	import { to_cord_posts_wait_note } from './cord_approval.ts';

	const format_error = use_format_cord_error();
	const format_catch_up_error = use_format_cord_catch_up_error();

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
	const visibility = cord_page_visibility_context.get_maybe();
	const subscriptions = cord_subscriptions_state_context.get_maybe();
	// none in a build without the forum's read state
	const read_state = cord_forum_read_state_context.get_maybe();
	// what waits for approval, in a build that holds posts
	const holds = cord_holds_state_context.get_maybe();

	// the page keys this component by the space, so its first ids are its only
	// ones, which a rename or a reload of the space list, replacing `space`,
	// leaves as they are
	// svelte-ignore state_referenced_locally
	const { cord_id, id: space_id } = space;

	/** Aborted as the component closes. */
	const closed = new AbortController();
	const threads = new CordForumThreadsState({
		api,
		cord_id,
		space_id,
		get_self_actor_id: () => cord_page.self_actor_id,
		on_page: read_state
			? (threads_page) => read_state.learn_threads(cord_id, space_id, threads_page)
			: undefined,
		// the space is gone or closed to the reader: the cord's spaces load
		// again, and the page shows it as not found; one still shown catches
		// up again
		on_space_gone: async () => {
			if (await spaces_state.recheck_space(cord_id, space_id, closed.signal)) threads.resume();
		},
		// a thread that waits for approval shows at once, among yours waiting
		on_held: holds ? (hold) => holds.held(hold) : undefined,
		is_held_create: holds ? (post) => holds.held_create(post) : undefined
	});
	$effect(() => () => {
		closed.abort();
		threads.dispose();
		// what a failed "mark all read" said goes with the page
		if (!read_state?.marking_space.loading(space_id)) read_state?.marking_space.delete(space_id);
	});

	const order: CordForumThreadOrder = $derived(
		page.url.searchParams.get('order') === 'new' ? 'new' : 'activity'
	);
	// the space's pushes, and its cord's subscription, ahead of the fetch, so a
	// page read after the subscription needs no catch-up
	$effect(() =>
		subscriptions?.listen('cord_forum_event', space_id, (params) => threads.receive(params))
	);
	$effect(() => {
		threads.set_subscribed(subscriptions?.subscribed_since(cord_id) ?? null);
	});
	$effect(() => {
		void threads.fetch(order);
	});
	// the marks on the threads a press added or moved, and what each says
	const marks = new CordMarks();
	const mark_words: SvelteMap<Uuid, string> = new SvelteMap();
	$effect(() => () => marks.reset());
	$effect(() => {
		const visible = visibility?.visible ?? false;
		threads.set_visible(visible);
		marks.set_visible(visible);
	});
	// the member list names who started each thread, loaded again for one who
	// joined since
	$effect(() => {
		void cord_page.fetch_members(cord_id);
	});
	$effect(() => cord_page.ensure_actors(cord_id, threads.author_ids));
	const audience = $derived(audience_state.parts(space, cord_page.self_actor_id));
	// whom the form offers to mention: who sees a restricted space bounds who
	// a mention can reach
	$effect(() => {
		if (space.restricted) audience_state.ensure(cord_id, space_id);
	});
	const mentions = new CordSpaceMentions({
		cord_page,
		audience: audience_state,
		get_space: () => space
	});
	// where the caller's posts wait for approval, the form says so first,
	// following the space as its list reloads
	const posts_wait_note = $derived(space.posts_wait ? to_cord_posts_wait_note(space.kind) : null);

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	const space_href = resolve('/c/[cord_id]/s/[space_id]', { cord_id, space_id });

	let starting = $state.raw(false);
	/** Whether the form was opened by its button, and so takes focus. */
	let focus_form = $state.raw(false);
	const form_open = $derived(starting || (threads.loaded && !threads.threads.length));

	let start_button: HTMLButtonElement | undefined = $state.raw();
	const close_form = (): void => {
		starting = false;
		// focus goes back to the button that opened the form, once it's back
		queueMicrotask(() => start_button?.focus());
	};

	let list_el: HTMLElement | undefined = $state.raw();
	/** Put the list in order, marking what that added or moved, and go to the first of those. */
	const apply_order = (): void => {
		// the form open while the space had no threads stays, whatever's in it
		if (form_open && !starting) {
			focus_form = false;
			starting = true;
		}
		const { changed_new, changed_active } = threads;
		const changed = threads.apply_order();
		// a thread only a pin moved, or one another passed, has nothing new to mark
		const marked = changed.filter((id) => changed_active.has(id));
		for (const id of marked) mark_words.set(id, to_cord_thread_mark_word(changed_new.has(id)));
		marks.mark(marked);
		const [first] = changed;
		if (!first) return;
		void tick().then(() => {
			// the list's start comes into view unless it's there
			const top = list_el?.getBoundingClientRect().top ?? 0;
			if (top < 0 || top > window.innerHeight) list_el?.scrollIntoView({ block: 'start' });
			document.getElementById(`thread-${first}`)?.focus();
		});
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

	/** Start a thread from the form, opening its page once it lands. */
	const start_thread = (title: string, body: string): CordTextSent => {
		const sent = threads.start_thread(title, body);
		if (!sent.ok) return sent;
		return {
			ok: true,
			keep: true,
			settled: sent.settled.then((settled) => {
				if (settled.ok && settled.thread) open_started(settled.thread);
				// waiting for approval: it shows among yours waiting, and the form closes
				else if (settled.ok && starting && mounted) close_form();
				return settled;
			})
		};
	};

	/** Your threads waiting here, oldest first. */
	const held_threads = $derived(
		holds
			? to_cord_forum_held_threads(
					to_cord_space_holds_by(holds.shown, space_id, cord_page.self_actor_id)
				)
			: []
	);

	/** When a thread was started, short, for its controls' names. */
	const to_short_time = (created_at: string): string =>
		new Date(created_at).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});

	/** "{n} replies", one reply singular. */
	const to_replies = (count: number): string => (count === 1 ? '1 reply' : `${count} replies`);
</script>

<p class="text_50 font_size_sm">
	Threads here are saved:
	{#each audience as part, i (i)}{#if part.name}<bdi>{part.text}</bdi>{:else}{part.text}{/if}{/each}
	can read them, and so can the instance's operator.
</p>

<div class="row flex-wrap:wrap justify-content:space-between column_gap_md">
	<nav class="row gap_sm mb_0" aria-label="thread order">
		<a href={space_href} aria-current={order === 'activity' ? 'true' : undefined}>
			recent activity
		</a>
		<a href="{space_href}?order=new" aria-current={order === 'new' ? 'true' : undefined}>newest</a>
	</nav>
	{#if read_state}
		{@const error = read_state.marking_space.error(space_id)}
		<CordMarkAllRead
			unread={read_state.space_has_unread(space_id)}
			label="mark all read in {to_cord_isolated(space.name)}"
			pending={read_state.marking_space.loading(space_id)}
			error={error ? `Couldn't mark it all read: ${format_error(error)}` : null}
			onpress={() => void read_state.mark_space_read(space_id)}
		/>
	{/if}
</div>

{#if form_open}
	<section>
		<h3>start a thread</h3>
		<CordForumThreadForm
			send={start_thread}
			oncancel={threads.threads.length ? close_form : undefined}
			autofocus={focus_form}
			note={posts_wait_note}
			mention_candidates={(query) => mentions.candidates(query)}
		/>
	</section>
{:else if threads.loaded}
	<p>
		<button
			type="button"
			bind:this={start_button}
			onclick={() => {
				focus_form = true;
				starting = true;
			}}
		>
			start a thread
		</button>
	</p>
{/if}

{#if held_threads.length}
	<section class="held-threads" aria-labelledby="held-threads-heading">
		<h3 id="held-threads-heading">Your threads waiting</h3>
		<ul class="unstyled column gap_md">
			{#each held_threads as hold (hold.id)}
				{@const rules = to_cord_hold_edit_rules(hold, 'forum')}
				<li>
					<CordHeldPost
						{hold}
						target={to_cord_hold_target(
							'your',
							'thread',
							hold.state,
							to_short_time(hold.created_at)
						)}
						max={rules.max}
						title={rules.title}
					/>
				</li>
			{/each}
		</ul>
	</section>
{/if}

{#if !threads.loaded}
	{#if threads.list.error}
		<Alert status="error">
			<p>Couldn't load the threads: {format_error(threads.list.error)}</p>
		</Alert>
		<button type="button" onclick={() => threads.fetch(order)}>try again</button>
	{:else}
		<p class="text_50">loading threads…</p>
	{/if}
{:else if !threads.threads.length}
	<p class="text_50">No threads yet. Start the first one.</p>
{:else}
	<ul
		class="threads unstyled column gap_md"
		aria-label="threads in {to_cord_isolated(space.name)}"
		bind:this={list_el}
	>
		{#each threads.threads as thread (thread.id)}
			{@const author = cord_page.actor_name(thread.author_id)}
			{@const unread = read_state?.thread_unread(space_id, thread.id)}
			<li class="thread">
				<a id="thread-{thread.id}" href={to_thread_href(thread.id)}>
					<strong>
						{#if thread.title}<bdi>{thread.title}</bdi>{:else}{CORD_FORUM_THREAD_DELETED}{/if}
					</strong>
				</a>
				{#if thread.locked || thread.pinned}
					<span class="text_50 font_size_sm">{to_cord_forum_thread_flags(thread)}</span>
				{/if}
				<CordMark {marks} key={thread.id} word={mark_words.get(thread.id)} />
				<!-- one line whatever its count and time come to, so a row's height holds -->
				<div class="row gap_xs text_50 font_size_sm">
					<span class="ellipsis">
						{#if author.name}<bdi>{author.text}</bdi>{:else}{author.text}{/if}
					</span>
					<span class="activity">
						· {to_replies(thread.reply_count)} · active
						<time datetime={thread.activity_at}>
							{format_relative_time(thread.activity_at, now)}
						</time>
						{#if unread}
							{@const mentioned = read_state?.thread_mentions(space_id, thread.id) ?? 0}
							<span class="text_80">
								·
								<span class:bold={mentioned > 0} aria-hidden="true">
									{mentioned ? '@' : ''}{unread} unread
								</span><span class="sr_only">{to_cord_forum_unread_words(unread, mentioned)}</span>
							</span>
						{/if}
					</span>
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
			<p class="negative_60 font_size_sm" role="alert">
				Couldn't load more threads: {format_error(threads.more.error)}
			</p>
		{/if}
	{/if}
{/if}

{#if threads.loaded}
	<CordWaitingToast
		words={to_cord_new_threads_words(
			threads.changed.length,
			threads.changed_new.size,
			threads.changed_active.size
		)}
		onpress={apply_order}
	/>
	<CordCatchUpNotice
		words={threads.catching_up.error
			? `Couldn't load the latest activity: ${format_catch_up_error(threads.catching_up.error)}`
			: ''}
	/>
{/if}

<style>
	/* leaves room above the first row's focus ring as a press brings it to the
	   top of the view */
	.threads,
	.thread a {
		scroll-margin-top: var(--space_md);
	}
	/* positioned and isolated for `CordMark`'s tint */
	.thread {
		position: relative;
		isolation: isolate;
		/* a title can be one long word */
		overflow-wrap: anywhere;
	}
	.activity {
		flex-shrink: 0;
		white-space: nowrap;
	}
</style>
