<script lang="ts">
	/**
	 * The small ring beside someone online. It's hidden from screen readers, so put
	 * the word "online" with it, as a heading or beside the name. A ring, not the
	 * filled dot the rail marks unread by, so the two differ by shape.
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
