<script lang="ts">
	/**
	 * The files a chat message or a held post carries, under its body. A raster
	 * image the server serves inline (`CORD_ATTACHMENT_INLINE_CONTENT_TYPES`)
	 * shows as one, loaded lazily at a fixed height, linking to the file. Any
	 * other file is a chip with its name and size that downloads it.
	 *
	 * @module
	 */

	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

	import {
		to_cord_chat_attachment_path,
		to_cord_held_attachment_path,
		type CordChatAttachmentJson
	} from '../cord_action_specs.ts';
	import { cord_attachment_is_inline, to_cord_file_size_words } from './cord_attachments.ts';
	import { to_cord_isolated } from './cord_names.ts';

	const {
		attachments,
		cord_id,
		space_id,
		message_id,
		held = false,
		message_label
	}: {
		attachments: ReadonlyArray<CordChatAttachmentJson>;
		cord_id: Uuid;
		space_id: Uuid;
		/** The message, or with `held` the held post. */
		message_id: Uuid;
		/**
		 * Whether it's a held post, whose files only its author and the cord's
		 * owners and stewards can read (`to_cord_held_attachment_path`).
		 */
		held?: boolean;
		/** The message as its controls name it ("your message from …"), for each link's name. */
		message_label: string;
	} = $props();
</script>

{#if attachments.length}
	<ul class="attachments unstyled row_wrap gap_xs mt_xs mb_0">
		{#each attachments as attachment (attachment.ordinal)}
			{@const href = held
				? to_cord_held_attachment_path(cord_id, space_id, message_id, attachment.ordinal)
				: to_cord_chat_attachment_path(cord_id, space_id, message_id, attachment.ordinal)}
			{@const name = to_cord_isolated(attachment.name)}
			{@const size = to_cord_file_size_words(attachment.size)}
			<li>
				{#if cord_attachment_is_inline(attachment.content_type)}
					<a
						class="image"
						{href}
						target="_blank"
						rel="noopener"
						aria-label="open {name}, {size}, from {message_label}"
						title={attachment.name}
					>
						<img src={href} alt={name} loading="lazy" />
					</a>
				{:else}
					<a
						class="file"
						{href}
						download={attachment.name}
						aria-label="download {name}, {size}, from {message_label}"
					>
						<span aria-hidden="true">⤓</span>
						<bdi class="name">{attachment.name}</bdi>
						<span class="text_50 font_size_sm">{size}</span>
					</a>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

<style>
	/* an image at a fixed height, so a lazy load doesn't shift the log */
	.image {
		display: block;
	}
	.image img {
		display: block;
		height: 10lh;
		max-width: 100%;
		object-fit: contain;
		border-radius: var(--border_radius_xs);
	}
	/* a download: a bordered chip, its shape not its colour */
	.file {
		display: inline-flex;
		align-items: baseline;
		gap: var(--space_xs);
		padding: var(--space_xs) var(--space_sm);
		border: var(--border_width_2) solid var(--border_color_30);
		border-radius: var(--border_radius_xs);
		max-width: 100%;
	}
	.name {
		overflow-wrap: anywhere;
	}
</style>
