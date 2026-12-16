<script lang="ts">
	/**
	 * A cord's waiting page: what waits for approval. Anyone in the cord
	 * reaches it, and it shows each only what they may read, from the
	 * layout's `CordHoldsState`, read again as the page opens and kept live
	 * from then.
	 *
	 * The cord's owners and stewards see every post the cord's members wrote
	 * that waits, grouped by space in the spaces' order, each with its author,
	 * what it is ("a reply", "an edit of a post"), where ("in …", the thread's
	 * title, linking to the thread, or the space), when, and its words and
	 * files, with approve and decline (`CordHeldPost`). Beside each is what it's
	 * about, read apart from it (`CordHoldContexts`): a held edit's words as
	 * they stand and as they'd be, a held reply's parent quoted short. A
	 * decision that meets words changed since reads them again and says so.
	 * Anyone's own posts waiting show in their own section, with their author's
	 * controls, as they do in their spaces; a held edit of a message with files
	 * may be blanked there, as in chat, once what it's about is read. Below
	 * what waits, "Not approved" holds what was declined and is still kept: a
	 * decider's of others' posts, approve still on each, and the viewer's own.
	 * The tab's count stays what waits. A hold whose space is gone, or whose
	 * author has left, isn't shown, as the server drops it.
	 *
	 * What a hold is about is read for what's shown, in one batch, as the page
	 * opens, as a hold is first heard of, and on each new subscription; a
	 * kind's push about a post or thread some context shows reads that context
	 * again, so words taken down don't stay up here.
	 *
	 * The page keeps its posts' open edits (`CordHoldEditDrafts`), since a
	 * post moves between sections as it's declined or sent again: one being
	 * edited reopens in its new place with what was typed. An edit whose post
	 * stops waiting before it's saved (approved as it stood, withdrawn
	 * elsewhere) closes, and what was typed, if changed, title and words, is
	 * kept below to copy before leaving; one its author withdraws or dismisses
	 * here goes quietly.
	 *
	 * @module
	 */

	import { resolve } from '$app/paths';
	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import { format_relative_time } from '@fuzdev/fuz_app/ui/ui_format.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordHoldJson, CordKnownSpace } from '#lib/cord_action_specs.ts';
	import { cord_rpc_context } from '#lib/ui/rpc.ts';
	import { cord_page_state_context } from '#lib/ui/cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from '#lib/ui/cord_spaces_state.svelte.ts';
	import { cord_holds_state_context } from '#lib/ui/cord_holds_state.svelte.ts';
	import { CordHoldContexts } from '#lib/ui/cord_hold_contexts.svelte.ts';
	import { CordHoldEditDrafts } from '#lib/ui/cord_hold_edit_drafts.svelte.ts';
	import { cord_subscriptions_state_context } from '#lib/ui/cord_subscriptions_state.svelte.ts';
	import {
		CORD_HOLDS_NOT_APPROVED_HEADING,
		type CordHoldGroup,
		to_cord_hold_edit_rules,
		to_cord_hold_noun,
		to_cord_hold_sections,
		to_cord_hold_target,
		to_cord_hold_what,
		to_cord_holds_known
	} from '#lib/ui/cord_holds.ts';
	import { to_cord_actor_label, to_cord_isolated } from '#lib/ui/cord_names.ts';
	import { use_format_cord_error } from '#lib/ui/cord_errors.ts';
	import CordHeldPost from '#lib/ui/CordHeldPost.svelte';

	const format_error = use_format_cord_error();

	/** How often the relative times catch up, in milliseconds. */
	const NOW_INTERVAL = 30_000;

	// the layout mounts this page only for a loaded cord and the viewer's role in it
	const cord_page = cord_page_state_context.get();
	const spaces_state = cord_spaces_state_context.get();
	const { api } = cord_rpc_context.get();
	// none in a build with neither chat nor the forum
	const holds = cord_holds_state_context.get_maybe();

	const cord_id = $derived(cord_page.cord?.id);
	// opening the page reads the holds again, and the members, who name them
	$effect(() => {
		if (!cord_id) return;
		void holds?.fetch(cord_id);
		void cord_page.fetch_members(cord_id);
	});

	const subscriptions = cord_subscriptions_state_context.get_maybe();
	const contexts = $derived(cord_id && holds ? new CordHoldContexts({ api, cord_id }) : null);
	$effect(() => {
		const current = contexts;
		return () => current?.dispose();
	});

	const spaces: ReadonlyArray<CordKnownSpace> = $derived(
		(cord_id && spaces_state.loaded_spaces(cord_id)) || []
	);
	const known: Array<CordHoldJson> = $derived(
		holds && cord_id && holds.loaded_cord_id === cord_id
			? to_cord_holds_known(
					holds.open,
					new Set(spaces.map((s) => s.id)),
					cord_page.members_loaded
						? (actor_id) => !!cord_page.members_state.get_member(actor_id)
						: null
				)
			: []
	);
	const self = $derived(cord_page.self_actor_id);
	const sections = $derived(to_cord_hold_sections(known, self, cord_page.can_manage, spaces));
	/** Every hold the page shows, in its sections. */
	const shown = $derived(
		[...sections.others, ...sections.own, ...sections.not_approved].flatMap((g) => g.holds)
	);

	// the open edits, the cord's alone; an edit goes once its hold is no
	// longer open: approved, withdrawn, or missing from a later read
	const drafts = $derived(cord_id ? new CordHoldEditDrafts() : null);
	$effect(() => {
		if (!loaded || !holds) return;
		drafts?.keep_only(new Set(holds.open.map((h) => h.id)));
	});

	// what's shown is read for what it's about, as it's first shown
	$effect(() => contexts?.ensure(shown));
	// a new subscription reads it all again, since a push may have been missed
	$effect(() => {
		if (cord_id) contexts?.set_subscribed(subscriptions?.subscribed_since(cord_id) ?? null);
	});
	// a post or thread some context shows changed: that context is read again
	$effect(() => {
		const current = contexts;
		if (!current || !subscriptions) return;
		const stops = [
			subscriptions.listen_all_spaces('cord_chat_event', (params) => {
				if (params.cord_id === current.cord_id) current.note_post(params.message.id);
			}),
			subscriptions.listen_all_spaces('cord_forum_event', (params) => {
				if (params.cord_id !== current.cord_id) return;
				current.note_post(params.post?.id ?? null, params.thread);
			})
		];
		return () => {
			for (const stop of stops) stop();
		};
	});

	$effect(() => {
		if (!cord_id) return;
		const actors: Array<Uuid | null> = known.map((h) => h.author_id);
		for (const hold of shown) {
			const answers = contexts?.context(hold.id)?.answers;
			if (answers) actors.push(answers.author_id);
		}
		cord_page.ensure_actors(cord_id, actors);
	});

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	/** When a hold was written, short, for its controls' names. */
	const to_short_time = (created_at: string): string =>
		new Date(created_at).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});

	/** What a hold's controls act on: "your waiting reply from …", or its author's. */
	const target = (hold: CordHoldJson, space: CordKnownSpace): string =>
		to_cord_hold_target(
			hold.author_id === self
				? 'your'
				: `${to_cord_actor_label(cord_page.actor_name(hold.author_id))}'s`,
			to_cord_hold_noun(hold, space.kind),
			hold.state,
			to_short_time(hold.created_at)
		);

	const space_href = (space: CordKnownSpace): string =>
		resolve('/c/[cord_id]/s/[space_id]', { cord_id: space.cord_id, space_id: space.id });

	const thread_href = (space: CordKnownSpace, thread_id: Uuid): string =>
		resolve('/c/[cord_id]/s/[space_id]/t/[thread_id]', {
			cord_id: space.cord_id,
			space_id: space.id,
			thread_id
		});

	const loaded = $derived(!!holds && !!cord_id && holds.loaded_cord_id === cord_id);
</script>

<svelte:head>
	<title>{cord_page.cord ? `waiting - ${cord_page.cord.name} - Cord` : 'waiting - Cord'}</title>
</svelte:head>

<h2>Waiting for approval</h2>

{#if !holds}
	<p class="text_50">Nothing is waiting.</p>
{:else if !loaded}
	{#if holds.list.error}
		<Alert status="error">
			<p>Couldn't load what's waiting: {format_error(holds.list.error)}</p>
		</Alert>
		<button type="button" onclick={() => cord_id && holds.fetch(cord_id)}>try again</button>
	{:else}
		<p class="text_50">loading…</p>
	{/if}
{:else}
	{#if !sections.others.length && !sections.own.length}
		<p class="text_50">Nothing is waiting.</p>
	{/if}
	{#each sections.others as group (group.space.id)}
		<section aria-label="waiting in {to_cord_isolated(group.space.name)}">
			<h3><a href={space_href(group.space)}><bdi>{group.space.name}</bdi></a></h3>
			{@render held_list(group)}
		</section>
	{/each}
	{#if sections.own.length}
		<section aria-labelledby="own-heading">
			<h3 id="own-heading">Your posts waiting</h3>
			{#each sections.own as group (group.space.id)}
				<h4><a href={space_href(group.space)}><bdi>{group.space.name}</bdi></a></h4>
				{@render held_list(group)}
			{/each}
		</section>
	{/if}
	{#if sections.not_approved.length}
		<section aria-labelledby="not-approved-heading">
			<h3 id="not-approved-heading">{CORD_HOLDS_NOT_APPROVED_HEADING}</h3>
			{#each sections.not_approved as group (group.space.id)}
				<h4><a href={space_href(group.space)}><bdi>{group.space.name}</bdi></a></h4>
				{@render held_list(group)}
			{/each}
		</section>
	{/if}
{/if}
{#if drafts?.unsent.length}
	<section class="kept" aria-label="what you were writing">
		<p class="text_50 font_size_sm">
			An edit you were writing wasn't saved, since its post isn't waiting anymore. What you typed is
			kept below, to copy before you leave this page.
		</p>
		{#each drafts.unsent as unsent, i (i)}
			{@const of = drafts.unsent.length > 1 ? `, ${i + 1} of ${drafts.unsent.length}` : ''}
			{#if unsent.title !== null}
				<input
					type="text"
					readonly
					value={unsent.title}
					aria-label="the title you were writing{of}"
				/>
			{/if}
			<textarea readonly rows="4" aria-label="what you were writing{of}">{unsent.body}</textarea>
		{/each}
	</section>
{/if}
{#if holds?.catching_up.error}
	<p class="text_50 font_size_sm" role="status">
		Couldn't load the latest: {format_error(holds.catching_up.error)}
	</p>
{/if}

<!-- a space's held posts: a decider's controls on others', the author's on their own -->
{#snippet held_list(group: CordHoldGroup)}
	<ul class="unstyled column gap_md">
		{#each group.holds as hold (hold.id)}
			{@const context = contexts?.context(hold.id)}
			{@const own = hold.author_id === self}
			{@const rules = to_cord_hold_edit_rules(hold, group.space.kind, context?.replaces)}
			<li>
				<CordHeldPost
					{hold}
					target={target(hold, group.space)}
					decider={!own}
					max={rules.max}
					allow_blank={rules.allow_blank}
					title={own ? rules.title : undefined}
					{context}
					context_failed={contexts?.failed(hold.id) ?? false}
					onretry={() => contexts?.retry()}
					name_of={(actor_id) => cord_page.actor_name(actor_id)}
					drafts={drafts ?? undefined}
				>
					{#snippet head()}
						{@render about(hold, group.space)}
					{/snippet}
				</CordHeldPost>
			</li>
		{/each}
	</ul>
{/snippet}

<!-- whose a hold is, what it is, where, and when -->
{#snippet about(hold: CordHoldJson, space: CordKnownSpace)}
	{@const author = cord_page.actor_name(hold.author_id)}
	{@const thread_title = hold.thread_id ? contexts?.context(hold.id)?.thread_title : undefined}
	<div class="text_50 font_size_sm">
		<strong class="text_70">
			{#if hold.author_id === self}
				you
			{:else if author.name}
				<bdi>{author.text}</bdi>
			{:else}
				{author.text}
			{/if}
		</strong>
		· {to_cord_hold_what(hold, space.kind)}
		{#if hold.thread_id}
			in
			<a href={thread_href(space, hold.thread_id)}>
				{#if thread_title}<bdi>{thread_title}</bdi>{:else}a thread{/if}
			</a>
		{/if}
		· <time datetime={hold.created_at}>{format_relative_time(hold.created_at, now)}</time>
	</div>
{/snippet}
