<script lang="ts">
	/**
	 * The text on a line's call: the log of what's been said since this tab
	 * joined (`CordCallState.texts`), and the form to say something. The line's
	 * page shows it only while this tab is on the call.
	 *
	 * The log is a `CordMessageLog` and the form a `CordMessageForm`, which a
	 * chat space's page shares; this holds the line's words. Names are read as
	 * the log shows them, from the cord's member list through `actor_name`,
	 * and your own reads as "you". The form's draft is a `CordTextDraft` over
	 * `CordCallState.send_text`, and a counter shows only near
	 * `CORD_LINE_TEXT_MAX`.
	 *
	 * A text that reached the line takes reactions, as a chat message does,
	 * with the same chips and palette (`CordReactionChips`,
	 * `CordReactionPalette`): a `react` control among its controls, named for
	 * its sender ("react to bea's message") and described by its text's body
	 * (`aria-describedby`), so it's told apart on focus without the log's live
	 * region reading the body twice, opens the palette under it, one text's at
	 * a time, the first emoji taking focus; a pick, or Escape, closes it,
	 * focus going back to the control. The chips name who reacted, as chat's
	 * do, "you" being the actor seated on the call (the cord's, while the
	 * seat is lost), the one `react` sends as. Your own reaction shows at once
	 * (`CordCallState.react`), and one that doesn't go through is taken back
	 * with words under the text. A text
	 * that leaves the log (past `CORD_LINE_TEXT_KEPT`) closes its palette,
	 * focus inside it moving to the log.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import type { CordChatReactionEmoji } from '../cord_action_specs.ts';
	import {
		cord_call_state_context,
		type CordLineMessage,
		type CordLineTextEntry
	} from './cord_call_state.svelte.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import {
		CORD_ACTOR_NAME_YOU,
		to_cord_actor_label,
		type CordActorName
	} from './cord_reactions.ts';
	import { CORD_LINE_TEXT_MAX } from './cord_line_wire.ts';
	import { CordTextDraft } from './cord_text_draft.svelte.ts';
	import CordMessageLog, {
		type CordMessageLogEntry,
		type CordMessageLogMessage
	} from './CordMessageLog.svelte';
	import CordMessageForm from './CordMessageForm.svelte';
	import CordReactionChips from './CordReactionChips.svelte';
	import CordReactionPalette from './CordReactionPalette.svelte';

	const {
		actor_name
	}: {
		/** A member as the log names them by their actor, `null` for a sender the room didn't know. */
		actor_name: (actor_id: Uuid | null) => CordActorName;
	} = $props();

	const call_state = cord_call_state_context.get();
	const cord_page = cord_page_state_context.get();
	const texts = $derived(call_state.texts);
	// the actor `react` reacts as, so "you" and pressed are what it sends; the
	// cord's while the seat is lost
	const self_actor_id = $derived(call_state.self_actor_id ?? cord_page.self_actor_id);
	const id_prefix = $props.id();
	/** The id of the text `id`'s body, which its react control is described by. */
	const to_body_id = (id: number): string => `${id_prefix}-body-${id}`;

	/** A reactor as the chips name them, your own as "you". */
	const reactor_name = (actor_id: Uuid): CordActorName =>
		actor_id === self_actor_id ? CORD_ACTOR_NAME_YOU : actor_name(actor_id);

	const to_entry = (entry: CordLineTextEntry): CordMessageLogEntry =>
		entry.kind === 'rejoined'
			? {
					kind: 'note',
					key: entry.id,
					text: "The connection dropped for a moment; anything said meanwhile isn't here."
				}
			: {
					kind: 'message',
					key: entry.id,
					name: entry.from === 'self' ? 'you' : actor_name(entry.from).text,
					body: entry.text,
					body_id: to_body_id(entry.id),
					status: entry.status,
					error: entry.error,
					change_error: entry.reaction_error
				};
	const entries = $derived(texts.map(to_entry));

	/** The texts by their id, for a log entry's controls. */
	const text_by_id = $derived(
		new Map(
			texts.flatMap((t): Array<[number, CordLineMessage]> => (t.kind === 'text' ? [[t.id, t]] : []))
		)
	);

	/** The react control's name, and its palette's: for its sender. */
	const react_label = (entry: CordLineMessage): string =>
		`react to ${entry.from === 'self' ? 'your' : `${to_cord_actor_label(actor_name(entry.from))}'s`} message`;

	/** Whether you've reacted to `entry` with `emoji`. */
	const reacted = (entry: CordLineMessage, emoji: CordChatReactionEmoji): boolean => {
		const self = self_actor_id;
		return (
			self !== null && entry.reactions.some((r) => r.emoji === emoji && r.actor_ids.includes(self))
		);
	};

	/** The id of the text whose palette is open, one at a time; `null` with none. */
	let reacting: number | null = $state.raw(null);
	const palette_id = `${id_prefix}-palette`;
	let palette_el: HTMLElement | null = $state.raw(null);
	let refocus_from_palette = false;
	// a text gone from the log, or that can't be reacted to any more (the
	// seat lost meanwhile), closes its palette; read before the update lands,
	// so focus inside it, which would fall to the page's body as it goes,
	// moves to the log instead
	$effect.pre(() => {
		if (reacting === null) return;
		const entry = text_by_id.get(reacting);
		if (entry && call_state.can_react(entry)) return;
		if (palette_el?.contains(document.activeElement)) refocus_from_palette = true;
		reacting = null;
	});
	$effect(() => {
		if (reacting !== null || !refocus_from_palette) return;
		refocus_from_palette = false;
		log?.focus();
	});

	/** Close the palette open on the text `id`, focus going back to its react control. */
	const close_palette = (id: number): void => {
		reacting = null;
		document.querySelector<HTMLElement>(`[data-line-react-key="${id}"]`)?.focus();
	};

	const draft = new CordTextDraft();

	let log: ReturnType<typeof CordMessageLog> | undefined = $state.raw();
</script>

<section aria-label="text on this line">
	<h3>text</h3>
	<p class="text_50 font_size_sm">
		Text here reaches whoever's on the line now. It passes through the instance's server, which can
		read it but keeps none of it. Each person's copy is gone when they leave, and nobody who joins
		later sees it.
	</p>
	{#if !texts.length}
		<p class="text_50">Nothing's been said since you joined.</p>
	{/if}
	<CordMessageLog {entries} {actions} {reactions} bind:this={log} />
	<CordMessageForm
		{draft}
		send={(text) => call_state.send_text(text)}
		max={CORD_LINE_TEXT_MAX}
		placeholder="say something to the line"
		can_send={call_state.can_send_text}
		onsent={() => log?.pin()}
	/>
</section>

<!-- a text's controls: react, once it has reached the line -->
{#snippet actions(log_entry: CordMessageLogMessage)}
	{@const entry = text_by_id.get(Number(log_entry.key))}
	{#if entry && call_state.can_react(entry)}
		<button
			type="button"
			class="sized_sm plain"
			aria-label={react_label(entry)}
			aria-describedby={to_body_id(entry.id)}
			aria-expanded={reacting === entry.id}
			aria-controls={reacting === entry.id ? palette_id : undefined}
			data-line-react-key={entry.id}
			onclick={() => (reacting = reacting === entry.id ? null : entry.id)}
		>
			react
		</button>
	{/if}
{/snippet}

<!-- a text's reactions under it, then its palette while open -->
{#snippet reactions(log_entry: CordMessageLogMessage)}
	{@const entry = text_by_id.get(Number(log_entry.key))}
	{#if entry}
		<CordReactionChips
			reactions={entry.reactions}
			actor_name={reactor_name}
			{self_actor_id}
			disabled={() => !call_state.can_react(entry)}
			onreact={(emoji) => void call_state.react(entry.id, emoji)}
		/>
		{#if reacting === entry.id}
			<CordReactionPalette
				id={palette_id}
				label={react_label(entry)}
				reacted={(emoji) => reacted(entry, emoji)}
				onpick={(emoji) => {
					close_palette(entry.id);
					call_state.react(entry.id, emoji);
				}}
				onclose={() => close_palette(entry.id)}
				bind:el={palette_el}
			/>
		{/if}
	{/if}
{/snippet}
