/**
 * The rules for a chat message's files on the client, apart from the state
 * that uploads them (`cord_attachment_uploads.svelte.ts`) so they can be
 * tested alone: what a file may be added as (`to_cord_attachment_check`, the
 * server's limits and name rule through their twins), the content type it's
 * declared as, whether it shows inline, and the words a picker and a log
 * show for one.
 *
 * A file's name is one its owner chose, so it's set apart from the app's
 * words wherever it's built into a string (`to_cord_isolated`).
 *
 * @module
 */

import { is, parse } from '@fuzdev/fuz_schema/schema.ts';

import {
	CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES,
	CORD_CHAT_ATTACHMENT_MAX,
	CORD_CHAT_ATTACHMENT_NAME_MAX,
	CORD_CHAT_ATTACHMENT_SIZE_MAX,
	CordChatAttachmentContentType,
	CordChatAttachmentName
} from '../cord_action_specs.ts';
import { to_cord_isolated } from './cord_names.ts';

/** The content type a file is declared as when the browser names none, or one the server wouldn't take. */
export const CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK = 'application/octet-stream';

/** `CORD_CHAT_ATTACHMENT_SIZE_MAX` in megabytes, as the words say it. */
const SIZE_MAX_MB = CORD_CHAT_ATTACHMENT_SIZE_MAX / (1024 * 1024);

/**
 * The content type a file is declared as: the browser's, lowercased, when
 * the server's rule (`CordChatAttachmentContentType`) takes it, else
 * `CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK`, so an odd or missing type never
 * refuses a file.
 *
 * @param type - the browser's `File.type`, empty when it doesn't know
 */
export const to_cord_attachment_content_type = (type: string): string => {
	const lowered = type.toLowerCase();
	return is(CordChatAttachmentContentType, lowered)
		? lowered
		: CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK;
};

/**
 * Whether a file of `content_type` is served inline as an image
 * (`CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES`); every other type is a
 * download.
 */
export const cord_attachment_is_inline = (content_type: string): boolean =>
	(CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES as ReadonlyArray<string>).includes(content_type);

/**
 * A file's size in words: bytes under a kilobyte, else kilobytes or
 * megabytes to one place, a whole number without its `.0`.
 *
 * @param size - in bytes
 */
export const to_cord_file_size_words = (size: number): string => {
	if (size < 1024) return size === 1 ? '1 byte' : `${size} bytes`;
	const [value, unit] = size < 1024 * 1024 ? [size / 1024, 'KB'] : [size / (1024 * 1024), 'MB'];
	const rounded = value.toFixed(1);
	return `${rounded.endsWith('.0') ? rounded.slice(0, -2) : rounded} ${unit}`;
};

/** A file as the picker reads it: what the browser says of it. */
export interface CordAttachmentFileInfo {
	readonly name: string;
	readonly size: number;
	readonly type: string;
}

/** What a file is added as: its name as the server will store it, and its content type. */
export interface CordAttachmentAccepted {
	name: string;
	content_type: string;
}

/**
 * Whether a file may be added beside `count` others, and as what: refused
 * past `CORD_CHAT_ATTACHMENT_MAX` files, over `CORD_CHAT_ATTACHMENT_SIZE_MAX`
 * bytes, or with a name the server's rule (`CordChatAttachmentName`, the
 * cord name rules) refuses, each in words naming the file; else its name,
 * trimmed as the rule trims it, and its content type
 * (`to_cord_attachment_content_type`).
 *
 * @param file - what the browser says of the file
 * @param count - how many files are already on the message
 */
export const to_cord_attachment_check = (
	file: CordAttachmentFileInfo,
	count: number
): { ok: true; value: CordAttachmentAccepted } | { ok: false; message: string } => {
	const name = to_cord_isolated(file.name);
	if (count >= CORD_CHAT_ATTACHMENT_MAX) {
		return {
			ok: false,
			message: `${name} wasn't added. A message carries up to ${CORD_CHAT_ATTACHMENT_MAX} files.`
		};
	}
	if (file.size > CORD_CHAT_ATTACHMENT_SIZE_MAX) {
		return {
			ok: false,
			message: `${name} is too big to attach. A file is up to ${SIZE_MAX_MB} MB.`
		};
	}
	const parsed = parse(CordChatAttachmentName, file.name);
	if (!parsed.ok) {
		return {
			ok: false,
			message: `${name} can't be attached under that name. Rename it and add it again: a file name is up to ${CORD_CHAT_ATTACHMENT_NAME_MAX} characters, with no invisible, control, or line-breaking characters.`
		};
	}
	return {
		ok: true,
		value: { name: parsed.value, content_type: to_cord_attachment_content_type(file.type) }
	};
};
