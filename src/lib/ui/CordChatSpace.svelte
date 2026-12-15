<script lang="ts">
	/**
	 * A chat space's own part of its page: its messages and the form to
	 * write one. It builds the space's `CordChatState`, so the page keys it by
	 * the space, and loads the newest messages as it opens; earlier ones load
	 * as the top of the log comes into view (the "earlier messages" button
	 * there is the keyboard path, and the retry), keeping the reader's place.
	 *
	 * The log is a `CordMessageLog` with the messages already written when the
	 * space opened kept out of its live region, so only what's sent from here
	 * is meant to be announced, and the form a `CordMessageForm` over
	 * `CordChatState.send`. Each message names its author from the cord's
	 * member list, which opening the space refreshes, your own as "you", with
	 * when it was written. Messages arrive as they're written: the page
	 * listens on the root's `CordSubscriptionsState` for its space's pushes
	 * and tells the chat state when its cord's subscription changes, so it
	 * catches up on what it could have missed. While that keeps failing, a
	 * line between the log and the form says so (`CordCatchUpNotice`), in room
	 * kept for it, so nothing moves. A place in the log where
	 * messages are still missing once a read to fill it settles is marked,
	 * and a message that failed or may not have gone through can be sent
	 * again.
	 *
	 * In a build with the root's `CordChatReadState`, the page reads the
	 * reader's marker as the space opens, and a "new messages" divider stands
	 * above the first message unread then until the page closes. With
	 * something unread, the log opens at the divider, its messages read back
	 * that far first; with nothing, at the bottom (`CordChatState.opened_at`).
	 * What has been in view counts as read: while the log's bottom is in view
	 * (a sentinel below the messages, seen by fuz_ui's `intersect` against
	 * the viewport, so a log scrolled or pushed off the screen sees nothing)
	 * and the page is visible, the chat state marks the space read through
	 * the newest message held without a break, so reading down to the bottom
	 * marks everything above it. A log that opens at the divider loads no
	 * earlier page on its own until the reader scrolls it, so the divider
	 * stays in view; the "earlier messages" button works throughout.
	 *
	 * Your own messages, once sent, offer `edit` and `delete`; an owner's or
	 * steward's view offers `remove` on someone else's the tiers allow
	 * (`cord_role_can_delete_message`, against the author's role in the member
	 * list; a former member's role isn't known here, so it's offered and the
	 * server judges), as `CordMessageControls`, which a forum's posts share.
	 * Each is named for its message ("edit your message from …"), so the log
	 * doesn't read a row of bare verbs. Deletes confirm first. An edit opens a
	 * form in the body's place, prefilled, which saves on Enter and closes on
	 * Escape or cancel, focus going back to its message's `edit` button
	 * (`use_cord_edit_focus`); it isn't optimistic, so the message shows its new
	 * text once the server has it. A delete or remove confirmed here moves
	 * focus left in its message, or fallen to the page's body as the confirm
	 * closed, to the log as the tombstone takes the controls away
	 * (`CordDeleteFocus`). A deleted message keeps its place with quiet words
	 * for whether its author took it down, and an edited one says so.
	 *
	 * A message's mentions are the server's (`mentions`, actor ids): an
	 * `@username` in its body shows as a mention only when one of those is a
	 * member here with that username, so a name it didn't reach (a stranger's,
	 * or a member who has since gone) stays plain; one mentioning you is marked
	 * beside it (`CordMessageLog`'s `mentions_you`). Both forms, the send and
	 * an edit, offer the members who see the space as an `@username` is typed
	 * (`CordMessageForm`'s `mention_candidates`), once the member list loads:
	 * every member for an open space, and for a restricted one, once its list
	 * loads, the members on it and the cord's owners and stewards, since a
	 * mention reaches only someone who sees the space. The list loads again
	 * as the cord's spaces change (`cord_spaces_changed`).
	 *
	 * The note above the log says who can read back through the messages:
	 * the space's audience (`CordSpaceAudienceState.phrase`), and the
	 * instance's operator. A read the server refuses because the space is
	 * gone or closed to the reader stops the chat state's catch-up, which
	 * asks for the cord's spaces again (`on_space_gone`), so the page turns
	 * into its not-found view.
	 *
	 * Every sent message that stands offers a `react` control among its
	 * controls, named for its message ("react to bea's message from …"),
	 * opening the palette under the message, in the log's flow so its scroll
	 * box never clips it, one message's at a time: each emoji named in words,
	 * pressed where you've reacted with it, the first taking focus. A pick
	 * adds or takes back yours; it, or Escape, closes the palette, focus going
	 * back to the control. Opening an edit closes it, as does its message's
	 * delete, focus inside it then moving to the log. A message's reactions
	 * show under its body as a row of chips, an emoji and a count each, a
	 * toggle that adds or takes back your own (pressed while you have it, a
	 * ring inside its edge as well as the fill, so not colour alone), named
	 * for who reacted (`to_cord_reaction_label`'s words, each named as
	 * the log names an author, repeated stand-ins collapsed into a count by
	 * kind, never by the words). A reaction isn't optimistic: a chip waits
	 * for the server, and a refusal shows in words
	 * under the message as a refused delete does. The chips sit out of the
	 * log's live region, so a reaction doesn't read the message aloud again; a
	 * deleted message shows none and offers none. The chips and the palette
	 * are `CordReactionChips` and `CordReactionPalette`, which a line's text
	 * shares.
	 *
	 * The form carries files: a `CordAttachmentPicker` under the field (its
	 * button, and a drop onto the form or a paste of files into the field)
	 * over this page's `CordAttachmentUploads`, which uploads them as they're
	 * added. A send with files waits for them to finish, keeping the text and
	 * the files in the form ("sending…") until the message lands, then clears
	 * both; one that fails keeps them, with words, and sends again under the
	 * same nonce with the same uploaded files. A message may be files alone.
	 * A file that failed to upload holds the send back until it's tried again
	 * or taken off. While a send waits on its files they can still be taken
	 * off; once its create is on the wire they're fixed. A send that ended
	 * unknown is let go from the form once its message turns up in the log,
	 * as long as the form still holds what it sent; a form changed since sends
	 * as a new message (`CordAttachmentUploads.take_nonce`), and one refused for files the
	 * server no longer holds as yours uploads them again. While the space is
	 * open, files dropped outside the form do nothing, rather than the
	 * browser opening them in place of the page. The log shows each message's files under its body
	 * (`CordMessageAttachments`): images inline, anything else a download, each
	 * named for its file and message. An edit never touches them, and may
	 * leave a message carrying files with no words.
	 *
	 * Where approval is asked, a message of yours that waits shows at the
	 * log's end, after everything written, since it has no place in the
	 * order until it's approved: from the send's answer at once, in place of
	 * the message as it was sent, then from the cord's `CordHoldsState`. It's
	 * marked "waiting for approval", or "not approved" with a line saying
	 * only you see it and how long it's kept, with its files, and offers
	 * `edit`, which changes its words where it waits and sends a refused one
	 * again to wait, and `withdraw`, or `dismiss` once refused, each of
	 * those erasing it confirming first (`CordHoldControls`). Once approved, the written
	 * message takes its place as it arrives. An edit of a written message
	 * that waits shows under the words it would replace (`CordHeldPost`),
	 * marked, with the same controls, and the message's own `edit` gives way
	 * to it until it's decided.
	 *
	 * Where the caller's posts wait for approval (the space's `posts_wait`),
	 * its composer and the edit form say so in a quiet line before anything's written
	 * (`to_cord_posts_wait_note`), following the space live as its list
	 * reloads.
	 *
	 * @module
	 */

	import Alert from '@fuzdev/fuz_ui/Alert.svelte';
	import { intersect } from '@fuzdev/fuz_ui/intersect.svelte.ts';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import {
		CORD_CHAT_MESSAGE_MAX,
		ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD,
		CORD_REACTION_EMOJIS,
		type CordReactionEmoji,
		type CordHoldJson,
		type CordKnownSpace
	} from '../cord_action_specs.ts';
	import { cord_role_can_delete_message } from '../cord_roles.ts';
	import { cord_rpc_context } from './rpc.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_subscriptions_state_context } from './cord_subscriptions_state.svelte.ts';
	import { cord_chat_read_state_context } from './cord_chat_read_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import {
		CORD_HOLD_REFUSED_NOTE,
		to_cord_chat_holds,
		to_cord_hold_mark,
		to_cord_hold_target,
		to_cord_space_holds_by
	} from './cord_holds.ts';
	import CordHoldControls from './CordHoldControls.svelte';
	import CordHeldPost from './CordHeldPost.svelte';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import { cord_space_member_sees } from './cord_space_audience.ts';
	import { cord_page_visibility_context } from './cord_page_visibility.svelte.ts';
	import {
		CordChatState,
		to_cord_chat_reaction_key,
		type CordChatLogEntry,
		type CordChatMessageEntry
	} from './cord_chat_state.svelte.ts';
	import { to_cord_isolated, to_cord_actor_label, type CordActorName } from './cord_names.ts';
	import CordCatchUpNotice from './CordCatchUpNotice.svelte';
	import CordReactionChips from './CordReactionChips.svelte';
	import CordReactionPalette from './CordReactionPalette.svelte';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import CordMessageLog, {
		type CordMessageLogEntry,
		type CordMessageLogMessage
	} from './CordMessageLog.svelte';
	import CordMessageForm from './CordMessageForm.svelte';
	import { to_cord_posts_wait_note } from './cord_approval.ts';
	import CordMessageControls from './CordMessageControls.svelte';
	import { CordDeleteFocus, use_cord_edit_focus } from './cord_message_focus.svelte.ts';
	import CordAttachmentPicker from './CordAttachmentPicker.svelte';
	import CordMessageAttachments from './CordMessageAttachments.svelte';
	import {
		CordAttachmentUploads,
		create_cord_attachment_xhr_transport
	} from './cord_attachment_uploads.svelte.ts';
	import { to_cord_message_log_segments } from './cord_message_log.ts';
	import { to_cord_mention_candidates, type CordMentionCandidate } from './cord_mention_picker.ts';
	import {
		CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE,
		CORD_CHAT_EDIT_GONE_MESSAGE,
		CORD_CHAT_REMOVE_REQUEST_ERROR_REASONS,
		use_format_cord_error
	} from './cord_errors.ts';

	const format_error = use_format_cord_error();
	const format_remove_error = use_format_cord_error(CORD_CHAT_REMOVE_REQUEST_ERROR_REASONS);

	const {
		space
	}: {
		/** The chat space; the page keys this component by its id. */
		space: CordKnownSpace;
	} = $props();

	/** How often the relative times catch up, in milliseconds. */
	const NOW_INTERVAL = 30_000;

	const { api } = cord_rpc_context.get();
	const cord_page = cord_page_state_context.get();
	const subscriptions = cord_subscriptions_state_context.get_maybe();
	// none in a build without chat's read state
	const read_state = cord_chat_read_state_context.get_maybe();
	const visibility = cord_page_visibility_context.get_maybe();
	const spaces_state = cord_spaces_state_context.get();
	const audience_state = cord_space_audience_state_context.get();
	// what waits for approval, in a build that holds posts
	const holds = cord_holds_state_context.get_maybe();

	// the page keys this component by the space, so its first ids are its only
	// ones, which a rename or a reload of the space list, replacing `space`,
	// leaves as they are
	// svelte-ignore state_referenced_locally
	const { cord_id, id: space_id } = space;

	/** Aborted as the component closes. */
	const closed = new AbortController();
	// the signed-in actor's messages are yours, and only theirs settle a send
	const chat = new CordChatState({
		api,
		cord_id,
		space_id,
		get_self_actor_id: () => cord_page.self_actor_id,
		mark_read: read_state ? (seq) => read_state.mark_read(cord_id, space_id, seq) : undefined,
		// a send with files that ended unknown, found written since: the form
		// lets it go, keeping any text typed after it
		on_own_landed: (nonce) => {
			if (draft.pending) return;
			const sent_text = uploads.landed(nonce);
			if (sent_text !== null) draft.landed(sent_text);
		},
		// the space is gone or closed to the reader: the cord's spaces load
		// again, and the page shows it as not found; one still shown catches
		// up again
		on_space_gone: async () => {
			if (await spaces_state.recheck_space(cord_id, space_id, closed.signal)) chat.resume();
		},
		// a send or an edit that waits for approval shows at once, waiting
		on_held: holds ? (hold) => holds.held(hold) : undefined
	});
	// closing the page stops its timers, catch-up, and queued sends
	$effect(() => () => {
		closed.abort();
		chat.dispose();
	});
	// the space's pushes, and its cord's subscription, ahead of the first
	// fetch, so a page read after the subscription needs no catch-up
	$effect(() =>
		subscriptions?.listen('cord_chat_event', space_id, (params) => chat.receive(params))
	);
	$effect(() =>
		subscriptions?.listen('cord_chat_reaction_event', space_id, (params) =>
			chat.receive_reactions(params)
		)
	);
	$effect(() => {
		chat.set_subscribed(subscriptions?.subscribed_since(cord_id) ?? null);
	});
	$effect(() => {
		void chat.fetch();
	});
	// the reader's marker as the space opens, for the divider; a space made
	// since the cord's counts loaded loads them again
	$effect(() => {
		read_state?.ensure_space(cord_id, space_id);
	});
	$effect(() => {
		chat.set_read_seq(read_state?.read_seq(space_id) ?? null);
	});
	$effect(() => {
		chat.set_visible(visibility?.visible ?? false);
	});
	// the member list names the authors, so opening the space refreshes it,
	// as the members page does: someone who joined since the cord loaded is
	// a member here, not a former one
	$effect(() => {
		void cord_page.fetch_members(cord_id);
	});
	// and one who joins while it's open has it loaded again, as they first
	// write or react here, or are mentioned
	const named_actor_ids: ReadonlySet<Uuid | null> = $derived(
		new Set(
			chat.messages.flatMap(({ message }) => [
				message.author_id,
				...message.mentions,
				...message.reactions.flatMap((r) => r.actor_ids)
			])
		)
	);
	$effect(() => cord_page.ensure_actors(cord_id, named_actor_ids));

	// who sees a restricted space bounds who a mention can reach
	$effect(() => {
		if (space.restricted) audience_state.ensure(cord_id, space_id);
	});
	const audience = $derived(audience_state.parts(space, cord_page.self_actor_id));
	// where the caller's messages wait for approval, the forms say so,
	// following the space as its list reloads
	const posts_wait_note = $derived(space.posts_wait ? to_cord_posts_wait_note(space.kind) : null);

	let now = $state.raw(Date.now());
	$effect(() => {
		const interval = setInterval(() => (now = Date.now()), NOW_INTERVAL);
		return () => clearInterval(interval);
	});

	/** An actor as the log names them, and which stand-in that is, if any. */
	const actor_name = (actor_id: Uuid | null): CordActorName => cord_page.actor_name(actor_id);

	const author_name = (author_id: Uuid | null): string => actor_name(author_id).text;

	/** The lowercased usernames of the members `mentions` names. */
	const mentioned_usernames = (mentions: ReadonlyArray<Uuid>): ReadonlySet<string> =>
		new Set(
			mentions.flatMap((actor_id) => {
				const member = cord_page.members_state.get_member(actor_id);
				return member ? [member.username.toLowerCase()] : [];
			})
		);

	/**
	 * The members to offer for an `@` being typed: none until the member list
	 * loads, and never yourself.
	 */
	const mention_candidates = (query: string): Array<CordMentionCandidate> => {
		if (!cord_page.members_loaded) return [];
		let members = cord_page.members_state.members;
		if (space.restricted) {
			const list = audience_state.get(space_id);
			if (!list) {
				// a load that failed is asked again as the picker is, outside
				// the read that asked
				queueMicrotask(() => audience_state.ensure(cord_id, space_id));
				return [];
			}
			const listed = new Set(list.actor_ids);
			members = members.filter((m) => cord_space_member_sees(m, true, listed));
		}
		const self = cord_page.members_state.get_member(cord_page.self_actor_id);
		return to_cord_mention_candidates(members, query, self?.username ?? null);
	};

	/** The words for a message's refused reactions, the first refused in the palette's order. */
	const reaction_error = (message_id: Uuid): string | null => {
		for (const emoji of CORD_REACTION_EMOJIS) {
			const words = format_error(chat.reaction.error(to_cord_chat_reaction_key(message_id, emoji)));
			if (words) return words;
		}
		return null;
	};

	/** A deleted message's words, by whether its author took it down. */
	const tombstone = (deleted_by_author: boolean | null): string =>
		deleted_by_author === false ? 'removed by an owner or steward' : 'deleted';

	const to_entry = (entry: CordChatLogEntry): CordMessageLogEntry =>
		entry.kind === 'gap'
			? {
					kind: 'note',
					key: entry.key,
					text: "Some messages written here haven't loaded yet."
				}
			: entry.kind === 'divider'
				? { kind: 'divider', key: entry.key, text: 'new messages' }
				: {
						kind: 'message',
						key: entry.key,
						name: entry.own ? 'you' : author_name(entry.message?.author_id ?? null),
						body: entry.body,
						segments:
							entry.message && entry.message.deleted_at === null && cord_page.members_loaded
								? to_cord_message_log_segments(
										entry.body,
										mentioned_usernames(entry.message.mentions)
									)
								: null,
						mentions_you:
							!!entry.message &&
							entry.message.deleted_at === null &&
							cord_page.self_actor_id !== null &&
							entry.message.mentions.includes(cord_page.self_actor_id),
						status: entry.status,
						error: entry.error,
						created_at: entry.message?.created_at ?? null,
						edited_at: entry.message?.edited_at ?? null,
						tombstone:
							entry.message && entry.message.deleted_at !== null
								? tombstone(entry.message.deleted_by_author)
								: null,
						editing: chat.editing === entry.key,
						// a refused delete's or reaction's words, gone once the message
						// is deleted
						change_error:
							entry.message && entry.message.deleted_at === null
								? (entry.own ? format_error : format_remove_error)(
										chat.message_delete.error(entry.message.id)
									) ||
									reaction_error(entry.message.id) ||
									null
								: null
					};
	/** A new message of yours waiting, as the log keys it. */
	const to_hold_key = (hold: CordHoldJson): string => `hold:${hold.id}`;

	/** Your posts waiting here: new messages at the log's end, edits by their message. */
	const held = $derived(
		to_cord_chat_holds(
			holds ? to_cord_space_holds_by(holds.shown, space_id, cord_page.self_actor_id) : []
		)
	);
	const held_by_key = $derived(new Map(held.creates.map((h) => [to_hold_key(h), h])));
	/** The nonces of your new messages waiting: a send of one still unsent gives way to it. */
	const held_nonces = $derived(new Set(held.creates.map((h) => h.nonce)));

	/** The words for a refused change to a hold of yours. */
	const hold_error = (hold: CordHoldJson): string | null =>
		holds ? format_error(holds.hold_withdraw.error(hold.id)) || null : null;

	const to_hold_entry = (hold: CordHoldJson): CordMessageLogEntry => ({
		kind: 'message',
		key: to_hold_key(hold),
		name: 'you',
		body: hold.body,
		status: 'sent',
		error: null,
		created_at: hold.created_at,
		mark: to_cord_hold_mark(hold.state),
		note: hold.state === 'refused' ? CORD_HOLD_REFUSED_NOTE : null,
		editing: hold_editing === hold.id,
		change_error: hold_error(hold)
	});

	const entries = $derived([
		...chat.entries
			.filter((e) => !(e.kind === 'message' && !e.message && held_nonces.has(e.nonce)))
			.map(to_entry),
		...held.creates.map(to_hold_entry)
	]);
	// the log shows once it knows where to open
	const loaded = $derived(chat.loaded && chat.opened_at !== null);
	const earliest_key = $derived(chat.messages[0]?.key);

	const draft = new CordTextDraft();

	// the form's files, this space's alone; closing the page aborts what's on
	// its way and revokes the previews
	const uploads = new CordAttachmentUploads({
		transport: create_cord_attachment_xhr_transport(),
		cord_id,
		space_id
	});
	$effect(() => () => uploads.dispose());

	// a file dropped just past the form would have the browser open it in the
	// tab, losing the page; while the space is open, a drop of files anywhere
	// else does nothing
	$effect(() => {
		const guard = (e: DragEvent): void => {
			// the form's own drop zone has taken it
			if (e.defaultPrevented) return;
			if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
			e.preventDefault();
			// and the pointer says nothing lands here
			e.dataTransfer.dropEffect = 'none';
		};
		window.addEventListener('dragover', guard);
		window.addEventListener('drop', guard);
		return () => {
			window.removeEventListener('dragover', guard);
			window.removeEventListener('drop', guard);
		};
	});

	/**
	 * Send the draft: with the form's files, kept in the form until the
	 * message lands; files the server no longer holds as yours upload again.
	 */
	const send = (text: string): CordTextSent => {
		if (!uploads.files.length) return chat.send(text);
		if (uploads.failed) return { ok: false, message: CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE };
		const sent = chat.send(text, { nonce: uploads.take_nonce(text), ready: () => uploads.ready() });
		if (!sent.ok) return sent;
		return {
			...sent,
			settled: sent.settled.then((settled) => {
				if (settled.ok) {
					uploads.clear();
				} else if (settled.reason === ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD) {
					uploads.reupload();
				}
				return settled;
			})
		};
	};

	/** The sent messages by their key, for a log entry's controls. */
	const sent_by_key = $derived(new Map(chat.messages.map((e) => [e.key, e])));

	/** When a message was written, short, for its controls' names. */
	const to_short_time = (created_at: string): string =>
		new Date(created_at).toLocaleString(undefined, {
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});

	/** Whether the viewer may delete someone else's message: the tiers, against its author's role here. */
	const can_remove = (entry: CordChatMessageEntry): boolean => {
		const role = cord_page.role;
		// before the member list loads, every author would read as a former member
		if (!role || entry.own || !cord_page.members_loaded) return false;
		const author_id = entry.message.author_id;
		const author = author_id === null ? undefined : cord_page.members_state.get_member(author_id);
		// a former member's role isn't known here: offered, and the server judges
		return cord_role_can_delete_message(role, author?.role ?? null);
	};

	// the edit's draft, made as it opens, prefilled with the message
	let edit_draft: CordTextDraft | null = $state.raw(null);
	const start_edit = (entry: CordChatMessageEntry): void => {
		if (!chat.start_edit(entry.key)) return;
		// an edit closes a palette open anywhere, its own message's included
		reacting = null;
		cancel_hold_edit();
		edit_draft = new CordTextDraft({ keep: true, text: entry.message.body });
	};

	// as an edit closes, saved or cancelled, focus goes back to its message's
	// edit button, when it was in the form
	let editor_el: HTMLElement | undefined = $state.raw();
	use_cord_edit_focus({
		get_editing: () => chat.editing,
		get_form: () => editor_el,
		fallback: () => log?.focus()
	});

	// a delete or remove you confirm takes its message's controls with it, and
	// focus left there moves to the log
	const delete_focus = new CordDeleteFocus({
		get_state: (key) => {
			const entry = sent_by_key.get(key);
			return !entry ? 'missing' : entry.message.deleted_at === null ? 'standing' : 'deleted';
		},
		get_item: (key) => document.querySelector(`li[data-key="${CSS.escape(key)}"]`),
		focus_after: () => log?.focus()
	});
	const confirm_delete = (key: string): void => {
		delete_focus.confirm(key, () => chat.delete_message(key));
	};

	/** The key of the message whose palette is open, one at a time; `null` with none. */
	let reacting: string | null = $state.raw(null);
	const palette_id = $props.id();
	let palette_el: HTMLElement | null = $state.raw(null);
	let refocus_from_palette = false;
	// a message deleted, gone, or opened for editing closes its palette; read
	// before the update lands, so focus inside it, which would fall to the
	// page's body as it goes, moves to the log instead
	$effect.pre(() => {
		if (reacting === null) return;
		const entry = sent_by_key.get(reacting);
		if (entry && entry.message.deleted_at === null && chat.editing !== reacting) return;
		if (palette_el?.contains(document.activeElement)) refocus_from_palette = true;
		reacting = null;
	});
	$effect(() => {
		if (reacting !== null || !refocus_from_palette) return;
		refocus_from_palette = false;
		log?.focus();
	});

	/** A message as its controls name it: "your message from …", or its author's. */
	const message_label = (entry: CordChatMessageEntry): string =>
		`${entry.own ? 'your' : `${to_cord_actor_label(actor_name(entry.message.author_id))}'s`} message from ${to_short_time(entry.message.created_at)}`;

	/** What a hold of yours's controls act on: "your waiting message from …". */
	const hold_label = (hold: CordHoldJson): string =>
		to_cord_hold_target(
			'your',
			hold.act === 'create' ? 'message' : 'edit',
			hold.state,
			to_short_time(hold.created_at)
		);

	// a new message of yours waiting, open for editing, one at a time, and its draft
	let hold_editing: Uuid | null = $state.raw(null);
	let hold_edit_draft: CordTextDraft | null = $state.raw(null);
	let hold_editor_el: HTMLElement | undefined = $state.raw();
	const start_hold_edit = (hold: CordHoldJson): void => {
		chat.cancel_edit();
		reacting = null;
		hold_editing = hold.id;
		hold_edit_draft = new CordTextDraft({ keep: true, text: hold.body });
	};
	const cancel_hold_edit = (): void => {
		hold_editing = null;
		hold_edit_draft = null;
	};
	// one gone meanwhile closes its edit
	$effect.pre(() => {
		if (hold_editing !== null && !held.creates.some((h) => h.id === hold_editing)) {
			cancel_hold_edit();
		}
	});
	const save_hold_edit = (hold: CordHoldJson, text: string): CordTextSent => {
		if (!holds) return { ok: false, message: CORD_CHAT_EDIT_GONE_MESSAGE };
		const sent = holds.update(hold.id, text, {
			max: CORD_CHAT_MESSAGE_MAX,
			allow_blank: hold.attachments.length > 0
		});
		if (!sent.ok) return sent;
		return {
			...sent,
			settled: sent.settled.then((settled) => {
				if (settled.ok && hold_editing === hold.id) cancel_hold_edit();
				return settled;
			})
		};
	};
	use_cord_edit_focus({
		get_editing: () => hold_editing,
		get_form: () => (hold_edit_draft ? hold_editor_el : undefined),
		fallback: () => log?.focus()
	});

	/** The react control's name, and its palette's: for its message. */
	const react_label = (entry: CordChatMessageEntry): string => `react to ${message_label(entry)}`;

	/** Close the palette open on the message `key`, focus going back to its react control. */
	const close_palette = (key: string): void => {
		reacting = null;
		document.querySelector<HTMLElement>(`[data-react-key="${CSS.escape(key)}"]`)?.focus();
	};

	/** React with `emoji` from the palette, closing it. */
	const pick_reaction = (entry: CordChatMessageEntry, emoji: CordReactionEmoji): void => {
		close_palette(entry.key);
		void chat.react(entry.key, emoji);
	};

	/** Whether the signed-in actor has reacted to `entry` with `emoji`. */
	const reacted = (entry: CordChatMessageEntry, emoji: CordReactionEmoji): boolean => {
		const self = cord_page.self_actor_id;
		return (
			self !== null &&
			entry.message.reactions.some((r) => r.emoji === emoji && r.actor_ids.includes(self))
		);
	};

	let log: ReturnType<typeof CordMessageLog> | undefined = $state.raw();

	// the button stays put through a load, so focus stays on it; when the
	// last page lands it goes, and focus there moves to the log rather than
	// falling to the page, whichever started the load
	let earlier_el: HTMLElement | undefined = $state.raw();
	let refocus_log = false;
	$effect.pre(() => {
		if (!chat.has_earlier && earlier_el?.contains(document.activeElement)) refocus_log = true;
	});
	$effect(() => {
		if (chat.has_earlier || !refocus_log) return;
		refocus_log = false;
		log?.focus();
	});
</script>

<p class="text_50 font_size_sm">
	Messages here are kept:
	{#each audience as part, i (i)}{#if part.name}<bdi>{part.text}</bdi>{:else}{part.text}{/if}{/each}
	can read back through them, and so can the instance's operator, who can also see what an edited
	message said before. Deleting a message takes its text and files off the instance.
</p>
{#if !loaded}
	{#if chat.list.error}
		<Alert status="error"><p>Couldn't load the messages: {format_error(chat.list.error)}</p></Alert>
		<button type="button" onclick={() => chat.fetch()}>try again</button>
	{:else}
		<p class="text_50">loading messages…</p>
	{/if}
{:else}
	{#if !entries.length}
		<p class="text_50">Nothing's been said here yet.</p>
	{/if}
	<CordMessageLog
		{entries}
		label="messages in {to_cord_isolated(space.name)}"
		live_from={chat.joined_from}
		busy={chat.earlier.loading}
		{now}
		top={chat.has_earlier ? earlier : undefined}
		bottom={read_state ? seen : undefined}
		open_at={chat.opened_at === 'divider' ? 'divider' : undefined}
		retry={(key) => void chat.retry(String(key))}
		{actions}
		{editor}
		{attachments}
		{held_edit}
		{reactions}
		bind:this={log}
	/>
	<!-- in few words, not why it failed, to fit a phone's one line -->
	<CordCatchUpNotice
		words={chat.catching_up.error ? "Couldn't load the latest messages. Trying again." : ''}
		line_kept
	/>
	<CordMessageForm
		{draft}
		{send}
		max={CORD_CHAT_MESSAGE_MAX}
		placeholder="say something here"
		onsent={() => log?.pin()}
		{mention_candidates}
		onfiles={(files) => {
			// no file joins a message while it sends, as the picker's button says
			if (!draft.pending) uploads.add(files);
		}}
		pending_label={uploads.uploading ? 'sending once the files finish uploading…' : 'sending…'}
		note={posts_wait_note}
	>
		{#snippet attachments()}
			<!-- while a send waits on the files, they can still be taken off; once
			     its create is on the wire, they're fixed -->
			<CordAttachmentPicker
				{uploads}
				adding_disabled={draft.pending}
				locked={draft.pending && !uploads.uploading}
			/>
		{/snippet}
	</CordMessageForm>
{/if}

<!-- where earlier messages load: as it comes into view, or on its button; a log
     opened at the divider loads nothing on its own until the reader scrolls it,
     so the divider stays where they see it, and the button always works -->
{#snippet earlier(log_el: HTMLElement | undefined, held: boolean)}
	<div class="earlier" bind:this={earlier_el}>
		<!-- remade after each page, and when the hold ends, so a new observer sees
		     whether it's in view; only this, so the button keeps its focus -->
		{#key `${earliest_key}:${held}`}
			<div
				class="sentinel"
				{@attach intersect(() =>
					log_el
						? {
								onintersect: ({ intersecting }) => {
									if (intersecting && !held && !chat.earlier.failed) {
										void chat.load_earlier();
									}
								},
								options: { root: log_el }
							}
						: null
				)}
			></div>
		{/key}
		<!-- aria-disabled, not disabled, so a load doesn't take focus off it -->
		<button
			type="button"
			class="sized_sm"
			aria-disabled={chat.earlier.loading}
			onclick={() => {
				if (!chat.earlier.loading) void chat.load_earlier();
			}}
		>
			{chat.earlier.loading ? 'loading earlier messages…' : 'earlier messages'}
		</button>
		{#if chat.earlier.error}
			<p class="color_c_50 font_size_sm mt_xs mb_0" role="alert">
				Couldn't load earlier messages: {format_error(chat.earlier.error)}
			</p>
		{/if}
	</div>
{/snippet}

<!-- a message's controls: yours to edit and delete once sent, and someone
     else's to remove where the tiers allow; each named for its message -->
{#snippet actions(log_entry: CordMessageLogMessage)}
	{@const entry = sent_by_key.get(String(log_entry.key))}
	{@const hold = held_by_key.get(String(log_entry.key))}
	{#if hold}
		<CordHoldControls {hold} target={hold_label(hold)} onedit={() => start_hold_edit(hold)} />
	{:else if entry && entry.message.deleted_at === null}
		<button
			type="button"
			class="sized_sm plain"
			aria-label={react_label(entry)}
			aria-expanded={reacting === entry.key}
			aria-controls={reacting === entry.key ? palette_id : undefined}
			data-react-key={entry.key}
			onclick={() => (reacting = reacting === entry.key ? null : entry.key)}
		>
			react
		</button>
		<CordMessageControls
			target={message_label(entry)}
			key={entry.key}
			onedit={entry.own && !held.edits.has(entry.message.id) ? () => start_edit(entry) : undefined}
			ondelete={() => confirm_delete(entry.key)}
			delete_verb={entry.own ? 'delete' : can_remove(entry) ? 'remove' : null}
			pending={chat.message_delete.loading(entry.message.id)}
		/>
	{/if}
{/snippet}

<!-- a message's reactions under its body: a chip per emoji, a toggle for your own,
     named for who reacted, none for a message with none; then its palette while open -->
{#snippet reactions(log_entry: CordMessageLogMessage)}
	{@const entry = sent_by_key.get(String(log_entry.key))}
	{#if entry && entry.message.deleted_at === null}
		<CordReactionChips
			reactions={entry.message.reactions}
			{actor_name}
			self_actor_id={cord_page.self_actor_id}
			disabled={(emoji) =>
				chat.reaction.loading(to_cord_chat_reaction_key(entry.message.id, emoji))}
			onreact={(emoji) => void chat.react(entry.key, emoji)}
		/>
		{#if reacting === entry.key}
			<CordReactionPalette
				id={palette_id}
				label={react_label(entry)}
				reacted={(emoji) => reacted(entry, emoji)}
				onpick={(emoji) => pick_reaction(entry, emoji)}
				onclose={() => close_palette(entry.key)}
				bind:el={palette_el}
			/>
		{/if}
	{/if}
{/snippet}

<!-- a message's files under its body: images inline, anything else a download -->
{#snippet attachments(log_entry: CordMessageLogMessage)}
	{@const entry = sent_by_key.get(String(log_entry.key))}
	{@const hold = held_by_key.get(String(log_entry.key))}
	{#if hold && hold.attachments.length}
		<CordMessageAttachments
			attachments={hold.attachments}
			cord_id={space.cord_id}
			space_id={space.id}
			message_id={hold.id}
			held
			message_label={hold_label(hold)}
		/>
	{:else if entry && entry.message.deleted_at === null && entry.message.attachments.length}
		<CordMessageAttachments
			attachments={entry.message.attachments}
			cord_id={space.cord_id}
			space_id={space.id}
			message_id={entry.message.id}
			message_label={message_label(entry)}
		/>
	{/if}
{/snippet}

<!-- an edit, in the body's place: Enter saves, Escape or cancel closes it -->
{#snippet editor(log_entry: CordMessageLogMessage)}
	{@const hold = held_by_key.get(String(log_entry.key))}
	{#if hold && hold_edit_draft}
		<div class="mb_sm" bind:this={hold_editor_el}>
			<CordMessageForm
				draft={hold_edit_draft}
				send={(text) => save_hold_edit(hold, text)}
				max={CORD_CHAT_MESSAGE_MAX}
				placeholder="your message"
				label="edit {hold_label(hold)}"
				submit_label="save"
				name="edit"
				oncancel={cancel_hold_edit}
				autofocus
				{mention_candidates}
			/>
		</div>
	{:else if !hold && edit_draft}
		<div class="mb_sm" bind:this={editor_el}>
			<CordMessageForm
				draft={edit_draft}
				send={(text) => chat.save_edit(text)}
				max={CORD_CHAT_MESSAGE_MAX}
				placeholder="your message"
				label="edit your message"
				submit_label="save"
				name="edit"
				oncancel={() => chat.cancel_edit()}
				autofocus
				{mention_candidates}
				note={posts_wait_note}
			/>
		</div>
	{/if}
{/snippet}

<!-- new words for a message of yours, waiting for approval, under the words they'd replace -->
{#snippet held_edit(log_entry: CordMessageLogMessage)}
	{@const entry = sent_by_key.get(String(log_entry.key))}
	{@const hold = entry ? held.edits.get(entry.message.id) : undefined}
	{#if entry && hold}
		<CordHeldPost
			{hold}
			target="your {hold.state === 'refused' ? 'edit' : 'waiting edit'} of {message_label(
				entry
			)}{hold.state === 'refused' ? " that wasn't approved" : ''}"
			max={CORD_CHAT_MESSAGE_MAX}
			allow_blank={entry.message.attachments.length > 0}
		/>
	{/if}
{/snippet}

<!-- where the log's bottom is seen: in view on a visible page, what's above it is read;
     against the viewport, not the log, so a log off the screen sees nothing -->
{#snippet seen()}
	<div
		class="sentinel"
		{@attach intersect(() => ({
			onintersect: ({ intersecting }) => chat.set_bottom_in_view(intersecting),
			ondisconnect: () => chat.set_bottom_in_view(false)
		}))}
	></div>
{/snippet}

<style>
	.earlier {
		padding-bottom: var(--space_sm);
	}
	/* a sliver, so the observer has an area to see */
	.sentinel {
		height: 1px;
	}
</style>
