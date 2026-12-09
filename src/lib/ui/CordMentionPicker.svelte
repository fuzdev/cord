<script lang="ts">
	/**
	 * The members a message form offers for the `@username` being typed: a
	 * listbox above the field, and a status that says how many there are.
	 * `CordMessageForm` owns the field, the keys, and which option is active
	 * (named on the field by `aria-activedescendant`), so focus never leaves
	 * the field: a press on an option keeps it there, hovering one makes it
	 * active, and a click picks it.
	 *
	 * The list is a manual popover, in the top layer, placed from the field's
	 * box with `position: fixed`: above it, or below where there's no room
	 * above and more below, re-measured every frame while open, so it follows
	 * the field however it moves, hanging from the part of the field a box
	 * that clips it (the log, or the window) leaves in view, and hidden while
	 * none is, telling the form (`onshown`) so it offers nothing unseen. An
	 * edit's form sits inside the log's scroll box, which would clip a list
	 * positioned inside it. It stays in the form's DOM, under an
	 * `aria-live="off"` wrapper, so a form inside the live log doesn't read
	 * its options aloud; the status, a live region of its own, says the count
	 * as the list opens or its count changes.
	 *
	 * @module
	 */

	import type { Attachment } from 'svelte/attachments';

	import type { CordMentionCandidate } from './cord_mention_picker.ts';

	const {
		id,
		to_option_id,
		candidates,
		active,
		open,
		anchor,
		onpick,
		onactive,
		onshown
	}: {
		/** The listbox's id, which the field's `aria-controls` names. */
		id: string;
		/** The id of the option at `index`, which the field's `aria-activedescendant` names. */
		to_option_id: (index: number) => string;
		candidates: ReadonlyArray<CordMentionCandidate>;
		/** The active option's index. */
		active: number;
		/** Whether the list is up: mounted and placed, though out of view while its field is. */
		open: boolean;
		/** The field the list is placed against. */
		anchor: HTMLElement | undefined;
		/** Pick the option at `index`. */
		onpick: (index: number) => void;
		/** Make the option at `index` active. */
		onactive: (index: number) => void;
		/**
		 * Told whether the open list is in view, as it's first placed and each
		 * time that changes: out of view while its field is.
		 */
		onshown?: (shown: boolean) => void;
	} = $props();

	// whether the open list is in view, for the status
	let shown = $state.raw(true);

	/** A member's display name, unless it only repeats their username. */
	const to_shown_name = (candidate: CordMentionCandidate): string | null =>
		candidate.display_name &&
		candidate.display_name.toLowerCase() !== candidate.username.toLowerCase()
			? candidate.display_name
			: null;

	/** The space between the field and the list, in pixels. */
	const GAP = 4;

	const status = $derived(
		open && shown
			? `${candidates.length} ${candidates.length === 1 ? 'person' : 'people'} to mention, Up and Down to choose, Enter to pick`
			: ''
	);

	/** The boxes that clip `el`: its ancestors that scroll or hide their overflow. */
	const to_clipping_ancestors = (el: HTMLElement): Array<HTMLElement> => {
		const found: Array<HTMLElement> = [];
		for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
			const { overflowX, overflowY } = getComputedStyle(a);
			if (overflowX !== 'visible' || overflowY !== 'visible') found.push(a);
		}
		return found;
	};

	const place: Attachment<HTMLElement> = (el) => {
		const field = anchor;
		if (!field) return;
		if (el.showPopover && !el.matches(':popover-open')) el.showPopover();
		const clipping = to_clipping_ancestors(field);
		let last = '';
		let was_hidden: boolean | null = null;
		// every frame while open, so the list follows the field however it
		// moves: a scroll, a resize, or the page's own layout (a message pushed
		// in above a young chat's form, the options changing)
		const measure = (): void => {
			// the part of the field in view: a box that clips it (an edit's, the
			// log) can scroll some of it away, and the list hangs from what's
			// left, hiding once none is, rather than sitting over whatever's there
			const viewport_width = document.documentElement.clientWidth;
			const viewport_height = document.documentElement.clientHeight;
			// the window clips it too: the document scrolls
			const rect = field.getBoundingClientRect();
			let top = Math.max(rect.top, 0);
			let bottom = Math.min(rect.bottom, viewport_height);
			let left = Math.max(rect.left, 0);
			let right = Math.min(rect.right, viewport_width);
			for (const a of clipping) {
				const box = a.getBoundingClientRect();
				top = Math.max(top, box.top);
				bottom = Math.min(bottom, box.bottom);
				left = Math.max(left, box.left);
				right = Math.min(right, box.right);
			}
			const hidden = bottom <= top || right <= left;
			const height = el.offsetHeight;
			const below = top < height + GAP && viewport_height - bottom > top;
			const key = `${left}:${below}:${below ? bottom : top}:${viewport_width}:${viewport_height}:${hidden}`;
			if (key === last) return;
			last = key;
			// the room to its right, short of any classic scrollbar
			el.style.setProperty('--room', `${viewport_width - left}px`);
			el.style.left = `${left}px`;
			el.style.top = below ? `${bottom + GAP}px` : 'auto';
			el.style.bottom = below ? 'auto' : `${viewport_height - top + GAP}px`;
			el.style.visibility = hidden ? 'hidden' : '';
			if (hidden !== was_hidden) {
				was_hidden = hidden;
				shown = !hidden;
				onshown?.(!hidden);
			}
		};
		const tick = (): void => {
			measure();
			frame = requestAnimationFrame(tick);
		};
		measure();
		let frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	};

	// the active option stays in view as the keys move it
	let list_el: HTMLElement | undefined = $state.raw();
	$effect(() => {
		if (!open || !list_el) return;
		const option = list_el.querySelector(`#${CSS.escape(to_option_id(active))}`);
		// jsdom has no `scrollIntoView`
		option?.scrollIntoView?.({ block: 'nearest' });
	});
</script>

<div aria-live="off">
	{#if open}
		<!-- the field keeps the focus and the keys; a press here doesn't take it -->
		<ul
			{id}
			class="mention-picker unstyled pane sized_sm"
			role="listbox"
			aria-label="members"
			popover="manual"
			bind:this={list_el}
			{@attach place}
			onmousedown={(e) => e.preventDefault()}
		>
			{#each candidates as candidate, index (candidate.username)}
				{@const name = to_shown_name(candidate)}
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<li
					id={to_option_id(index)}
					role="option"
					aria-selected={index === active}
					class="menuitem gap_sm"
					class:selected={index === active}
					onmousemove={() => {
						if (index !== active) onactive(index);
					}}
					onclick={() => onpick(index)}
				>
					{#if name}
						<span class="name">{name}</span>
					{/if}
					<span class:text_50={!!name}>@{candidate.username}</span>
				</li>
			{/each}
		</ul>
	{/if}
</div>
<div class="sr_only" role="status">{status}</div>

<style>
	.mention-picker {
		/* the UA popover style centers it in the viewport; the attachment places it */
		position: fixed;
		inset: auto;
		margin: 0;
		padding: var(--space_xs3) 0;
		min-width: var(--distance_xs);
		max-width: min(var(--distance_sm), var(--room, 100vw));
		max-height: 50svh;
		overflow: auto;
		color: inherit;
	}
	/* the active option is outlined, a mark beyond the background's shade,
	   and hovering another only lightens it, short of the active one */
	.mention-picker .selected {
		outline: var(--outline_width_focus) solid var(--accent_50);
		outline-offset: calc(-1 * var(--outline_width_focus));
	}
	.mention-picker .menuitem:not(.selected):hover {
		background-color: var(--ink_05);
	}
	@media (forced-colors: active) {
		.mention-picker .selected {
			outline-color: Highlight;
		}
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
