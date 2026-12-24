/**
 * Whether an input method holds the key (`isComposing`, `Process`, or key
 * code 229, which Safari sends on the Enter that confirms its text): the key
 * is the IME's, so a handler should leave it alone.
 */
export const is_key_composing = (event: {
	readonly isComposing: boolean;
	readonly key: string;
	readonly keyCode?: number;
}): boolean => event.isComposing || event.key === 'Process' || event.keyCode === 229;

/** What `is_key_send` and `is_key_next_field` read of a key event. */
export interface CordEnterKey {
	readonly key: string;
	readonly shiftKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly isComposing: boolean;
	readonly keyCode?: number;
}

/**
 * Whether a key sends a text form: Enter when `enter_sends`, else only
 * Ctrl+Enter or Cmd+Enter. Never with Shift, and never a key an input method
 * holds (`is_key_composing`).
 */
export const is_key_send = (event: CordEnterKey, enter_sends: boolean): boolean => {
	if (is_key_composing(event) || event.key !== 'Enter' || event.shiftKey) return false;
	return enter_sends || event.ctrlKey || event.metaKey;
};

/**
 * Whether a key in a text form's one-line field moves to the next field: any
 * Enter that doesn't send the form (`is_key_send` without `enter_sends`). That
 * includes Shift+Enter, on which the browser would submit the form. Never a
 * key an input method holds (`is_key_composing`).
 */
export const is_key_next_field = (event: CordEnterKey): boolean =>
	event.key === 'Enter' && !is_key_composing(event) && !is_key_send(event, false);
