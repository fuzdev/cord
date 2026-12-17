<script lang="ts">
	/**
	 * A forum thread's page, below the cord's tabs: a link back to its space,
	 * the thread's title, the opening post, and the replies as a tree. It
	 * builds the thread's `CordForumThreadState`, so the route keys it by the
	 * space and the thread, and shows nothing of the thread until every page
	 * of its posts has loaded. A thread the space doesn't hold shows a quiet
	 * not-found view with the way back, as the route does for a malformed id,
	 * and an open one turns into it once its last post is deleted. What was
	 * being written there and not posted (a reply, the one at the foot) stays
	 * in that view, in a read-only field to copy from, since nothing can post
	 * it now; an edit closes with its post, as chat's does.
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
	 * **Editing, deleting, pinning, and locking.** Each post that stands
	 * offers its controls (`CordMessageControls`, as chat's messages do),
	 * named for it ("edit your post from …", "remove bea's opening post from
	 * …"): your own `edit` and `delete`, and for an owner or steward `remove`
	 * on someone else's the tiers allow (`cord_role_can_delete_message`, a
	 * former member's offered, the server judging). A delete or a remove
	 * confirms first, and focus left in the post moves to it as its
	 * tombstone ("deleted", or "removed by an owner or steward") takes the
	 * controls away (`CordDeleteFocus`), or to the not-found heading when the
	 * thread went with it. An edit opens in the post's place, prefilled, a
	 * reply's in a `CordMessageForm` and the opening post's in a
	 * `CordForumThreadForm` with the thread's title, and closes on save,
	 * Escape, or cancel, focus going back to its `edit` button
	 * (`use_cord_edit_focus`). In a locked thread only an owner or steward replies
	 * or edits, so a member is offered neither, the foot saying why in words
	 * in the form's place (and keeping what they were writing to copy, an
	 * open edit's post among it, though not its title), and may still delete
	 * their own. An edit open as the lock lands stays open behind it, its
	 * form back on an unlock, and focus that was in a form the lock took
	 * moves to the words saying why. "locked" and "pinned" show as quiet words
	 * under the title; an owner or steward pins and unpins, locks and unlocks, by
	 * the buttons beside them.
	 *
	 * **Mentions.** A post's body marks the members it reached
	 * (`CordSpaceMentions`, `CordMentionText`, as chat's log does), and one
	 * that mentions you has a rule down its side and says "mentions you" to a
	 * screen reader. The rule is drawn over the tint a `CordMark` lays behind
	 * the post, which would hide a border, and inside its focus ring. Every
	 * body field, the foot's reply, an inline reply, a reply's edit, and the
	 * opening post's (`CordForumThreadForm`), offers the members who see the
	 * space as an `@username` is typed; the title offers none. The member list
	 * is asked for whoever the posts mention, as for their authors.
	 *
	 * **What's unread** (`CordForumReading`, in a build whose root has the
	 * forum's read state) is marked as a new reply is, and is read as any of
	 * its `article` comes on the screen, its replies, which its list item
	 * holds too, saying nothing of it. The thread opens at its top, whatever is
	 * unread. `CordForumUnreadButton` counts what's left of the posts shown and
	 * goes to the next one below what's on the screen, then from the top again;
	 * while any of them mentions you, its "@{n}" does the same over those alone.
	 * The post either goes to takes focus and offers the next one itself, in a
	 * button seen once focus reaches it: one reached by "@{n}" offers the next
	 * mention while there is one, else, as one reached by "{n} unread" does,
	 * the next unread. The two hide while that one shows, or while an inline
	 * reply is being written, so they're never over what has focus. "mark all
	 * read" (`CordMarkAllRead`) marks the posts shown, and nothing that waits
	 * behind the toast.
	 *
	 * **What waits for approval** (from the cord's `CordHoldsState`, your own
	 * alone): a reply of yours that waits shows in place under the post it
	 * answers, after the replies written there, from the reply's answer at
	 * once, an inline form closing as it goes; one whose post isn't shown
	 * waits at the thread's foot. An edit of yours that waits shows under
	 * the words it would replace. Each is a `CordHeldPost`, marked in words,
	 * with `edit` and `withdraw`, or `dismiss` once not approved, and a post's
	 * own `edit` gives way to its held edit's until it's decided, so an
	 * opening post's held title is edited where it waits: its form opens with
	 * the held title, else the thread's, and sends a title only when it's
	 * changed. Once approved, the written copy takes the hold's place as it
	 * arrives.
	 *
	 * Where the caller's posts wait for approval (the space's `posts_wait`),
	 * its reply and edit forms say so in a quiet line before anything's written
	 * (`to_cord_posts_wait_note`), following the space live as its list
	 * reloads.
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
		type CordHoldJson,
		type CordForumThreadJson,
		type CordKnownSpace
	} from '../cord_action_specs.ts';
	import { cord_rpc_context } from './rpc.ts';
	import { cord_page_state_context } from './cord_page_state.svelte.ts';
	import { cord_spaces_state_context } from './cord_spaces_state.svelte.ts';
	import { cord_page_visibility_context } from './cord_page_visibility.svelte.ts';
	import { cord_subscriptions_state_context } from './cord_subscriptions_state.svelte.ts';
	import { cord_forum_read_state_context } from './cord_forum_read_state.svelte.ts';
	import { cord_space_audience_state_context } from './cord_space_audience_state.svelte.ts';
	import { CordSpaceMentions } from './cord_mentions.ts';
	import CordMentionText from './CordMentionText.svelte';
	import { CordForumReading } from './cord_forum_reading.svelte.ts';
	import { to_cord_forum_mention_button_label } from './cord_forum_unread.svelte.ts';
	import { cord_role_can_delete_message } from '../cord_roles.ts';
	import { cord_text_is_blank } from '../cord_text.ts';
	import { CordDeleteFocus, use_cord_edit_focus } from './cord_message_focus.svelte.ts';
	import CordMessageControls from './CordMessageControls.svelte';
	import CordForumThreadForm from './CordForumThreadForm.svelte';
	import {
		CORD_FORUM_THREAD_DELETED,
		to_cord_forum_thread_flags
	} from './cord_forum_thread_list.ts';
	import { CordForumThreadState } from './cord_forum_thread_state.svelte.ts';
	import { cord_holds_state_context } from './cord_holds_state.svelte.ts';
	import {
		to_cord_forum_thread_holds,
		to_cord_hold_target,
		to_cord_space_holds_by
	} from './cord_holds.ts';
	import CordHeldPost from './CordHeldPost.svelte';
	import {
		CORD_FORUM_INDENT_MAX,
		CORD_FORUM_INDENT_MAX_NARROW,
		to_cord_forum_nodes,
		type CordForumNode
	} from './cord_forum_tree.ts';
	import { to_cord_actor_label, to_cord_isolated, type CordActorName } from './cord_names.ts';
	import { CordTextDraft, type CordTextSent } from './cord_text_draft.svelte.ts';
	import {
		CORD_FORUM_REMOVE_REQUEST_ERROR_REASONS,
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
	import { to_cord_posts_wait_note } from './cord_approval.ts';
	import CordWaitingToast from './CordWaitingToast.svelte';

	const format_error = use_format_cord_error();
	const format_catch_up_error = use_format_cord_catch_up_error();
	const format_remove_error = use_format_cord_error(CORD_FORUM_REMOVE_REQUEST_ERROR_REASONS);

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
	const audience_state = cord_space_audience_state_context.get();
	// what waits for approval, in a build that holds posts
	const holds = cord_holds_state_context.get_maybe();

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
		on_changes: read_state
			? (page) => read_state.learn_changed_posts(cord_id, space_id, page)
			: undefined,
		on_own_landed: (post, text) => landed_late(post, text),
		// a reply or an edit that waits for approval shows at once, in place
		on_held: holds ? (hold) => holds.held(hold) : undefined,
		is_held_create: holds ? (post) => holds.held_create(post) : undefined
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
	$effect(() => cord_page.ensure_actors(cord_id, thread_state.named_actor_ids));
	// what its posts mention, and whom its forms offer: who sees a restricted
	// space bounds who a mention can reach
	$effect(() => {
		if (space.restricted) audience_state.ensure(cord_id, space_id);
	});
	const mentions = new CordSpaceMentions({
		cord_page,
		audience: audience_state,
		get_space: () => space
	});
	const mention_candidates = (query: string) => mentions.candidates(query);
	/** Whether `post` stands and mentions you. */
	const mentions_you = (post: CordForumPostJson): boolean =>
		!post.deleted_at && mentions.mentions_you(post.mentions);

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

	/** Whether the signed-in actor wrote `post`. */
	const is_own = (post: CordForumPostJson): boolean =>
		post.author_id !== null && post.author_id === cord_page.self_actor_id;

	/** A post as its controls name it: "your post from …", or its author's, an opening post's said so. */
	const post_label = (post: CordForumPostJson): string => {
		const what = post.parent_id === null ? 'opening post' : 'post';
		const whose = is_own(post) ? 'your' : `${to_cord_actor_label(author_of(post))}'s`;
		return `${whose} ${what} from ${to_short_time(post.created_at)}`;
	};

	/** "reply to {name}'s post from {time}", or to your own. */
	const reply_label = (post: CordForumPostJson): string => `reply to ${post_label(post)}`;

	/** Whether the viewer is one of the cord's owners or stewards, whom a lock doesn't hold. */
	const manages = $derived(cord_page.can_manage);
	/** Whether the viewer may reply here: anyone, unless it's locked. */
	const can_reply = $derived(!thread_state.thread?.locked || manages);
	// where the caller's posts wait for approval, the forms say so,
	// following the space as its list reloads
	const posts_wait_note = $derived(space.posts_wait ? to_cord_posts_wait_note(space.kind) : null);

	/** Your posts waiting in this thread, by where they show. */
	const held = $derived(
		to_cord_forum_thread_holds(
			holds ? to_cord_space_holds_by(holds.shown, space_id, cord_page.self_actor_id) : [],
			thread_id,
			(post_id) => thread_state.tree.posts.has(post_id)
		)
	);

	/** What a hold of yours's controls act on: "your waiting reply from …". */
	const hold_label = (hold: CordHoldJson): string =>
		to_cord_hold_target(
			'your',
			hold.act === 'edit' ? 'edit' : 'reply',
			hold.state,
			to_short_time(hold.created_at)
		);

	/** Whether the viewer may edit `post`: their own, standing, unless a lock holds them. */
	const can_edit = (post: CordForumPostJson): boolean =>
		is_own(post) && !post.deleted_at && can_reply;

	/** Whether `post`'s edit shows: open on it, and the lock still lets them. */
	const editing_shown = (post: CordForumPostJson): boolean =>
		thread_state.editing === post.id && !!edit_draft && can_edit(post);

	// a lock takes a member's forms away: focus in one moves to the words saying why
	let locked_el: HTMLElement | undefined = $state.raw();
	let refocus_locked = false;
	$effect.pre(() => {
		if (can_reply) return;
		const active = document.activeElement;
		if (active && active !== document.body && active.closest('form')) refocus_locked = true;
	});
	$effect(() => {
		if (!locked_el || !refocus_locked) return;
		refocus_locked = false;
		locked_el.focus();
	});

	/** Whether the viewer may remove someone else's post: the tiers, against its author's role here. */
	const can_remove = (post: CordForumPostJson): boolean => {
		const { role } = cord_page;
		// before the member list loads, every author would read as a former member
		if (!role || is_own(post) || !cord_page.members_loaded) return false;
		const author =
			post.author_id === null ? undefined : cord_page.members_state.get_member(post.author_id);
		// a former member's role isn't known here: offered, and the server judges
		return cord_role_can_delete_message(role, author?.role ?? null);
	};

	/** The words for a post's refused delete, by whether it was a remove. */
	const delete_error = (post: CordForumPostJson): string =>
		(is_own(post) ? format_error : format_remove_error)(thread_state.post_delete.error(post.id));

	// an edit's draft, made as it opens, prefilled with the post
	let edit_draft = $state.raw<CordTextDraft | null>(null);
	let editor_el: HTMLElement | undefined = $state.raw();
	const start_edit = (post: CordForumPostJson): void => {
		if (!thread_state.start_edit(post.id)) return;
		edit_draft = new CordTextDraft({ keep: true, text: post.body });
	};
	// as an edit closes, focus in its form goes back to its edit button
	use_cord_edit_focus({
		get_editing: () => thread_state.editing,
		get_form: () => editor_el,
		fallback: (post_id) => focus_post(post_id as Uuid, false)
	});

	// a delete or remove you confirm takes the post's controls with it, and
	// focus left there moves to its tombstone, or to the heading once the
	// thread is gone
	let not_found_el: HTMLElement | undefined = $state.raw();
	const delete_focus = new CordDeleteFocus({
		get_state: (post_id) => {
			const post = thread_state.tree.posts.get(post_id as Uuid);
			return !post ? 'missing' : post.deleted_at === null ? 'standing' : 'deleted';
		},
		get_item: (post_id) => document.getElementById(`post-${post_id}`),
		focus_after: (post_id) => {
			const el = document.getElementById(`post-${post_id}`);
			if (el) el.focus();
			else not_found_el?.focus();
		}
	});
	const confirm_delete = (post: CordForumPostJson): void => {
		delete_focus.confirm(post.id, () => thread_state.delete_post(post.id));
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
		then?: (post: CordForumPostJson, text: string) => void,
		then_held?: () => void
	): CordTextSent => {
		const sent = thread_state.reply(parent_id, text);
		if (!sent.ok) return sent;
		return {
			ok: true,
			keep: true,
			settled: sent.settled.then((settled) => {
				if (settled.ok && settled.post) then?.(settled.post, text);
				// waiting for approval: it shows under its parent, held
				else if (settled.ok) then_held?.();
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
	 * Close the inline form once its reply waits for approval, when it's still
	 * that post's form; it shows under the post, held.
	 */
	const held_inline = (parent_id: Uuid, draft: CordTextDraft) => {
		return (): void => {
			if (replying !== parent_id || reply_draft !== draft) return;
			const focused = !!inline_el?.contains(document.activeElement);
			replying = null;
			if (focused) void tick().then(() => focus_reply_button(parent_id));
		};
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

	/** The post "{n} unread" or "@{n}" last went to, which offers the next, and which went. */
	let landed_on = $state.raw<{ post_id: Uuid; by: 'unread' | 'mention' } | null>(null);
	let next_el: HTMLElement | undefined = $state.raw();
	/** What the post landed on offers: the next mention while one is left, if it came by one, else the next unread. */
	const next_by = $derived(
		landed_on?.by === 'mention' && reading?.mention_count
			? 'mention'
			: reading?.count
				? 'unread'
				: null
	);

	/** Whether a post is below the top of the view, so not yet come to. */
	const is_ahead = (post_id: Uuid): boolean => {
		const el = document.getElementById(`post-${post_id}`);
		return !!el && el.getBoundingClientRect().top > 0;
	};

	/** Go to the next unread post below the view, else to the first, or the same over those that mention you. */
	const go_to_next = (by: 'unread' | 'mention'): void => {
		const next =
			by === 'mention' ? reading?.next_mention(is_ahead) : reading?.next_unread(is_ahead);
		if (!next) return;
		landed_on = { post_id: next, by };
		focus_post(next);
	};
	// its button goes with the last unread post: focus on it stays on its post
	$effect.pre(() => {
		if (!next_by && next_el && next_el === document.activeElement) {
			next_el.closest('article')?.focus({ preventScroll: true });
		}
	});

	// the form at the foot answers the opening post
	const foot_draft = new CordTextDraft();

	/** What was being written here and not posted, which a page that can't post it anymore keeps to copy. */
	const unsent = $derived(
		[
			foot_draft.text,
			replying ? reply_draft.text : '',
			thread_state.editing ? (edit_draft?.text ?? '') : ''
		].filter((text) => !cord_text_is_blank(text))
	);

	/** Turn the thread's `flag` the other way, unless a change is on its way. */
	const toggle = (flag: 'pinned' | 'locked'): void => {
		const on = thread_state.thread?.[flag];
		if (on === undefined || thread_state.thread_update.loading) return;
		void thread_state.update_thread({ [flag]: !on });
	};
</script>

<CordForumBackLink {space} />

{#if thread_state.not_found}
	<h2 tabindex="-1" bind:this={not_found_el}>thread not found</h2>
	<p>{CORD_FORUM_THREAD_NOT_FOUND_MESSAGE}</p>
	{@render kept()}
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
	{#if thread.pinned || thread.locked || manages}
		<div class="row flex-wrap:wrap gap_sm mb_sm">
			{#if thread.pinned || thread.locked}
				<span class="flags text_50 font_size_sm">{to_cord_forum_thread_flags(thread)}</span>
			{/if}
			{#if manages}
				<!-- aria-disabled, not disabled, so a change on its way doesn't take focus off it -->
				<button
					type="button"
					class="sized_sm"
					aria-label="{thread.pinned ? 'unpin' : 'pin'} this thread"
					aria-disabled={thread_state.thread_update.loading || undefined}
					onclick={() => toggle('pinned')}
				>
					{thread.pinned ? 'unpin' : 'pin'}
				</button>
				<button
					type="button"
					class="sized_sm"
					aria-label="{thread.locked ? 'unlock' : 'lock'} this thread"
					aria-disabled={thread_state.thread_update.loading || undefined}
					onclick={() => toggle('locked')}
				>
					{thread.locked ? 'unlock' : 'lock'}
				</button>
			{/if}
		</div>
		{#if thread_state.thread_update.error}
			<p class="negative_60 font_size_sm" role="alert">
				Couldn't change the thread: {format_error(thread_state.thread_update.error)}
			</p>
		{/if}
	{/if}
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
				<CordForumUnreadButton
					count={reading.count}
					mentions={reading.mention_count}
					onpress={() => go_to_next('unread')}
					onmention={() => go_to_next('mention')}
				/>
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
		{@render held_replies(held.replies.get(opening.id) ?? [])}
		{@render held_replies(held.elsewhere)}
		<CordWaitingToast
			words={to_cord_new_replies_words(thread_state.waiting_count)}
			onpress={show_waiting}
		/>
	</div>
	{#if can_reply}
		{#if thread.locked}
			<p class="text_50 font_size_sm">
				This thread is locked: only owners and stewards, you among them, can reply or edit here.
			</p>
		{/if}
		<CordMessageForm
			note={posts_wait_note}
			{mention_candidates}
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
	{:else}
		<p class="locked" tabindex="-1" bind:this={locked_el}>
			This thread is locked, so only the cord's owners and stewards can reply or edit here. You can
			still delete your own posts.
		</p>
		{@render kept()}
	{/if}
	<CordCatchUpNotice
		words={thread_state.catching_up.error
			? `Couldn't load the newest replies: ${format_catch_up_error(thread_state.catching_up.error)}`
			: ''}
	/>
{/if}

<!-- what was being written here and not posted, kept to copy where it can't be posted now -->
{#snippet kept()}
	{#if unsent.length}
		<section class="kept" aria-label="what you were writing">
			<p class="text_50 font_size_sm">
				What you were writing here wasn't posted. It's kept below, to copy before you leave this
				page.
			</p>
			{#each unsent as text, i (i)}
				<textarea readonly rows="4" aria-label="what you were writing">{text}</textarea>
			{/each}
		</section>
	{/if}
{/snippet}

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
		{@render held_replies(held.replies.get(node.post.id) ?? [])}
	</li>
{/snippet}

<!-- your replies waiting, under the post they answer, after its written ones -->
{#snippet held_replies(list: ReadonlyArray<CordHoldJson>)}
	{#if list.length}
		<ul class="replies" aria-label="your replies waiting">
			{#each list as hold (hold.id)}
				<li>
					<CordHeldPost {hold} target={hold_label(hold)} max={CORD_FORUM_POST_MAX} />
				</li>
			{/each}
		</ul>
	{/if}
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
		class:mentions-you={mentions_you(post)}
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
		{#if mentions_you(post)}<span class="sr_only">mentions you:</span>{/if}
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
		{:else if editing_shown(post) && edit_draft}
			<!-- an edit, in the body's place: Ctrl+Enter saves, Escape or cancel closes it -->
			<div class="editor" bind:this={editor_el}>
				{#if post.parent_id === null}
					<CordForumThreadForm
						note={posts_wait_note}
						{mention_candidates}
						send={(title, text) => thread_state.save_edit(text, title)}
						title={thread_state.thread?.title ?? ''}
						body={post.body}
						draft={edit_draft}
						label="edit your opening post and the thread's title"
						submit_label="save"
						pending_label="saving…"
						oncancel={() => thread_state.cancel_edit()}
						autofocus
					/>
				{:else}
					<CordMessageForm
						note={posts_wait_note}
						{mention_candidates}
						draft={edit_draft}
						send={(text) => thread_state.save_edit(text)}
						max={CORD_FORUM_POST_MAX}
						placeholder="your post"
						label="edit your post"
						submit_label="save"
						name="edit"
						oncancel={() => thread_state.cancel_edit()}
						autofocus
						enter_sends={false}
						rows={4}
					/>
				{/if}
			</div>
		{:else}
			{@const segments = mentions.segments(post.body, post.mentions)}
			<p class="body">
				{#if segments}<CordMentionText {segments} />{:else}{post.body}{/if}
			</p>
			{@const held_edit = held.edits.get(post.id)}
			{#if held_edit && !post.deleted_at}
				<CordHeldPost
					hold={held_edit}
					target="your {held_edit.state === 'refused' ? 'edit' : 'waiting edit'} of {post_label(
						post
					)}{held_edit.state === 'refused' ? " that wasn't approved" : ''}"
					max={CORD_FORUM_POST_MAX}
					title={post.parent_id === null
						? (held_edit.title ?? thread_state.thread?.title ?? '')
						: undefined}
				/>
			{/if}
		{/if}
		{#if landed_on?.post_id === post.id && reading && next_by}
			{@const by = next_by}
			<button
				type="button"
				class="next sized_sm"
				bind:this={next_el}
				aria-label={by === 'mention'
					? to_cord_forum_mention_button_label(reading.mention_count)
					: `${reading.count} unread, go to the next`}
				onclick={() => go_to_next(by)}
			>
				{by === 'mention' ? `@${reading.mention_count}` : `${reading.count} unread`}
			</button>
		{/if}
		{#if !post.deleted_at && !editing_shown(post)}
			<div class="controls row gap_xs">
				{#if is_reply && can_reply}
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
				<CordMessageControls
					target={post_label(post)}
					key={post.id}
					onedit={can_edit(post) && !held.edits.has(post.id) ? () => start_edit(post) : undefined}
					ondelete={() => confirm_delete(post)}
					delete_verb={is_own(post) ? 'delete' : can_remove(post) ? 'remove' : null}
					pending={thread_state.post_delete.loading(post.id)}
				/>
			</div>
			{#if delete_error(post)}
				<p class="negative_60 font_size_sm mt_xs mb_0" role="alert">{delete_error(post)}</p>
			{/if}
		{/if}
	</article>
	{#if is_reply && can_reply && replying === post.id}
		<div class="inline-reply" bind:this={inline_el}>
			<CordMessageForm
				note={posts_wait_note}
				{mention_candidates}
				draft={reply_draft}
				send={(text) =>
					send_reply(
						post.id,
						text,
						landed_inline(post.id, reply_draft),
						held_inline(post.id, reply_draft)
					)}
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
	/* a post that mentions you: a rule down its side, a shape, drawn over the
	   mark's tint, which a border would sit under, and inside the focus ring */
	.post.mentions-you {
		padding-left: calc(var(--border_width_3) + var(--space_xs));
	}
	.post.mentions-you::after {
		content: '';
		position: absolute;
		inset-block: 0;
		left: 0;
		border-left: var(--border_width_3) solid var(--ink_50);
		pointer-events: none;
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
	.editor {
		padding: var(--space_xs) 0 var(--space_sm);
	}
	/* room around its focus ring, which a lock that took a form gives it */
	.locked {
		outline-offset: var(--space_xs);
	}
</style>
