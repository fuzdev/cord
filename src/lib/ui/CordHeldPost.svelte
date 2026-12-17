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
	 * On the waiting page it shows what the post is about (`context`, read
	 * apart from it): a held edit's words as they stand, then the words it
	 * would put in their place, each labelled ("as it stands", "with the
	 * edit"), the title in both when it changes one, and no diff; a held
	 * reply's parent, "answering {name}" and a short quote of its words
	 * (`to_cord_hold_quote`), or "answering a deleted post". A context that
	 * didn't load leaves the post decidable, with a quiet line saying so and
	 * a way to try again (`context_failed`, `onretry`).
	 *
	 * The waiting page keeps its posts' open edits itself (`drafts`, a
	 * `CordHoldEditDrafts`), since a post moves between its sections as it's
	 * declined or sent again, each move a new component: mounted with an
	 * edit kept, it reopens the form with what was typed, title and all, and
	 * focuses the field focus was in only if it was in the form as the old
	 * one went, its selection too. An edit that closes in its new place sends
	 * focus that fell to the page's body to its edit button, as one closing
	 * in place does. A save's outcome, and the author's withdrawal or
	 * dismissal pressed here, are the page's to hear (`CordHoldEditDrafts`).
	 * Without `drafts` (chat's log, a forum), the edit is the component's own.
	 *
	 * @module
	 */

	import { tick, untrack, type Snippet } from 'svelte';

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordHoldContextJson, CordHoldJson } from '../cord_action_specs.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import {
		CORD_HOLD_ANSWERS_DELETED,
		CORD_HOLD_AS_IT_STANDS,
		CORD_HOLD_CONTEXT_FAILED,
		CORD_HOLD_NO_WORDS,
		CORD_HOLD_REFUSED_NOTE,
		CORD_HOLD_REFUSED_NOTE_DECIDER,
		CORD_HOLD_WITH_THE_EDIT,
		cord_hold_edit_changes_title,
		to_cord_hold_mark,
		to_cord_hold_quote
	} from './cord_holds.ts';
	import type { CordActorName } from './cord_names.ts';
	import type { CordHoldEditDrafts, CordHoldEditFocus } from './cord_hold_edit_drafts.svelte.ts';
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
		head,
		context,
		context_failed = false,
		onretry,
		name_of,
		drafts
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
		/** What it's about, on the waiting page, once read: `null` for nothing written. */
		context?: CordHoldContextJson | null;
		/** Whether reading what it's about failed, with nothing read before. */
		context_failed?: boolean;
		/** Read what it's about again, after a failure. */
		onretry?: () => void;
		/** The name of an actor whose post it answers. */
		name_of?: (actor_id: Uuid | null) => CordActorName;
		/** The page's open edits, kept across the post moving; absent, the edit is this component's. */
		drafts?: CordHoldEditDrafts;
	} = $props();

	const replaces = $derived(hold.act === 'edit' ? (context?.replaces ?? null) : null);
	const answers = $derived(context?.answers ?? null);
	const changes_title = $derived(!!replaces && cord_hold_edit_changes_title(hold, replaces));
	const answered = $derived(answers && name_of ? name_of(answers.author_id) : null);

	const holds = cord_holds_state_context.get();

	let own_draft: CordTextDraft | null = $state.raw(null);
	const kept = $derived(drafts?.get(hold.id));
	const edit_draft: CordTextDraft | null = $derived(drafts ? (kept?.draft ?? null) : own_draft);
	let editor_el: HTMLElement | undefined = $state.raw();
	const editing = $derived(!!edit_draft && hold.state !== 'approved');
	/** Whether the edit opened here, not kept from where the post was, so it takes focus. */
	let opened_here = $state.raw(false);

	const start_edit = (): void => {
		opened_here = true;
		if (drafts) drafts.open(hold.id, hold.body, title);
		else own_draft = new CordTextDraft({ keep: true, text: hold.body });
	};
	/** Close the edit, from this component or one gone since: the page's, by the hold. */
	const to_close_edit = (): ((hold_id: Uuid) => void) => {
		const page_drafts = drafts;
		return (hold_id) => {
			if (page_drafts) page_drafts.close(hold_id);
			else own_draft = null;
		};
	};
	const close_edit = (): void => to_close_edit()(hold.id);

	/** Where focus is in the form, kept by the page as it moves: a field's name and selection. */
	const focus_of = (el: Element | null): CordHoldEditFocus | null => {
		if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || !el.name) {
			return null;
		}
		return { field: el.name, start: el.selectionStart, end: el.selectionEnd };
	};
	const note_focus = (): void => {
		if (kept && editor_el?.contains(document.activeElement)) {
			kept.focus = focus_of(document.activeElement);
		}
	};
	const note_blur = (): void => {
		const entry = kept;
		const el = editor_el;
		// a form taken away as its post moves keeps where focus was
		queueMicrotask(() => {
			if (entry && el?.isConnected && !el.contains(document.activeElement)) entry.focus = null;
		});
	};
	// mounted with an edit kept from where the post was: focus goes back to its
	// field only if focus was in the form, and is nowhere else now
	$effect(() => {
		const el = editor_el;
		if (!el || opened_here) return;
		const focus = untrack(() => kept?.focus);
		const active = document.activeElement;
		if (!focus || (active && active !== document.body && active.isConnected)) return;
		const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(
			`[name="${CSS.escape(focus.field)}"]`
		);
		if (!field) return;
		field.focus();
		if (focus.start !== null) field.setSelectionRange(focus.start, focus.end ?? focus.start);
	});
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
		// read now: once withdrawn or moved, the post may be gone, and its props with it
		const hold_id = hold.id;
		const close = to_close_edit();
		const sent = holds.update(hold_id, text, {
			max,
			allow_blank,
			// only a title changed from what the form opened with is sent
			title: new_title !== undefined && new_title !== title ? new_title : undefined
		});
		const page_drafts = drafts;
		if (!sent.ok) return sent;
		return {
			...sent,
			settled: sent.settled.then((settled) => {
				if (!settled.ok) {
					// the page keeps what was typed if its hold went meanwhile
					page_drafts?.settle(hold_id, 'failed');
					return settled;
				}
				if (page_drafts) page_drafts.settle(hold_id, settled.gone ? 'gone' : 'landed');
				else close(hold_id);
				if (holds.get(hold_id)?.state === 'withdrawn') void tick().then(() => focus?.());
				return settled;
			})
		};
	};

	/** The author's withdrawal or dismissal sent here takes the page's edit with it, quietly, once it goes. */
	const on_withdraw = (went: Promise<boolean>): void => {
		const entry = kept;
		const hold_id = hold.id;
		const page_drafts = drafts;
		if (!entry || !page_drafts) return;
		// before what it changes lands, which may drop the hold before this answers
		entry.withdrawing = true;
		void went.then((ok) => {
			if (ok) page_drafts.close(hold_id);
			else entry.withdrawing = false;
		});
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
			<CordHoldControls
				{hold}
				{target}
				{decider}
				onedit={decider ? undefined : start_edit}
				onwithdraw={drafts ? on_withdraw : undefined}
			/>
		</span>
	</div>
	{#if editing && edit_draft}
		<div
			class="editor"
			bind:this={editor_el}
			{@attach (el) => {
				// where focus is, and the selection in it, as the page keeps it
				const events = ['focusin', 'input', 'keyup', 'pointerup', 'select'];
				for (const name of events) el.addEventListener(name, note_focus);
				el.addEventListener('focusout', note_blur);
				return () => {
					for (const name of events) el.removeEventListener(name, note_focus);
					el.removeEventListener('focusout', note_blur);
				};
			}}
		>
			{#if title !== undefined}
				<CordForumThreadForm
					send={(new_title, text) => save(text, new_title)}
					title={kept?.title ?? title}
					body={hold.body}
					draft={edit_draft}
					ontitle={(typed) => {
						if (kept) kept.title = typed;
					}}
					label="edit {target}"
					submit_label="save"
					pending_label="saving…"
					oncancel={close_edit}
					autofocus={opened_here}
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
					autofocus={opened_here}
					enter_sends={false}
					rows={3}
				/>
			{/if}
		</div>
	{:else}
		{#if answers}
			<p class="text_50 font_size_sm mb_xs">
				{#if answers.deleted}
					{CORD_HOLD_ANSWERS_DELETED}
				{:else}
					answering
					{#if answered?.name}<bdi>{answered.text}</bdi>{:else}{answered?.text ?? 'someone'}{/if}
				{/if}
			</p>
			{#if !answers.deleted && answers.body !== ''}
				<blockquote class="quote mb_xs" dir="auto">{to_cord_hold_quote(answers.body)}</blockquote>
			{/if}
		{/if}
		{#if replaces}
			<p class="text_50 font_size_sm mb_0">{CORD_HOLD_AS_IT_STANDS}</p>
			<div class="standing mb_xs">
				{#if changes_title && replaces.title}
					<p class="mb_xs">
						<strong dir="auto">{replaces.title}</strong>
					</p>
				{/if}
				{#if replaces.body !== ''}
					<p class="body mb_0" dir="auto">{replaces.body}</p>
				{:else}
					<p class="text_50 mb_0">
						{CORD_HOLD_NO_WORDS}
					</p>
				{/if}
			</div>
			<p class="text_50 font_size_sm mb_0">{CORD_HOLD_WITH_THE_EDIT}</p>
			<div>
				{#if changes_title}<p class="mb_xs"><strong dir="auto">{hold.title}</strong></p>{/if}
				{#if hold.body !== ''}
					<p class="body mb_xs" dir="auto">{hold.body}</p>
				{:else}
					<p class="text_50 mb_xs">
						{CORD_HOLD_NO_WORDS}
					</p>
				{/if}
			</div>
		{:else}
			<div>
				{#if hold.title}<p class="mb_xs"><strong dir="auto">{hold.title}</strong></p>{/if}
				{#if hold.body !== ''}<p class="body mb_xs" dir="auto">{hold.body}</p>{/if}
			</div>
		{/if}
		{#if context_failed && context === undefined}
			<p class="text_50 font_size_sm mb_xs">
				{CORD_HOLD_CONTEXT_FAILED}
				<button
					type="button"
					class="sized_sm plain"
					aria-label="try again to load what {target} is about"
					onclick={() => onretry?.()}
				>
					try again
				</button>
			</p>
		{/if}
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
		<p class="negative_60 font_size_sm mt_xs mb_0" role="alert">{action_error}</p>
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
	/* a quote keeps its lines; the blockquote's rule sets it apart */
	.quote {
		white-space: pre-wrap;
	}
	/* the words as they stand, set apart by a rule as a quote is, so it's never told by place alone */
	.standing {
		border-left: var(--border_width_3) solid var(--border_color);
		padding-left: var(--space_sm);
	}
	.editor {
		padding: var(--space_xs) 0 var(--space_sm);
	}
</style>
