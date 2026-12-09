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
