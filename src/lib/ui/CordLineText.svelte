<script lang="ts">
	/**
	 * The text on a line's call: the log of what's been said since this tab
	 * joined (`CordCallState.texts`), and the form to say something. The line's
	 * page shows it only while this tab is on the call.
	 *
	 * The log is a `CordMessageLog` and the form a `CordMessageForm`, which a
	 * chat space's page shares; this holds the line's words. Names are read as
	 * the log shows them, from the cord's member list through `member_name`,
	 * and your own reads as "you". The form's draft is a `CordTextDraft` over
	 * `CordCallState.send_text`, and a counter shows only near
	 * `CORD_LINE_TEXT_MAX`.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import { cord_call_state_context, type CordLineTextEntry } from './cord_call_state.svelte.ts';
	import { CORD_LINE_TEXT_MAX } from './cord_line_wire.ts';
	import { CordTextDraft } from './cord_text_draft.svelte.ts';
	import CordMessageLog, { type CordMessageLogEntry } from './CordMessageLog.svelte';
	import CordMessageForm from './CordMessageForm.svelte';

	const {
		member_name
	}: {
		/** A member's name by their actor, `null` for a sender the room didn't know. */
		member_name: (actor_id: Uuid | null) => string;
	} = $props();

	const call_state = cord_call_state_context.get();
	const texts = $derived(call_state.texts);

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
					name: entry.from === 'self' ? 'you' : member_name(entry.from),
					body: entry.text,
					status: entry.status,
					error: entry.error
				};
	const entries = $derived(texts.map(to_entry));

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
	<CordMessageLog {entries} bind:this={log} />
	<CordMessageForm
		{draft}
		send={(text) => call_state.send_text(text)}
		max={CORD_LINE_TEXT_MAX}
		placeholder="say something to the line"
		can_send={call_state.can_send_text}
		onsent={() => log?.pin()}
	/>
</section>
