<script lang="ts">
	/**
	 * A forum thread's page, below the cord's tabs: a link back to its space,
	 * the thread's title, the opening post, and the replies as a tree. It
	 * builds the thread's `CordForumThreadState`, so the route keys it by the
	 * space and the thread, and shows nothing of the thread until every page
	 * of its posts has loaded. A thread the space doesn't hold shows a quiet
	 * not-found view with the way back, as the route does for a malformed id,
	 * and an open one turns into it once its last post is deleted.
	 *
	 * The replies are nested lists (`ul` in `li`) by what each answers, in the
	 * order they were written, rendered through one recursive snippet; each
	 * post is an `article` with the id `post-<id>`, named by its author (from
	 * the cord's member list, which opening the thread refreshes, as does a
	 * post by someone it lacks; "you" for your own; the log's stand-ins for
	 * anyone it can't name) and when it was written, on one line that cuts a
	 * long name rather than wrap. Indentation grows to `CORD_FORUM_INDENT_MAX` levels, or
	 * `CORD_FORUM_INDENT_MAX_NARROW` in the phone column (the app shell's
	 * narrow mode); past that, replies sit flat after the post they're under,
	 * each saying who it's "in reply to", a link to that post, as does a post
	 * at the cap that follows them (`to_cord_forum_nodes`' `names_parent`).
	 *
	 * Every reply offers "reply" (named "reply to {name}'s post from {time}",
	 * as chat's controls are named for their message), which opens a form
	 * under it, one at a time; the opening post is answered by the form at
	 * the foot of the thread. Both are `CordMessageForm`s with Enter for a new
	 * line and Ctrl+Enter (Cmd+Enter on a Mac) to post. A send keeps the
	 * form's text until the server answers ("posting…", `CordTextSent`'s
	 * `keep`): a failure keeps it with words, and posting it again unchanged
	 * can't post it twice (`CordForumThreadState.reply`); once it lands the
	 * text clears, unless it was changed meanwhile. A reply posted inline
	 * closes its form when the form is still that post's and its text went with
	 * the send, and takes focus to the new post only when focus was in the
	 * form; a reader who has moved on keeps their place. Escape or "cancel"
	 * closes the form, focus going back to its "reply" button, except while
	 * a send is on its way, when neither does anything and no other post's
	 * form opens, so its outcome and its words aren't lost. The back link
	 * (`CordForumBackLink`) keeps the thread list's order.
	 *
	 * The page hears the space's pushes (`CordSubscriptionsState.listen`),
	 * and the state catches up on what one could have missed, but nothing
	 * anyone else writes moves what's being read: new replies wait, and a
	 * `CordWaitingToast` between the replies and the foot's form counts them.
	 * Pressing it puts them in their places, marks each (`CordMark`, fading
	 * once it's been seen), and takes focus, and so the view, to the first of
	 * them in reading order, its start when it's taller than the view. A post
	 * already shown changes where it is. A reply posted here shows at once,
	 * however it's found to have landed; one whose outcome was unknown, found
	 * written later, is let go from the form that still holds it, as it would
	 * have been had the answer come.
	 *
	 * **What's unread** (`CordForumReading`, in a build whose root has the
	 * forum's read state) is marked as a new reply is, and is read as any of
	 * its `article` comes on the screen, its replies, which its list item
	 * holds too, saying nothing of it. The thread opens at its top, whatever is
	 * unread. `CordForumUnreadButton` counts what's left of the posts shown and
	 * goes to the next one below what's on the screen, then from the top again;
	 * the post it goes to takes focus and offers the next one itself, in a
	 * button seen once focus reaches it. The count hides while that one shows,
	 * or while an inline reply is being written, so it's never over what has
	 * focus. "mark all read" (`CordMarkAllRead`)
	 * marks the posts shown, and nothing that waits behind the toast.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import { intersect } from '@fuzdev/fuz_ui/intersect.svelte.ts';
	import { sidebar_state_context } from '@fuzdev/fuz_ui/sidebar_state.svelte.ts';
	import { format_relative_time } from '@fuzdev/fuz_app/ui/ui_format.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import {
		CORD_FORUM_POST_MAX,
		type CordForumPostJson,
		type CordForumThreadJson,
		type CordKnownSpace
	} from '../cord_action_specs.ts';
	import { cord_rpc_context } from './rpc.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_page_visibility_context } from './cord_page_visibility.svelte.ts';
	import { cord_subscriptions_state_context } from './cord_subscriptions_state.svelte.ts';
	import { cord_forum_read_state_context } from './cord_forum_read_state.svelte.ts';
	import { CordForumReading } from './cord_forum_reading.svelte.ts';
	import { CORD_FORUM_THREAD_DELETED } from './cord_forum_thread_list.ts';
	import { CordForumThreadState } from './cord_forum_thread_state.svelte.ts';
	import {
		CORD_FORUM_INDENT_MAX,
		CORD_FORUM_INDENT_MAX_NARROW,
		to_cord_forum_nodes,
		type CordForumNode
	} from './cord_forum_tree.ts';
	import { to_cord_actor_label, to_cord_isolated, type CordActorName } from './cord_names.ts';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import {
		CORD_FORUM_THREAD_NOT_FOUND_MESSAGE,
		use_format_cord_catch_up_error,
		use_format_cord_error
	} from './cord_errors.ts';
	import { CordMarks } from './cord_marks.svelte.ts';
	import { to_cord_new_replies_words } from './cord_waiting_toast.ts';
	import CordForumBackLink from './CordForumBackLink.svelte';
	import CordCatchUpNotice from './CordCatchUpNotice.svelte';
	import CordForumUnreadButton from './CordForumUnreadButton.svelte';
	import CordMarkAllRead from './CordMarkAllRead.svelte';
	import CordMark from './CordMark.svelte';
	import CordMessageForm from './CordMessageForm.svelte';
	import CordWaitingToast from './CordWaitingToast.svelte';

	const format_error = use_format_cord_error();
	const format_catch_up_error = use_format_cord_catch_up_error();

	const {
		space,
		thread_id,
		onfound
	}: {
		/** The forum space; the route keys this component by it and the thread. */
		space: CordKnownSpace;
		/** The thread. */
		thread_id: Uuid;
		/**
		 * Told what the page's title names: the thread once loaded, `null`
		 * when there's none, `undefined` while it loads.
		 */
		onfound?: (thread: CordForumThreadJson | null | undefined) => void;
	} = $props();

	/** How often the relative times catch up, in milliseconds. */
	const NOW_INTERVAL = 30_000;

	const { api } = cord_rpc_context.get();
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const visibility = cord_page_visibility_context.get_maybe();
	const subscriptions = cord_subscriptions_state_context.get_maybe();
	// none in a build without the forum's read state
	const read_state = cord_forum_read_state_context.get_maybe();
	const get_sidebar = sidebar_state_context.get_maybe();

	// the route keys this component by the space and the thread, so its first
	// ids are its only ones, which a rename or a reload of the space list,
	// replacing `space`, leaves as they are
	// svelte-ignore state_referenced_locally
	const { cord_id, id: space_id } = space;

	/** Aborted as the component closes. */
	const closed = new AbortController();
	// svelte-ignore state_referenced_locally
	const thread_state = new CordForumThreadState({
		api,
		cord_id,
		space_id,
		thread_id,
		get_self_actor_id: () => cord_page.self_actor_id,
		// the space is gone or closed to the reader: the cord's spaces load
		// again, and the page shows it as not found; one still shown catches
		// up again
		on_space_gone: async () => {
			if (await spaces_state.recheck_space(cord_id, space_id, closed.signal)) thread_state.resume();
		},
		on_page: read_state
			? (page, after_seq) => read_state.learn_posts(cord_id, space_id, after_seq, page)
			: undefined,
		on_own_landed: (post, text) => landed_late(post, text)
	});
	$effect(() => () => {
		closed.abort();
		thread_state.dispose();
	});

	// the space's pushes, and its cord's subscription, ahead of the fetch, so
	// pages read after the subscription need no catch-up
	$effect(() =>
		subscriptions?.listen('cord_forum_event', space_id, (params) => thread_state.receive(params))
	);
	$effect(() => {
		thread_state.set_subscribed(subscriptions?.subscribed_since(cord_id) ?? null);
	});
	$effect(() => {
		void thread_state.fetch();
	});
	$effect(() => {
		onfound?.(thread_state.not_found ? null : (thread_state.thread ?? undefined));
	});
	// the marks on the replies a press put in place
	const marks = new CordMarks();
	$effect(() => () => marks.reset());
	// what's unread of the posts shown, and reading it
	// svelte-ignore state_referenced_locally
	const reading = read_state
		? new CordForumReading({
				read_state,
				cord_id,
				space_id,
				thread_id,
				get_tree: () => thread_state.tree,
				marks
			})
		: null;
	$effect(() => () => reading?.dispose());
	$effect(() => {
		const visible = visibility?.visible ?? false;
		thread_state.set_visible(visible);
		marks.set_visible(visible);
		reading?.set_visible(visible);
	});
	$effect(() => reading?.sync_marks());
	// the member list names the authors, loaded again for one who joined since
	$effect(() => {
		void cord_page.fetch_members(cord_id);
	});
	$effect(() => cord_page.ensure_actors(cord_id, thread_state.author_ids));

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	const thread = $derived(thread_state.thread);
	const opening = $derived(thread_state.opening);
	const cap = $derived(
		get_sidebar?.().narrow ? CORD_FORUM_INDENT_MAX_NARROW : CORD_FORUM_INDENT_MAX
	);
	const nodes = $derived(to_cord_forum_nodes(thread_state.tree, cap));

	/** A post's author as its controls name them. */
	const author_of = (post: CordForumPostJson): CordActorName =>
		cord_page.actor_name(post.author_id);

	/** When a post was written, short, for its controls' names, as chat's are. */
	const to_short_time = (created_at: string): string =>
		new Date(created_at).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});

	/** "reply to {name}'s post from {time}", or to your own. */
	const reply_label = (post: CordForumPostJson): string => {
		const time = to_short_time(post.created_at);
		return post.author_id !== null && post.author_id === cord_page.self_actor_id
			? `reply to your post from ${time}`
			: `reply to ${to_cord_actor_label(author_of(post))}'s post from ${time}`;
	};

	/** A deleted post's words, by whether its author took it down. */
	const tombstone = (deleted_by_author: boolean | null): string =>
		deleted_by_author === false ? 'removed by an owner or steward' : 'deleted';

	/**
	 * Wrap a reply's send so a landed one runs `then` with the new post and
	 * the text it carried; the form keeps its text until it lands (`keep`).
	 */
	const send_reply = (
		parent_id: Uuid,
		text: string,
		then?: (post: CordForumPostJson, text: string) => void
	): CordTextSent => {
		const sent = thread_state.reply(parent_id, text);
		if (!sent.ok) return sent;
		return {
			ok: true,
			keep: true,
			settled: sent.settled.then((settled) => {
				if (settled.ok) then?.(settled.post, text);
				return settled;
			})
		};
	};

	// the one reply form open inline, by the post it answers, and its draft
	let replying: Uuid | null = $state.raw(null);
	let reply_draft = $state.raw(new CordTextDraft());
	let inline_el: HTMLElement | undefined = $state.raw();

	const open_reply = (post_id: Uuid): void => {
		// a send on its way keeps its form, so its outcome isn't lost
		if (replying === post_id || reply_draft.pending) return;
		replying = post_id;
		reply_draft = new CordTextDraft();
	};

	/**
	 * Close the inline form, its reply written as `post`. Focus in the form
	 * goes to the post rather than falling to the page, without scrolling
	 * when the form is out of view; focus elsewhere stays.
	 */
	const close_landed = (post: CordForumPostJson): void => {
		const el = inline_el;
		const focused = !!el?.contains(document.activeElement);
		const { top = 0, bottom = 0 } = el?.getBoundingClientRect() ?? {};
		const in_view = bottom > 0 && top < window.innerHeight;
		replying = null;
		if (focused) focus_post(post.id, in_view);
	};

	/**
	 * Close the inline form once its reply landed, when it's still that
	 * post's form and its text went with the send (the draft then clears it).
	 */
	const landed_inline = (parent_id: Uuid, draft: CordTextDraft) => {
		return (post: CordForumPostJson, text: string): void => {
			if (replying !== parent_id || reply_draft !== draft || draft.text !== text) return;
			close_landed(post);
		};
	};

	/**
	 * A reply whose outcome was unknown turned out to have landed: the form
	 * that still holds what it sent lets it go, the inline one closing
	 * (`close_landed`).
	 */
	const landed_late = (post: CordForumPostJson, text: string): void => {
		if (post.parent_id === opening?.id) {
			foot_draft.landed(text);
			return;
		}
		if (replying !== post.parent_id) return;
		if (reply_draft.text !== text) {
			reply_draft.landed(text);
			return;
		}
		close_landed(post);
	};

	const focus_reply_button = (post_id: Uuid): void => {
		document.querySelector<HTMLElement>(`[data-reply-key="${CSS.escape(post_id)}"]`)?.focus();
	};

	const close_reply = (): void => {
		if (reply_draft.pending) return;
		const post_id = replying;
		replying = null;
		if (post_id) void tick().then(() => focus_reply_button(post_id));
	};

	/**
	 * Focus a post once it's shown, bringing it into view unless `scroll` is
	 * off: whole when it fits, and from its start when it's taller than the
	 * view, where the browser's own scroll to it would land in its middle.
	 */
	const focus_post = (post_id: Uuid, scroll = true): void => {
		void tick().then(() => {
			const el = document.getElementById(`post-${post_id}`);
			if (!el) return;
			el.focus({ preventScroll: true });
			if (!scroll) return;
			const { top, bottom, height } = el.getBoundingClientRect();
			if (top >= 0 && bottom <= window.innerHeight) return;
			el.scrollIntoView({ block: height > window.innerHeight ? 'start' : 'center' });
		});
	};

	/** Put the waiting replies in place, marked, and go to the first. */
	const show_waiting = (): void => {
		const ids = thread_state.show_waiting();
		marks.mark(ids);
		if (ids[0]) focus_post(ids[0]);
	};

	/** The post "{n} unread" last went to, which offers the next. */
	let landed_on: Uuid | null = $state.raw(null);
	let next_el: HTMLElement | undefined = $state.raw();

	/** Go to the next unread post below the view, else to the first. */
	const go_to_unread = (): void => {
		const next = reading?.next_unread((post_id) => {
			const el = document.getElementById(`post-${post_id}`);
			return !!el && el.getBoundingClientRect().top > 0;
		});
		if (!next) return;
		landed_on = next;
		focus_post(next);
	};
	// its button goes with the last unread post: focus on it stays on its post
	$effect.pre(() => {
		if (!reading?.count && next_el && next_el === document.activeElement) {
			next_el.closest('article')?.focus({ preventScroll: true });
		}
	});

	// the form at the foot answers the opening post
	const foot_draft = new CordTextDraft();
</script>

<CordForumBackLink {space} />

{#if thread_state.not_found}
	<h2>thread not found</h2>
	<p>{CORD_FORUM_THREAD_NOT_FOUND_MESSAGE}</p>
{:else if !thread_state.loaded || !thread || !opening}
	{#if thread_state.list.error}
		<Alert status="error">
			<p>Couldn't load the thread: {format_error(thread_state.list.error)}</p>
		</Alert>
		<button type="button" onclick={() => thread_state.fetch()}>try again</button>
	{:else}
		<p class="text_50">loading thread…</p>
	{/if}
{:else}
	<h2>
		{#if thread.title}<bdi>{thread.title}</bdi>{:else}{CORD_FORUM_THREAD_DELETED}{/if}
	</h2>
	{#if reading && read_state}
		{@const error = read_state.marking_thread.error(thread_id)}
		<CordMarkAllRead
			unread={reading.count > 0}
			label="mark all read in {thread.title
				? to_cord_isolated(thread.title)
				: CORD_FORUM_THREAD_DELETED}"
			pending={reading.marking}
			error={error ? `Couldn't mark it all read: ${format_error(error)}` : null}
			onpress={() => void reading.mark_all_read()}
		/>
	{/if}
	<div class="posts">
		{#if reading}
			<div class="unread-layer">
				<CordForumUnreadButton count={reading.count} onpress={go_to_unread} />
			</div>
		{/if}
		{@render post_view(opening, false, null)}
		{#if nodes.length}
			<ul class="replies" aria-label="replies">
				{#each nodes as node (node.post.id)}
					{@render reply_item(node)}
				{/each}
			</ul>
		{/if}
		<CordWaitingToast
			words={to_cord_new_replies_words(thread_state.waiting_count)}
			onpress={show_waiting}
		/>
	</div>
	<CordMessageForm
		draft={foot_draft}
		send={(text) => send_reply(opening.id, text)}
		max={CORD_FORUM_POST_MAX}
		placeholder="write a reply"
		label={reply_label(opening)}
		submit_label="post reply"
		name="reply"
		enter_sends={false}
		rows={4}
		pending_label="posting…"
	/>
	<CordCatchUpNotice
		words={thread_state.catching_up.error
			? `Couldn't load the newest replies: ${format_catch_up_error(thread_state.catching_up.error)}`
			: ''}
	/>
{/if}

<!-- a reply and, nested in its item, its own replies, down to the indent cap -->
{#snippet reply_item(node: CordForumNode)}
	<li>
		{@render post_view(node.post, true, node.names_parent ? node.post.parent_id : null)}
		{#if node.replies.length}
			<ul class="replies">
				{#each node.replies as reply (reply.post.id)}
					{@render reply_item(reply)}
				{/each}
			</ul>
		{/if}
	</li>
{/snippet}

<!-- one post: who wrote it and when, on one line whatever the time comes to, so a tick of
     the clock moves nothing; what it answers where its place doesn't say; its words; and
     for a reply, its reply control and the form it opens -->
{#snippet post_view(post: CordForumPostJson, is_reply: boolean, named_parent_id: Uuid | null)}
	{@const author = author_of(post)}
	{@const parent = named_parent_id ? thread_state.tree.posts.get(named_parent_id) : undefined}
	<!-- a pixel in, since edges that only touch count as intersecting -->
	<article
		id="post-{post.id}"
		class="post"
		tabindex="-1"
		{@attach intersect(() =>
			reading?.is_unread(post)
				? {
						onintersect: ({ intersecting }) => reading.set_in_view(post, intersecting),
						ondisconnect: () => reading.set_in_view(post, false),
						options: { rootMargin: '-1px' }
					}
				: null
		)}
	>
		<div class="row gap_xs text_50 font_size_sm">
			<strong class="ellipsis text_70">
				{#if author.name}<bdi>{author.text}</bdi>{:else}{author.text}{/if}
			</strong>
			<span class="when">
				· <time datetime={post.created_at}>{format_relative_time(post.created_at, now)}</time>
				{#if post.edited_at && !post.deleted_at}· edited{/if}
			</span>
			<CordMark {marks} key={post.id} />
		</div>
		{#if parent}
			{@const parent_author = author_of(parent)}
			<div class="text_50 font_size_sm">
				in reply to
				<a href="#post-{parent.id}">
					{#if parent_author.name}<bdi>{parent_author.text}</bdi>{:else}{parent_author.text}{/if}
				</a>
			</div>
		{/if}
		{#if post.deleted_at}
			<p class="text_50">{tombstone(post.deleted_by_author)}</p>
		{:else}
			<p class="body">{post.body}</p>
		{/if}
		{#if landed_on === post.id && reading?.count}
			<button
				type="button"
				class="next sized_sm"
				bind:this={next_el}
				aria-label="{reading.count} unread, go to the next"
				onclick={go_to_unread}
			>
				{reading.count} unread
			</button>
		{/if}
		{#if is_reply && !post.deleted_at}
			<button
				type="button"
				class="sized_sm plain"
				aria-label={reply_label(post)}
				aria-expanded={replying === post.id}
				aria-disabled={reply_draft.pending || undefined}
				data-reply-key={post.id}
				onclick={() => (replying === post.id ? close_reply() : open_reply(post.id))}
			>
				reply
			</button>
		{/if}
	</article>
	{#if is_reply && replying === post.id}
		<div class="inline-reply" bind:this={inline_el}>
			<CordMessageForm
				draft={reply_draft}
				send={(text) => send_reply(post.id, text, landed_inline(post.id, reply_draft))}
				max={CORD_FORUM_POST_MAX}
				placeholder="write a reply"
				label={reply_label(post)}
				submit_label="post reply"
				name="reply"
				oncancel={reply_draft.pending ? undefined : close_reply}
				autofocus
				enter_sends={false}
				rows={3}
				pending_label="posting…"
			/>
		</div>
	{/if}
{/snippet}

<style>
	/* holds the toast's margins, so its place is a fixed way up from the end */
	.posts {
		position: relative;
		display: flow-root;
	}
	/* over the posts, for the count to stick to the bottom of the view in, and
	   at their end rest in line with the toast's place */
	.unread-layer {
		position: absolute;
		inset: 0 0 var(--space_sm);
		/* over the posts' own layers, under the shell's sidebar and its toggle */
		z-index: 1;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		pointer-events: none;
	}
	.posts:has(:global(form:focus-within), .next:focus) > .unread-layer {
		visibility: hidden;
	}
	.replies {
		list-style: none;
		margin: 0;
		padding-left: var(--space_lg);
		border-left: var(--border_width) solid var(--border_color);
	}
	.replies > li {
		margin: 0;
		padding-top: var(--space_sm);
	}
	/* positioned and isolated for `CordMark`'s tint */
	.post {
		position: relative;
		isolation: isolate;
		outline-offset: var(--space_xs);
		/* room above its focus ring when it's brought to the top of the view */
		scroll-margin-top: var(--space_md);
	}
	/* in its post's corner, over nothing until focus reaches it */
	.next {
		position: absolute;
		right: 0;
		bottom: 0;
	}
	.next:not(:focus) {
		clip-path: inset(50%);
	}
	.post > p {
		margin-bottom: var(--space_xs);
	}
	.when {
		flex-shrink: 0;
		white-space: nowrap;
	}
	.body {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.inline-reply {
		padding: var(--space_xs) 0 var(--space_sm);
	}
</style>
