<script lang="ts">
	/**
	 * A post waiting for approval, or one that wasn't approved, shown outside
	 * a log: a forum's held thread, a held reply under its parent, a held edit
	 * beside the words it would replace (a chat message's and a forum post's),
	 * and each on the cord's "waiting" page. A rule down its side and its mark
	 * in words ("waiting for approval", "not approved") set it apart from
	 * what's written, so it's never told by colour alone; then its title, its
	 * words, and a new chat message's files, read where held files are.
	 *
	 * For its author it offers `CordHoldControls`' edit and withdraw (or
	 * dismiss), and one not approved says who sees it and how long it's
	 * kept. An edit opens a form in the words' place, prefilled, saving
	 * through `CordHoldsState.update`: a body's alone (`CordMessageForm`), or,
	 * where the post carries a title (`title`, a held thread's or an opening
	 * post's edit), a title and a body (`CordForumThreadForm`), which sends the
	 * title only when it changed from what the form opened with, so a held
	 * edit with no title of its own keeps the thread's. As the edit closes,
	 * focus that was in it goes back to its edit button; a held edit changed
	 * back to its post's own words is withdrawn instead, and focus moves on as
	 * a withdrawal's does (`plan_cord_hold_focus`). For a decider it
	 * offers approve and decline, with `head` above it naming whose it is and
	 * what.
	 *
	 * @module
	 */

	import { tick, type Snippet } from 'svelte';

	import type { CordHoldJson } from '../cord_action_specs.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import {
		CORD_HOLD_REFUSED_NOTE,
		CORD_HOLD_REFUSED_NOTE_DECIDER,
		to_cord_hold_mark
	} from './cord_holds.ts';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import { plan_cord_hold_focus, use_cord_edit_focus } from './cord_message_focus.svelte.ts';
	import { CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS, use_format_cord_error } from './cord_errors.ts';
	import CordHoldControls from './CordHoldControls.svelte';
	import CordMessageForm from './CordMessageForm.svelte';
	import CordForumThreadForm from './CordForumThreadForm.svelte';
	import CordMessageAttachments from './CordMessageAttachments.svelte';

	const format_error = use_format_cord_error();
	const format_decide_error = use_format_cord_error(CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS);

	const {
		hold,
		target,
		decider = false,
		max,
		allow_blank = false,
		title,
		head
	}: {
		hold: CordHoldJson;
		/** What its controls act on, as their names say it ("your waiting reply from …"). */
		target: string;
		/** Whether the viewer decides it; else they wrote it. */
		decider?: boolean;
		/** The kind's longest post, for the edit. */
		max: number;
		/** Whether its words may be blank, as a chat message's that carries files. */
		allow_blank?: boolean;
		/**
		 * The title its edit opens with, for a post that carries one; absent,
		 * the edit is the body's alone.
		 */
		title?: string;
		/** Above it: whose it is and what, on the waiting page. */
		head?: Snippet;
	} = $props();

	const holds = cord_holds_state_context.get();

	let edit_draft: CordTextDraft | null = $state.raw(null);
	let editor_el: HTMLElement | undefined = $state.raw();
	const editing = $derived(!!edit_draft && hold.state !== 'approved');

	const start_edit = (): void => {
		edit_draft = new CordTextDraft({ keep: true, text: hold.body });
	};
	const close_edit = (): void => {
		edit_draft = null;
	};
	use_cord_edit_focus({
		get_editing: () => (editing ? hold.id : null),
		get_form: () => editor_el,
		fallback: () => undefined
	});

	/**
	 * Save the edit, closing it once it lands. An edit back to its post's own
	 * words is withdrawn, the held post going with it, so focus moves on as a
	 * withdrawal's does.
	 */
	const save = (text: string, new_title?: string): CordTextSent => {
		const focus = editor_el ? plan_cord_hold_focus(editor_el, true) : null;
		// read now: once withdrawn, the post may be gone, and its props with it
		const hold_id = hold.id;
		const sent = holds.update(hold_id, text, {
			max,
			allow_blank,
			// only a title changed from what the form opened with is sent
			title: new_title !== undefined && new_title !== title ? new_title : undefined
		});
		if (!sent.ok) return sent;
		return {
			...sent,
			settled: sent.settled.then((settled) => {
				if (!settled.ok) return settled;
				close_edit();
				if (holds.get(hold_id)?.state === 'withdrawn') void tick().then(() => focus?.());
				return settled;
			})
		};
	};

	const action_error = $derived(
		format_error(holds.hold_withdraw.error(hold.id)) ||
			format_decide_error(holds.hold_approve.error(hold.id)) ||
			format_decide_error(holds.hold_refuse.error(hold.id))
	);
</script>

<div class="held" data-hold-id={hold.id}>
	{@render head?.()}
	<div class="row flex-wrap:wrap gap_xs">
		<span class="text_50 font_size_sm">{to_cord_hold_mark(hold.state)}</span>
		<span class="row gap_xs">
			<CordHoldControls {hold} {target} {decider} onedit={decider ? undefined : start_edit} />
		</span>
	</div>
	{#if editing && edit_draft}
		<div class="editor" bind:this={editor_el}>
			{#if title !== undefined}
				<CordForumThreadForm
					send={(new_title, text) => save(text, new_title)}
					{title}
					body={hold.body}
					draft={edit_draft}
					label="edit {target}"
					submit_label="save"
					pending_label="saving…"
					oncancel={close_edit}
					autofocus
				/>
			{:else}
				<CordMessageForm
					draft={edit_draft}
					send={(text) => save(text)}
					{max}
					placeholder="your words"
					label="edit {target}"
					submit_label="save"
					name="edit"
					oncancel={close_edit}
					autofocus
					enter_sends={false}
					rows={3}
				/>
			{/if}
		</div>
	{:else}
		<div>
			{#if hold.title}<p class="mb_xs"><strong dir="auto">{hold.title}</strong></p>{/if}
			{#if hold.body !== ''}<p class="body mb_xs" dir="auto">{hold.body}</p>{/if}
		</div>
		{#if hold.attachments.length}
			<CordMessageAttachments
				attachments={hold.attachments}
				cord_id={hold.cord_id}
				space_id={hold.space_id}
				message_id={hold.id}
				held
				message_label={target}
			/>
		{/if}
	{/if}
	{#if hold.state === 'refused'}
		<p class="text_50 font_size_sm mb_xs">
			{decider ? CORD_HOLD_REFUSED_NOTE_DECIDER : CORD_HOLD_REFUSED_NOTE}
		</p>
	{/if}
	{#if action_error}
		<p class="color_c_50 font_size_sm mt_xs mb_0" role="alert">{action_error}</p>
	{/if}
</div>

<style>
	/* a rule down its side, a shape, sets it apart from what's written */
	.held {
		border-left: var(--border_width_3) dashed var(--ink_30);
		padding-left: var(--space_sm);
		margin-block: var(--space_xs);
		overflow-wrap: anywhere;
	}
	/* a post of many lines scrolls in place rather than filling the page */
	.body {
		max-height: 20lh;
		overflow-y: auto;
		white-space: pre-wrap;
	}
	.editor {
		padding: var(--space_xs) 0 var(--space_sm);
	}
</style>
