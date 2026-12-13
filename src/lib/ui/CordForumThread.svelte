<script lang="ts">
	/**
	 * A forum thread's page, below the cord's tabs: a link back to its space,
	 * the thread's title, the opening post, and the replies as a tree. It
	 * builds the thread's `CordForumThreadState`, so the route keys it by the
	 * space and the thread, and shows nothing of the thread until every page
	 * of its posts has loaded. A thread the space doesn't hold, or a malformed
	 * id, shows a quiet not-found view with the way back.
	 *
	 * The replies are nested lists (`ul` in `li`) by what each answers, in the
	 * order they were written, rendered through one recursive snippet; each
	 * post is an `article` with the id `post-<id>`, named by its author (from
	 * the cord's member list, which opening the thread refreshes; "you" for
	 * your own; the log's stand-ins for anyone it can't name) and when it was
	 * written. Indentation grows to `CORD_FORUM_INDENT_MAX` levels, or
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
	 * closes its form, and takes focus to the new post, when the form is
	 * still that post's and its text went with the send. Escape or "cancel"
	 * closes the form, focus going back to its "reply" button, except while
	 * a send is on its way, when neither does anything and no other post's
	 * form opens, so its outcome and its words aren't lost. The back link
	 * keeps the thread list's order (`?order=new`). The page doesn't hear the
	 * server's pushes (`cord_forum_event`) yet: when it comes back into view,
	 * the thread reads what was written since.
	 *
	 * @module
	 */

	import { tick } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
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
	import { CordForumThreadState } from './cord_forum_thread_state.svelte.ts';
	import {
		CORD_FORUM_INDENT_MAX,
		CORD_FORUM_INDENT_MAX_NARROW,
		to_cord_forum_nodes,
		type CordForumNode
	} from './cord_forum_tree.ts';
	import { to_cord_actor_label, type CordActorName } from './cord_reactions.ts';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import { CORD_FORUM_THREAD_NOT_FOUND_MESSAGE, use_format_cord_error } from './cord_errors.ts';
	import CordMessageForm from './CordMessageForm.svelte';

	const format_error = use_format_cord_error();

	const {
		space,
		thread_id,
		onfound
	}: {
		/** The forum space; the route keys this component by it and the thread. */
		space: CordKnownSpace;
		/** The thread, `undefined` for a malformed id, which names none. */
		thread_id: Uuid | undefined;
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
	const get_sidebar = sidebar_state_context.get_maybe();

	const thread_state = new CordForumThreadState({
		api,
		// the space is gone or closed to the reader: the cord's spaces load
		// again, and the page shows it as not found
		on_space_gone: (cord_id) => void spaces_state.reload(cord_id)
	});
	$effect(() => () => thread_state.reset());

	const cord_id = $derived(space.cord_id);
	const space_id = $derived(space.id);
	$effect(() => {
		if (thread_id) void thread_state.fetch(cord_id, space_id, thread_id);
	});
	const not_found = $derived(!thread_id || thread_state.not_found);
	$effect(() => {
		onfound?.(not_found ? null : (thread_state.thread ?? undefined));
	});
	$effect(() => {
		thread_state.set_visible(visibility?.visible ?? false);
	});
	// the member list names the authors
	$effect(() => {
		void cord_page.fetch_members(cord_id);
	});

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	const space_href = $derived(resolve('/c/[cord_id]/s/[space_id]', { cord_id, space_id }));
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

	const open_reply = (post_id: Uuid): void => {
		// a send on its way keeps its form, so its outcome isn't lost
		if (replying === post_id || reply_draft.pending) return;
		replying = post_id;
		reply_draft = new CordTextDraft();
	};

	/**
	 * Close the inline form once its reply landed, when it's still that
	 * post's form and its text went with the send (the draft then clears
	 * it), and take focus to the new post.
	 */
	const landed_inline = (parent_id: Uuid, draft: CordTextDraft) => {
		return (post: CordForumPostJson, text: string): void => {
			if (replying !== parent_id || reply_draft !== draft || draft.text !== text) return;
			replying = null;
			focus_post(post.id);
		};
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

	const focus_post = (post_id: Uuid): void => {
		void tick().then(() => document.getElementById(`post-${post_id}`)?.focus());
	};

	// the form at the foot answers the opening post
	const foot_draft = new CordTextDraft();

	// the thread list's order, which the back link keeps
	const back_href = $derived(
		page.url.searchParams.get('order') === 'new' ? `${space_href}?order=new` : space_href
	);
</script>

<p><a href={back_href}>back to <bdi>{space.name}</bdi></a></p>

{#if not_found}
	<h2>thread not found</h2>
	<p>{CORD_FORUM_THREAD_NOT_FOUND_MESSAGE}</p>
{:else if !thread_state.loaded || !thread || !opening}
	{#if thread_state.list.error}
		<Alert status="error">
			<p>Couldn't load the thread: {format_error(thread_state.list.error)}</p>
		</Alert>
		<button
			type="button"
			onclick={() => thread_id && thread_state.fetch(cord_id, space_id, thread_id)}
		>
			try again
		</button>
	{:else}
		<p class="text_50">loading thread…</p>
	{/if}
{:else}
	<h2><bdi>{thread.title}</bdi></h2>
	{@render post_view(opening, false, null)}
	{#if nodes.length}
		<ul class="replies" aria-label="replies">
			{#each nodes as node (node.post.id)}
				{@render reply_item(node)}
			{/each}
		</ul>
	{/if}
	{#if thread_state.catching_up.error}
		<p class="color_c_50 font_size_sm" role="alert">
			Couldn't load the newest replies: {format_error(thread_state.catching_up.error)}
		</p>
	{/if}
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

<!-- one post: who wrote it and when, what it answers where its place doesn't say, its
     words, and for a reply, its reply control and the form it opens -->
{#snippet post_view(post: CordForumPostJson, is_reply: boolean, named_parent_id: Uuid | null)}
	{@const author = author_of(post)}
	{@const parent = named_parent_id ? thread_state.tree.posts.get(named_parent_id) : undefined}
	<article id="post-{post.id}" class="post" tabindex="-1">
		<div class="text_50 font_size_sm">
			<strong class="text_70">
				{#if author.name}<bdi>{author.text}</bdi>{:else}{author.text}{/if}
			</strong>
			· <time datetime={post.created_at}>{format_relative_time(post.created_at, now)}</time>
			{#if post.edited_at && !post.deleted_at}· edited{/if}
			{#if parent}
				{@const parent_author = author_of(parent)}
				· in reply to
				<a href="#post-{parent.id}">
					{#if parent_author.name}<bdi>{parent_author.text}</bdi>{:else}{parent_author.text}{/if}
				</a>
			{/if}
		</div>
		{#if post.deleted_at}
			<p class="text_50">{tombstone(post.deleted_by_author)}</p>
		{:else}
			<p class="body">{post.body}</p>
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
		<div class="inline-reply">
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
	.post {
		outline-offset: var(--space_xs);
	}
	.post > p {
		margin-bottom: var(--space_xs);
	}
	.body {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.inline-reply {
		padding: var(--space_xs) 0 var(--space_sm);
	}
</style>
