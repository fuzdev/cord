<script lang="ts">
	/**
	 * The button that says what has come in since a page was last put in
	 * order, and puts it there when pressed: a forum thread's new replies, and
	 * a forum's new threads and activity. The page holds them back so nothing
	 * moves under its reader, and this is how they ask for them.
	 *
	 * It sits at the bottom of the view over the content, and keeps a place of
	 * its own where the page renders it, below what it speaks for: scrolled
	 * that far, it rests there, above whatever follows (a thread's reply
	 * form). The place is there whether or not the button is, so nothing moves
	 * as it comes and goes. A control that has focus is never under it: it
	 * moves up above the control's form, or the control alone where the form
	 * leaves no room, and hides while neither leaves any
	 * (`to_cord_toast_lift`). It's narrower than its column, which leaves the
	 * app shell's sidebar toggle clear in the bottom-left corner.
	 *
	 * A press leaves focus where it is until the page moves it, so a toast
	 * lifted off a field doesn't drop from under the pointer as the field
	 * loses focus. It doesn't move while it's pressed, and a press that ends
	 * where it began counts even when the page moved the button meanwhile (a
	 * reply form closing above it, its words growing).
	 *
	 * `words` are announced politely as they change, from a live region that
	 * stays mounted while they're empty, so render this for as long as the
	 * page could have something waiting, and not only once it does. The
	 * button goes with its words; focus on it then moves to its place, for the
	 * page to take on to what it put in order.
	 *
	 * @module
	 */

	import { on } from 'svelte/events';
	import { swallow } from '@fuzdev/fuz_util/dom.ts';

	import { to_cord_toast_lift } from './cord_waiting_toast.ts';

	const {
		words,
		onpress
	}: {
		/** What's waiting, as the button's words; empty for nothing. */
		words: string;
		/** Puts it in place. */
		onpress: () => void;
	} = $props();

	/** The least space between the toast and the focused control, in pixels. */
	const GAP = 8;

	const CONTROL_SELECTOR =
		'input, textarea, select, button, a[href], summary, audio, video, [contenteditable]';

	let place_el: HTMLElement | undefined = $state.raw();
	let button_el: HTMLButtonElement | undefined = $state.raw();
	/** How far up it has moved, in pixels, or `null` while there's no room for it. */
	let lift: number | null = $state.raw(0);

	const shown = $derived(words !== '');

	/**
	 * Where the button was as a press on it began, until the click that ends
	 * it, or until that press can't end in one: let go elsewhere, turned into
	 * a swipe, or followed by another.
	 */
	let pressed_box: DOMRect | null = null;
	/** Whether a pointer is down on the button, which holds it in place. */
	let pressing = false;

	/** Move clear of the focused control. */
	const avoid_focused = (): void => {
		if (!button_el || pressing) return;
		const active = document.activeElement;
		if (!active || button_el.contains(active) || !active.matches(CONTROL_SELECTOR)) {
			lift = 0;
			return;
		}
		// measured where it rests
		const { top, bottom, left, right } = button_el.getBoundingClientRect();
		const moved = lift ?? 0;
		const rest = { top: top + moved, bottom: bottom + moved, left, right };
		const form = active.closest('form');
		lift =
			(form && to_cord_toast_lift(rest, form.getBoundingClientRect(), GAP)) ??
			to_cord_toast_lift(rest, active.getBoundingClientRect(), GAP);
	};

	/** Whether the pointer is over where the button was as the press began. */
	const is_over_pressed = ({ clientX: x, clientY: y }: MouseEvent): boolean =>
		!!pressed_box &&
		x >= pressed_box.left &&
		x <= pressed_box.right &&
		y >= pressed_box.top &&
		y <= pressed_box.bottom;

	/** Take a press whose click missed the button, moved from under a pointer that hasn't. */
	const finish_press = (e: MouseEvent): void => {
		const over = is_over_pressed(e);
		pressed_box = null;
		// the button's own clicks, a keyboard's and a screen reader's among them, are its `onclick`'s
		if (!over || !e.detail || (e.target instanceof Node && button_el?.contains(e.target))) return;
		// a tap's click lands on whatever the move put under the finger
		swallow(e);
		onpress();
	};

	// while it shows, follow everything that could put it over the control
	$effect(() => {
		if (!button_el) return;
		let frame: number | null = null;
		const schedule = (): void => {
			frame ??= requestAnimationFrame(() => {
				frame = null;
				avoid_focused();
			});
		};
		// a press is over once a new one begins, however the last one ended,
		// ahead of the button's own `pointerdown`
		const forget_press = (): void => {
			pressing = false;
			pressed_box = null;
		};
		const release = (e: PointerEvent): void => {
			pressing = false;
			if (!is_over_pressed(e)) pressed_box = null;
			schedule();
		};
		const cancel = (): void => {
			forget_press();
			schedule();
		};
		const cleanups = [
			on(window, 'scroll', schedule, { passive: true }),
			on(window, 'resize', schedule),
			on(document, 'focusin', schedule),
			on(document, 'focusout', schedule),
			on(document, 'pointerdown', forget_press, { capture: true }),
			on(window, 'pointerup', release, { capture: true }),
			on(window, 'pointercancel', cancel, { capture: true }),
			on(document, 'click', finish_press, { capture: true })
		];
		// a form that grows, or anything that moves the page
		const observer = new ResizeObserver(schedule);
		observer.observe(document.body);
		return () => {
			if (frame !== null) cancelAnimationFrame(frame);
			for (const cleanup of cleanups) cleanup();
			observer.disconnect();
			lift = 0;
			forget_press();
		};
	});

	// read before the button goes, which would drop its focus to the page
	$effect.pre(() => {
		if (!shown && button_el && button_el === document.activeElement) {
			place_el?.focus({ preventScroll: true });
		}
	});
</script>

<div role="status" class="sr_only">{words}</div>
<div class="place" bind:this={place_el} tabindex="-1">
	{#if shown}
		<button
			type="button"
			class="toast"
			bind:this={button_el}
			style:translate={lift ? `0 ${-lift}px` : undefined}
			style:visibility={lift === null ? 'hidden' : undefined}
			onpointerdown={(e) => {
				// a second finger or another button never ends in a click
				if (!e.isPrimary || e.button !== 0) return;
				pressing = true;
				pressed_box = e.currentTarget.getBoundingClientRect();
			}}
			onmousedown={(e) => e.preventDefault()}
			onclick={onpress}
		>
			{words}
		</button>
	{/if}
</div>

<style>
	.place {
		position: sticky;
		bottom: var(--space_sm);
		/* over the content, under the shell's sidebar and its toggle */
		z-index: 1;
		display: flex;
		justify-content: center;
		height: var(--input_height);
		margin-block: var(--space_sm);
		pointer-events: none;
		outline: none;
	}
	.toast {
		/* the button's own fills, opaque, since it lies over words */
		--button_fill: color-mix(in oklab, var(--shade_50) 8%, var(--shade_00));
		--button_fill_hover: color-mix(in oklab, var(--shade_50) 16%, var(--shade_00));
		--button_fill_active: color-mix(in oklab, var(--shade_50) 24%, var(--shade_00));
		max-width: calc(100% - 2 * var(--input_height));
		box-shadow: var(--pane_shadow);
		pointer-events: auto;
		animation: toast-in var(--duration_2, 0s) ease-out;
	}
	@keyframes toast-in {
		from {
			opacity: 0;
		}
	}
</style>
