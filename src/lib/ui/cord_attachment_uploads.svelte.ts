/**
 * The files a chat space's form carries before its message is sent: each
 * one checked as it's added, uploaded, and held by the hash the server
 * answered until the message lands.
 *
 * A chat space's page (`CordChatSpace.svelte`) builds one for its space and
 * hands it to its `CordAttachmentPicker`. `add` takes files from the picker's
 * button, a drop, or a paste, checking each first (`cord_attachments.ts`:
 * the count, the size, the name rule, the content type, which falls back to
 * `application/octet-stream`): one refused is left out, with words naming it
 * in `refusals`, and the rest join `files` as `queued`. An image the log
 * would show inline gets a preview URL, revoked when the file goes.
 *
 * **Uploading.** Files upload one at a time, in the order added, over the
 * injected `CordAttachmentTransport` (`create_cord_attachment_xhr_transport`
 * in a browser): the raw bytes to `POST /api/attachments` with the cord, the
 * space, the name, and the content type in the query. The server takes one
 * upload per account at a time, across every tab and actor, so a refusal
 * for that (`cord_chat_attachment_upload_busy`, a `429`, or a `503` when the
 * server is at its own bound) isn't a failure: the file goes back to
 * `waiting`, nothing else starts, and it's tried again after the server's
 * `Retry-After`, else after a wait that grows from
 * `CORD_ATTACHMENT_BUSY_RETRY_DELAY` to `CORD_ATTACHMENT_BUSY_RETRY_DELAY_MAX`,
 * for as long as the file stays. An upload names no acting actor, as no cord
 * request from this client does, so the server reads it as the same actor
 * the message's create will be, which only it may then name the file as
 * (the server's possession rule). Progress shows as `loaded`; `remove` takes
 * a file off, aborting its upload. Any other refusal, or no answer, leaves
 * the file `failed` with a `RequestError`, which a component words
 * through `cord_errors.ts` (`CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS`),
 * until `retry` queues it again.
 *
 * **Sending.** `ready` waits until no file is still on its way, then answers
 * the files as the message's create names them (`hash`, `name`,
 * `content_type`), or, with a file `failed`, words for why the message can't
 * go. The message's nonce (`take_nonce`) is kept here with its files and
 * the text it was sent with, until `clear` or until the form changes (a
 * file added or taken off, other text), so a
 * send that failed or whose outcome is unknown is sent again under the same
 * key with the same hashes, nothing uploaded twice; the server answers a
 * repeat with the message it first wrote. `clear`, once the message lands,
 * takes every file off and starts a fresh nonce, as `landed` does when a
 * message under the nonce turns up some other way (a send whose outcome was
 * unknown, found written). `reupload` sends every uploaded file again, for a
 * create the server refused as naming a file it doesn't hold as the
 * uploader's. A busy server's `Retry-After` is never waited less than
 * `CORD_ATTACHMENT_BUSY_RETRY_DELAY`. `dispose`, as the page closes, aborts
 * what's on its way, settles a waiting `ready` as not sent, and stops.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';
import { ERROR_RATE_LIMIT_EXCEEDED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { parse } from '@fuzdev/fuz_schema/schema.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import {
	CORD_CHAT_ATTACHMENTS_PATH,
	CordChatAttachmentUploadOutput,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY,
	type CordChatAttachmentInput
} from '../cord_action_specs.ts';
import { cord_attachment_is_inline, to_cord_attachment_check } from './cord_attachments.ts';
import {
	CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE
} from './cord_errors.ts';

/** The first wait before a busy upload is tried again, in milliseconds, absent a `Retry-After`. */
export const CORD_ATTACHMENT_BUSY_RETRY_DELAY = 1_000;

/** The longest wait between a busy upload's tries, in milliseconds, absent a `Retry-After`. */
export const CORD_ATTACHMENT_BUSY_RETRY_DELAY_MAX = 10_000;

/** A file as the browser hands it over: its bytes, and its name. */
export interface CordAttachmentSource extends Blob {
	readonly name: string;
}

/** One upload, as `CordAttachmentTransport` sends it. */
export interface CordAttachmentUploadRequest {
	cord_id: Uuid;
	space_id: Uuid;
	name: string;
	content_type: string;
	body: Blob;
	/** Called as the bytes go, with how many have. */
	on_progress: (loaded: number) => void;
	/** Aborts the upload; the transport may reject or answer anything after. */
	signal: AbortSignal;
}

/** What an upload was answered. */
export interface CordAttachmentUploadAnswer {
	/** The HTTP status, `0` when no answer came. */
	status: number;
	/** The answer's JSON body, `null` when it had none or it didn't parse. */
	body: unknown;
	/** The `Retry-After` header in seconds, `null` without one. */
	retry_after: number | null;
}

/** Sends one file's bytes to the server. */
export type CordAttachmentTransport = (
	request: CordAttachmentUploadRequest
) => Promise<CordAttachmentUploadAnswer>;

/** Makes and revokes the URLs an image's preview shows from. */
export interface CordAttachmentObjectUrls {
	create: (blob: Blob) => string;
	revoke: (url: string) => void;
}

/** The clock's timers a busy upload's wait runs on. */
export interface CordAttachmentTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

const default_timers: CordAttachmentTimers = {
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * Where a file stands: `queued` for its turn, `uploading`, `waiting` while
 * the server is busy with another of the account's uploads, `uploaded`, or
 * `failed`.
 */
export type CordAttachmentStatus = 'queued' | 'uploading' | 'waiting' | 'uploaded' | 'failed';

/** A file the form carries. */
export interface CordAttachmentPending {
	/** Stable for the file's life here. */
	key: number;
	source: CordAttachmentSource;
	/** The name it's stored under: the file's, as the name rule trims it. */
	name: string;
	content_type: string;
	size: number;
	/** Whether the log will show it as an image. */
	inline: boolean;
	/** The URL its preview shows from, for an inline image when previews are on; else `null`. */
	preview_url: string | null;
	status: CordAttachmentStatus;
	/** How many of its bytes have gone. */
	loaded: number;
	/** The hash the server answered, once `uploaded`. */
	hash: CordChatAttachmentUploadOutput['hash'] | null;
	/** Why it `failed`, else `null`. */
	error: RequestError | null;
}

/** What `CordAttachmentUploads` needs. */
export interface CordAttachmentUploadsOptions {
	transport: CordAttachmentTransport;
	/** The space's cord. */
	cord_id: Uuid;
	/** The chat space the files are for. */
	space_id: Uuid;
	/** Previews' URLs; `null` shows no previews. Defaults to the browser's `URL`, where it has one. */
	object_urls?: CordAttachmentObjectUrls | null;
	timers?: CordAttachmentTimers;
}

/** What the message's create names, once every file has uploaded. */
export interface CordAttachmentsReady {
	attachments: Array<CordChatAttachmentInput>;
}

const default_object_urls = (): CordAttachmentObjectUrls | null =>
	typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
		? { create: (blob) => URL.createObjectURL(blob), revoke: (url) => URL.revokeObjectURL(url) }
		: null;

/** Whether a file is still on its way. */
const is_on_its_way = (status: CordAttachmentStatus): boolean =>
	status === 'queued' || status === 'uploading' || status === 'waiting';

/** A form's files and their uploads. See the module doc. */
export class CordAttachmentUploads {
	readonly #transport: CordAttachmentTransport;
	readonly #cord_id: Uuid;
	readonly #space_id: Uuid;
	readonly #object_urls: CordAttachmentObjectUrls | null;
	readonly #timers: CordAttachmentTimers;

	/** The files, in the order added. */
	files: ReadonlyArray<CordAttachmentPending> = $state.raw([]);
	/** The words for the files the last `add` left out, until the next `add` or `clear`. */
	refusals: ReadonlyArray<string> = $state.raw([]);
	/** Whether any file is still on its way. */
	readonly uploading: boolean = $derived(this.files.some((f) => is_on_its_way(f.status)));
	/** Whether any file failed. */
	readonly failed: boolean = $derived(this.files.some((f) => f.status === 'failed'));

	#next_key = 1;
	#nonce: string | null = $state.raw(null);
	/** The text the send that took `#nonce` carried. */
	#sent_text: string | null = null;
	/** The upload on the wire. */
	#current: { key: number; controller: AbortController } | null = null;
	/** The wait before a busy upload goes again; nothing else starts meanwhile. */
	#busy_timer: unknown = null;
	#busy_delay = CORD_ATTACHMENT_BUSY_RETRY_DELAY;
	/** Called each time the files change, so `ready` can see whether they're done. */
	#waiters: Array<{ check: () => boolean; close: () => void }> = [];
	#disposed = false;

	constructor(options: CordAttachmentUploadsOptions) {
		this.#transport = options.transport;
		this.#cord_id = options.cord_id;
		this.#space_id = options.space_id;
		this.#object_urls =
			options.object_urls === undefined ? default_object_urls() : options.object_urls;
		this.#timers = options.timers ?? default_timers;
	}

	/**
	 * The key the message's create is sent under: made with the first send,
	 * kept through every retry until `clear`.
	 */
	/**
	 * The nonce to send the files with `text` under: the one the last send
	 * took while the form still holds what it sent, else a fresh one, so a
	 * form changed since is a new message and never answered as the first.
	 *
	 * @param text - the text the send carries
	 */
	take_nonce(text: string): string {
		if (this.#nonce === null || this.#sent_text !== text) {
			this.#nonce = crypto.randomUUID();
			this.#sent_text = text;
		}
		return this.#nonce;
	}

	/** The nonce while the form holds what a send took it for, else `null`. */
	get peek_nonce(): string | null {
		return this.#nonce;
	}

	/**
	 * Clear the files when the message sent under their nonce is found
	 * written, as after a send whose outcome was unknown.
	 *
	 * @param nonce - the nonce of a message of the signed-in actor's just held
	 * @returns the text that send carried when it was theirs, and they were
	 * cleared, else `null`
	 */
	landed(nonce: string): string | null {
		if (this.#nonce === null || this.#nonce !== nonce) return null;
		const text = this.#sent_text ?? '';
		this.clear();
		return text;
	}

	/** The form's files changed since a send took the nonce: the next send is a new message. */
	#retire_nonce(): void {
		this.#nonce = null;
		this.#sent_text = null;
	}

	/**
	 * Upload every uploaded file again, as when the server no longer holds one
	 * as the uploader's (`cord_chat_attachment_not_held`): its bytes are
	 * addressed by their content, so an upload again records them as held.
	 */
	reupload(): void {
		if (this.#disposed) return;
		this.files = this.files.map((f) =>
			f.status === 'uploaded' ? { ...f, status: 'queued', loaded: 0, hash: null } : f
		);
		this.#changed();
		this.#pump();
	}

	/**
	 * Add files, checking each (the module doc), and start uploading them.
	 *
	 * @returns how many were added
	 */
	add(sources: Iterable<CordAttachmentSource>): number {
		if (this.#disposed) return 0;
		const refusals: Array<string> = [];
		const added: Array<CordAttachmentPending> = [];
		for (const source of sources) {
			const checked = to_cord_attachment_check(source, this.files.length + added.length);
			if (!checked.ok) {
				refusals.push(checked.message);
				continue;
			}
			const { name, content_type } = checked.value;
			const inline = cord_attachment_is_inline(content_type);
			added.push({
				key: this.#next_key++,
				source,
				name,
				content_type,
				size: source.size,
				inline,
				preview_url: inline && this.#object_urls ? this.#object_urls.create(source) : null,
				status: 'queued',
				loaded: 0,
				hash: null,
				error: null
			});
		}
		this.refusals = refusals;
		if (added.length) {
			this.#retire_nonce();
			this.files = [...this.files, ...added];
			this.#pump();
		}
		return added.length;
	}

	/** Take a file off, aborting its upload or its wait. */
	remove(key: number): void {
		const file = this.files.find((f) => f.key === key);
		if (!file) return;
		this.files = this.files.filter((f) => f !== file);
		// a file taken off while a send waits on the files changes that send, not the next
		if (!this.#waiters.length) this.#retire_nonce();
		this.#release(file);
		this.#changed();
		this.#pump();
	}

	/** Queue a failed file to upload again. */
	retry(key: number): void {
		if (this.#disposed) return;
		this.#update(key, (f) =>
			f.status === 'failed' ? { ...f, status: 'queued', loaded: 0, error: null } : f
		);
		this.#pump();
	}

	/**
	 * Wait until no file is on its way, then answer what the message's create
	 * names, in the order added, or words for why it can't be sent.
	 */
	ready(): Promise<Result<CordAttachmentsReady, { message: string }>> {
		return new Promise((resolve) => {
			const close = (): void => resolve({ ok: false, message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE });
			if (this.#disposed) {
				close();
				return;
			}
			const check = (): boolean => {
				if (this.files.some((f) => is_on_its_way(f.status))) return false;
				if (this.files.some((f) => f.status === 'failed')) {
					resolve({ ok: false, message: CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE });
				} else {
					resolve({
						ok: true,
						attachments: this.files.flatMap((f) =>
							f.hash === null ? [] : [{ hash: f.hash, name: f.name, content_type: f.content_type }]
						)
					});
				}
				return true;
			};
			if (!check()) this.#waiters.push({ check, close });
		});
	}

	/** Take every file off, aborting what's on its way, and start a fresh nonce: the message landed. */
	clear(): void {
		const { files } = this;
		this.files = [];
		this.refusals = [];
		this.#retire_nonce();
		for (const file of files) this.#release(file);
		this.#changed();
	}

	/** Clear, and take no more files: the page closed. */
	dispose(): void {
		this.#disposed = true;
		// a send still waiting on the files is for a page that's gone: it
		// sends nothing, rather than what's left once they're taken off
		for (const waiter of this.#waiters.splice(0)) waiter.close();
		this.clear();
	}

	/** Let go of what a file taken off holds: its upload, its wait, its preview. */
	#release(file: CordAttachmentPending): void {
		if (this.#current?.key === file.key) {
			this.#current.controller.abort();
			this.#current = null;
		}
		if (file.status === 'waiting' && this.#busy_timer !== null) {
			this.#timers.clear_timeout(this.#busy_timer);
			this.#busy_timer = null;
		}
		if (file.preview_url) this.#object_urls?.revoke(file.preview_url);
	}

	#update(key: number, change: (file: CordAttachmentPending) => CordAttachmentPending): void {
		this.files = this.files.map((f) => (f.key === key ? change(f) : f));
		this.#changed();
	}

	/** Tell `ready`'s waiters the files changed; each answered stops waiting. */
	#changed(): void {
		if (!this.#waiters.length) return;
		this.#waiters = this.#waiters.filter((waiter) => !waiter.check());
	}

	/** Start the next queued file, unless one is on the wire or waiting out a busy server. */
	#pump(): void {
		if (this.#disposed || this.#current || this.#busy_timer !== null) return;
		const file = this.files.find((f) => f.status === 'queued');
		if (!file) return;
		void this.#upload(file);
	}

	async #upload(file: CordAttachmentPending): Promise<void> {
		const { key } = file;
		const controller = new AbortController();
		this.#current = { key, controller };
		this.#update(key, (f) => ({ ...f, status: 'uploading', loaded: 0 }));
		let answer: CordAttachmentUploadAnswer;
		try {
			answer = await this.#transport({
				cord_id: this.#cord_id,
				space_id: this.#space_id,
				name: file.name,
				content_type: file.content_type,
				body: file.source,
				on_progress: (loaded) => {
					if (this.#current?.key === key) this.#update(key, (f) => ({ ...f, loaded }));
				},
				signal: controller.signal
			});
		} catch (error) {
			answer = { status: 0, body: { message: String(error) }, retry_after: null };
		}
		// taken off, or the page closed, meanwhile
		if (this.#current?.key !== key || controller.signal.aborted) return;
		this.#current = null;
		this.#settle(key, answer);
		this.#pump();
	}

	/** Take an upload's answer. */
	#settle(key: number, answer: CordAttachmentUploadAnswer): void {
		const { status, body, retry_after } = answer;
		const error_code = to_error_code(body);
		if (status >= 200 && status < 300) {
			const parsed = parse(CordChatAttachmentUploadOutput, body);
			if (parsed.ok) {
				this.#busy_delay = CORD_ATTACHMENT_BUSY_RETRY_DELAY;
				const { hash, size } = parsed.value;
				this.#update(key, (f) => ({ ...f, status: 'uploaded', hash, loaded: size }));
				return;
			}
			this.#fail(key, { kind: 'unexpected', message: 'unreadable upload answer' });
			return;
		}
		if (error_code === ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY) {
			// not a failure: another of the account's uploads, maybe another
			// tab's, holds the server's one slot; wait it out
			// never sooner than the first wait, whatever a proxy's header says
			const delay =
				retry_after === null
					? this.#busy_delay
					: Math.max(retry_after * 1000, CORD_ATTACHMENT_BUSY_RETRY_DELAY);
			this.#busy_delay = Math.min(this.#busy_delay * 2, CORD_ATTACHMENT_BUSY_RETRY_DELAY_MAX);
			this.#update(key, (f) => ({ ...f, status: 'waiting', loaded: 0 }));
			this.#busy_timer = this.#timers.set_timeout(() => {
				this.#busy_timer = null;
				this.#update(key, (f) => (f.status === 'waiting' ? { ...f, status: 'queued' } : f));
				this.#pump();
			}, delay);
			return;
		}
		if (status === 0) {
			this.#fail(key, { kind: 'connection', message: to_message(body) });
		} else if (status === 429 && error_code === ERROR_RATE_LIMIT_EXCEEDED) {
			this.#fail(key, { kind: 'rate_limited', retry_after: to_retry_after(body, retry_after) });
		} else {
			this.#fail(key, { kind: 'response', status, code: error_code, message: to_message(body) });
		}
	}

	#fail(key: number, error: RequestError): void {
		this.#update(key, (f) => ({ ...f, status: 'failed', loaded: 0, error }));
	}
}

/** A REST refusal's `error`, `null` without one. */
const to_error_code = (body: unknown): string | null => {
	const error = (body as { error?: unknown } | null)?.error;
	return typeof error === 'string' && error ? error : null;
};

/** A REST refusal's `message`, kept for a log, never shown. */
const to_message = (body: unknown): string | null => {
	const message = (body as { message?: unknown } | null)?.message;
	return typeof message === 'string' ? message : null;
};

/** A rate limit's wait in seconds: the body's `retry_after`, else the header's. */
const to_retry_after = (body: unknown, header: number | null): number | null => {
	const retry_after = (body as { retry_after?: unknown } | null)?.retry_after;
	return typeof retry_after === 'number' && Number.isFinite(retry_after) ? retry_after : header;
};

/**
 * The browser's transport: an `XMLHttpRequest` per upload, since `fetch`
 * reports no upload progress. The body goes as `application/octet-stream`,
 * same-origin with the session's cookie; an abort rejects.
 *
 * @param path - where uploads go, `CORD_CHAT_ATTACHMENTS_PATH` by default
 */
export const create_cord_attachment_xhr_transport =
	(path: string = CORD_CHAT_ATTACHMENTS_PATH): CordAttachmentTransport =>
	(request) =>
		new Promise((resolve, reject) => {
			const query = new URLSearchParams({
				cord_id: request.cord_id,
				space_id: request.space_id,
				name: request.name,
				content_type: request.content_type
			});
			const xhr = new XMLHttpRequest();
			xhr.open('POST', `${path}?${query}`);
			xhr.setRequestHeader('Content-Type', 'application/octet-stream');
			xhr.upload.onprogress = (e) => request.on_progress(e.loaded);
			xhr.onload = () => {
				let body: unknown = null;
				try {
					body = JSON.parse(xhr.responseText);
				} catch {
					// no readable body: the status is all there is
				}
				const header = Number(xhr.getResponseHeader('Retry-After'));
				resolve({
					status: xhr.status,
					body,
					retry_after: xhr.getResponseHeader('Retry-After') !== null && header >= 0 ? header : null
				});
			};
			xhr.onerror = () => resolve({ status: 0, body: null, retry_after: null });
			xhr.ontimeout = xhr.onerror;
			xhr.onabort = () => reject(new DOMException('upload aborted', 'AbortError'));
			if (request.signal.aborted) {
				reject(new DOMException('upload aborted', 'AbortError'));
				return;
			}
			request.signal.addEventListener('abort', () => xhr.abort(), { once: true });
			xhr.send(request.body);
		});
