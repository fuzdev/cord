<script lang="ts">
	/**
	 * The files a chat message carries, under its body: each read from its
	 * place in the message (`to_cord_chat_attachment_path`), behind the chat
	 * gate, so only someone who sees the space loads it. A post waiting for
	 * approval (`held`) has its files read where held files are
	 * (`to_cord_held_attachment_path`), served to its author and the cord's
	 * owners and stewards alone.
	 *
	 * A raster image the server serves inline
	 * (`CORD_ATTACHMENT_INLINE_CONTENT_TYPES`) shows as one, loaded
	 * lazily at a bounded height, its `alt` its name (isolated, as a chosen
	 * name inside an attribute is), linking to the file at full size. Any other
	 * file is a chip that downloads it: its name in its own bidi isolate and
	 * its size in words. Each link is named for its file and its message
	 * ("download … from bea's message from …"). A deleted message carries
	 * none, so a tombstone shows nothing here.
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
		/** The message, or with `held` the post waiting for approval. */
		message_id: Uuid;
		/** Whether it's a post waiting for approval, whose files are read where held files are. */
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
