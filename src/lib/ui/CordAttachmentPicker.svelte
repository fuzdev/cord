<script lang="ts">
	/**
	 * A chat form's files before its message is sent: an "attach files"
	 * button opening the browser's picker (several at once), then a chip per
	 * file over a `CordAttachmentUploads`. A drop onto the form and a paste of
	 * files into its field add files too; `CordMessageForm` takes those and
	 * hands them to the same `add`.
	 *
	 * Each chip shows an image's preview (from an object URL the uploads
	 * state revokes when the file goes; decorative, since the name follows),
	 * the file's name in its own bidi isolate, its size in words, and where it
	 * stands: a progress bar while it uploads, words while it waits on another
	 * upload or has uploaded, and a failure's words with a "try again" control.
	 * Its control takes it off, named for the file, its visible word first
	 * ("cancel uploading …" while it's on its way, "remove … from this
	 * message" after), and so is "try again" ("try again to upload …").
	 * Adding is off while the message sends (`adding_disabled`); the files'
	 * own controls only once its create is on its way (`locked`). The words
	 * for files the picker left out (too many, too big, a name the server
	 * won't take) show under the chips as an alert. Nothing here relies on
	 * colour: a failed file says so in words.
	 *
	 * @module
	 */

	import {
		CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS,
		use_format_cord_error
	} from './cord_errors.ts';
	import { to_cord_file_size_words } from './cord_attachments.ts';
	import { to_cord_isolated } from './cord_names.ts';
	import type {
		CordAttachmentPending,
		CordAttachmentUploads
	} from './cord_attachment_uploads.svelte.ts';

	const {
		uploads,
		adding_disabled = false,
		locked = false
	}: {
		uploads: CordAttachmentUploads;
		/** Whether no file may be added now, as while their message sends. */
		adding_disabled?: boolean;
		/**
		 * Whether the files are fixed now, none taken off or tried again, as
		 * once their message's create is on its way.
		 */
		locked?: boolean;
	} = $props();

	const format_error = use_format_cord_error(CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS);

	let input_el: HTMLInputElement | undefined = $state.raw();

	const on_change = (): void => {
		if (!input_el?.files) return;
		uploads.add(Array.from(input_el.files));
		// the same file can be picked again after it's taken off
		input_el.value = '';
	};

	const remove_label = (file: CordAttachmentPending): string =>
		file.status === 'uploaded' || file.status === 'failed'
			? `remove ${to_cord_isolated(file.name)} from this message`
			: `cancel uploading ${to_cord_isolated(file.name)}`;
</script>

<div class="picker">
	<input type="file" multiple hidden tabindex="-1" bind:this={input_el} onchange={on_change} />
	<button
		type="button"
		class="sized_sm"
		disabled={adding_disabled}
		onclick={() => input_el?.click()}
	>
		attach files
	</button>
	{#if uploads.files.length}
		<ul class="files unstyled row_wrap gap_xs mt_xs mb_0" aria-label="files to send">
			{#each uploads.files as file (file.key)}
				{@const name = to_cord_isolated(file.name)}
				<li class="file">
					{#if file.preview_url}
						<img class="preview" src={file.preview_url} alt="" />
					{/if}
					<div class="details">
						<bdi class="name">{file.name}</bdi>
						<span class="text_50 font_size_sm">{to_cord_file_size_words(file.size)}</span>
						{#if file.status === 'uploading'}
							<progress
								value={file.loaded}
								max={Math.max(file.size, 1)}
								aria-label="uploading {name}"
							></progress>
						{:else if file.status === 'queued'}
							<span class="text_50 font_size_sm">waiting to upload</span>
						{:else if file.status === 'waiting'}
							<span class="text_50 font_size_sm">waiting for another upload to finish</span>
						{:else if file.status === 'uploaded'}
							<span class="text_50 font_size_sm">uploaded</span>
						{:else}
							<span class="negative_60 font_size_sm" role="alert">
								not uploaded: {format_error(file.error)}
							</span>
						{/if}
					</div>
					<div class="row gap_xs">
						{#if file.status === 'failed'}
							<button
								type="button"
								class="sized_sm"
								aria-label="try again to upload {name}"
								disabled={locked}
								onclick={() => uploads.retry(file.key)}
							>
								try again
							</button>
						{/if}
						<button
							type="button"
							class="sized_sm plain"
							aria-label={remove_label(file)}
							title={remove_label(file)}
							disabled={locked}
							onclick={() => uploads.remove(file.key)}
						>
							{file.status === 'uploaded' || file.status === 'failed' ? 'remove' : 'cancel'}
						</button>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
	{#if uploads.refusals.length}
		<div role="alert">
			{#each uploads.refusals as refusal, i (i)}
				<p class="negative_60 font_size_sm mt_xs mb_0">{refusal}</p>
			{/each}
		</div>
	{/if}
</div>

<style>
	.picker {
		margin-block: var(--space_xs);
	}
	/* a file: a bordered box, its preview, its words, its controls */
	.file {
		display: flex;
		align-items: center;
		gap: var(--space_xs);
		padding: var(--space_xs);
		border: var(--border_width_2) solid var(--border_color_30);
		border-radius: var(--border_radius_xs);
		max-width: 100%;
	}
	.details {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.name {
		overflow-wrap: anywhere;
	}
	.preview {
		height: 3lh;
		width: 3lh;
		object-fit: cover;
		border-radius: var(--border_radius_xs);
	}
</style>
