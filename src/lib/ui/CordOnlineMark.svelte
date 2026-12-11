<script lang="ts">
	/**
	 * The small ring beside someone online, in the rail's roster and on the
	 * members tab: never on its own, since a ring means nothing by itself.
	 * The word "online" goes with it, as a heading over the rail's list or
	 * beside a member's name, so it's hidden from screen readers. It takes
	 * the text's own colour, and is a ring, not the filled dot the rail marks
	 * a cord with something unread by, so the two differ by shape.
	 *
	 * @module
	 */
</script>

<span class="online-mark" aria-hidden="true"></span>

<style>
	.online-mark {
		display: inline-block;
		flex-shrink: 0;
		width: var(--space_sm);
		height: var(--space_sm);
		border: var(--border_width_2) solid currentColor;
		border-radius: 50%;
	}
</style>
