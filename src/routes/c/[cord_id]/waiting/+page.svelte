<script lang="ts">
	/**
	 * A cord's waiting page: what waits for approval. Anyone in the cord
	 * reaches it, and it shows each only what they may read, from the
	 * layout's `CordHoldsState`, read again as the page opens and kept live
	 * from then.
	 *
	 * The cord's owners and stewards see every post the cord's members wrote
	 * that waits, or wasn't approved and is still kept, grouped by space in
	 * the spaces' order, each with its author, what it is ("a reply", "an edit
	 * of a post"), where ("in …", the thread's title, read for it,
	 * `CordHoldThreads`, linking to the thread, or the space), when, and its
	 * words and files, with approve and decline (`CordHeldPost`). A decision
	 * that meets words changed since reads them again and says so. Anyone's
	 * own posts waiting show in their own section, with their author's
	 * controls, as they do in their spaces. A hold whose space is gone, or
	 * whose author has left, isn't shown, as the server drops it.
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
	import { CordHoldThreads } from '#lib/ui/cord_hold_threads.svelte.ts';
	import {
		to_cord_hold_edit_rules,
		to_cord_hold_groups,
		to_cord_hold_noun,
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

	const thread_titles = $derived(cord_id ? new CordHoldThreads({ api, cord_id }) : null);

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
	const own = $derived(
		to_cord_hold_groups(
			known.filter((h) => h.author_id === self),
			spaces
		)
	);
	const others = $derived(
		cord_page.can_manage
			? to_cord_hold_groups(
					known.filter((h) => h.author_id !== self),
					spaces
				)
			: []
	);

	$effect(
		() => cord_id && cord_page.ensure_actors(cord_id, new Set(known.map((h) => h.author_id)))
	);
	$effect(() => {
		for (const hold of known) {
			if (hold.thread_id) thread_titles?.ensure(hold.space_id, hold.thread_id);
		}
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
{:else if !own.length && !others.length}
	<p class="text_50">Nothing is waiting.</p>
{:else}
	{#if others.length}
		{#each others as group (group.space.id)}
			<section aria-label="waiting in {to_cord_isolated(group.space.name)}">
				<h3><a href={space_href(group.space)}><bdi>{group.space.name}</bdi></a></h3>
				<ul class="unstyled column gap_md">
					{#each group.holds as hold (hold.id)}
						{@const rules = to_cord_hold_edit_rules(hold, group.space.kind)}
						<li>
							<CordHeldPost
								{hold}
								target={target(hold, group.space)}
								decider
								max={rules.max}
								allow_blank={rules.allow_blank}
							>
								{#snippet head()}
									{@render about(hold, group.space)}
								{/snippet}
							</CordHeldPost>
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}
	{#if own.length}
		<section aria-labelledby="own-heading">
			<h3 id="own-heading">Your posts waiting</h3>
			{#each own as group (group.space.id)}
				<h4><a href={space_href(group.space)}><bdi>{group.space.name}</bdi></a></h4>
				<ul class="unstyled column gap_md">
					{#each group.holds as hold (hold.id)}
						{@const rules = to_cord_hold_edit_rules(hold, group.space.kind)}
						<li>
							<CordHeldPost
								{hold}
								target={target(hold, group.space)}
								max={rules.max}
								allow_blank={rules.allow_blank}
								title={rules.title}
							>
								{#snippet head()}
									{@render about(hold, group.space)}
								{/snippet}
							</CordHeldPost>
						</li>
					{/each}
				</ul>
			{/each}
		</section>
	{/if}
{/if}
{#if holds?.catching_up.error}
	<p class="text_50 font_size_sm" role="status">
		Couldn't load the latest: {format_error(holds.catching_up.error)}
	</p>
{/if}

<!-- whose a hold is, what it is, where, and when -->
{#snippet about(hold: CordHoldJson, space: CordKnownSpace)}
	{@const author = cord_page.actor_name(hold.author_id)}
	{@const thread_title = hold.thread_id ? thread_titles?.title(hold.thread_id) : undefined}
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
