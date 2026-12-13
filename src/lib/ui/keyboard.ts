/**
 * Keyboard helpers the forms share.
 *
 * @module
 */

/**
 * Whether an input method holds the key (`isComposing`, `Process`, or key
 * code 229, which Safari sends on the Enter that confirms its text): the key
 * is the IME's, so no form acts on it.
 */
export const is_key_composing = (event: {
	readonly isComposing: boolean;
	readonly key: string;
	/** The legacy key code: lib.dom marks it deprecated, yet it's 229 while an IME holds the key. */
	readonly keyCode?: number;
}): boolean => event.isComposing || event.key === 'Process' || event.keyCode === 229;

/** The keys of a key event a form's Enter decision reads. */
export interface CordEnterKey {
	readonly key: string;
	readonly shiftKey: boolean;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly isComposing: boolean;
	readonly keyCode?: number;
}

/**
 * Whether a key sends a text form: Enter without Shift when Enter sends (a
 * chat's or a line's form), else only Ctrl+Enter or Cmd+Enter (a forum's,
 * where Enter is a new line). Never a key an input method holds
 * (`is_key_composing`), and never Shift+Enter, the new line either way.
 *
 * @param enter_sends - whether a plain Enter sends
 */
export const is_key_send = (event: CordEnterKey, enter_sends: boolean): boolean => {
	if (is_key_composing(event) || event.key !== 'Enter' || event.shiftKey) return false;
	return enter_sends || event.ctrlKey || event.metaKey;
};
