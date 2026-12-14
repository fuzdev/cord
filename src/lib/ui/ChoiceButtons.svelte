<script lang="ts" generics="T">
	/**
	 * A pick of one from a few, every option a button in view, for what a
	 * `select` would hide behind a click. The buttons share rows while they
	 * fit, or with `stacked` take one each, for names too long to share.
	 *
	 * @module
	 */

	const {
		label,
		options,
		value,
		onselect,
		stacked = false,
		disabled = false
	}: {
		/** What's being picked, shown above the buttons. */
		label: string;
		/** The options, each `value` unique. */
		options: ReadonlyArray<{ value: T; label: string }>;
		/** The picked option's value, compared by identity; with no match, none is picked. */
		value: T;
		/** Called with an option's value when it's clicked, unless it's picked already. */
		onselect: (value: T) => void;
		/** Whether each button takes a row of its own. */
		stacked?: boolean;
		disabled?: boolean;
	} = $props();

	const id = $props.id();
</script>

<!-- a group, not a label, since a click on a label would press its first button -->
<div role="group" aria-labelledby={id}>
	<div class="title" class:disabled {id}>{label}</div>
	<div class="options" class:stacked>
		{#each options as option (option.value)}
			{@const selected = option.value === value}
			<button
				type="button"
				class:selected
				aria-pressed={selected}
				{disabled}
				onclick={() => {
					if (!selected) onselect(option.value);
				}}
			>
				{option.label}
			</button>
		{/each}
	</div>
</div>

<style>
	/* quieter than a legend, which often names the thing these belong to */
	.title {
		margin-bottom: var(--space_xs2);
		color: var(--text_70);
	}
	.title.disabled {
		color: var(--text_disabled);
	}
	.options {
		display: grid;
		/* `em`, so an option's words fit whatever the root's size */
		grid-template-columns: repeat(auto-fit, minmax(6.5em, 1fr));
		gap: var(--space_xs);
	}
	.options.stacked {
		grid-template-columns: 1fr;
	}
	/* narrow, so the short options share rows */
	.options button {
		min-width: 0;
		padding-inline: var(--space_xs);
	}
	.options.stacked button {
		justify-content: start;
		padding-inline: var(--space_md);
		text-align: left;
		overflow-wrap: anywhere;
	}
</style>
