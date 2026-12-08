/**
 * A slot's failure in the words a page shows, over fuz_app's English texts,
 * for asserting a state class's errors read in cord's words.
 *
 * @module
 */

import { FUZ_APP_TEXTS_EN } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
import type { RequestError, RequestErrorReasons } from '@fuzdev/fuz_app/ui/request_error.ts';

import { format_cord_error } from '#lib/ui/cord_errors.ts';

/**
 * A failure in cord's words, else fuz_app's English ones for its category.
 *
 * @param error - the slot's failure
 * @param reasons - the words by code, cord's by default
 * @returns the words, or `null` for no failure
 */
export const cord_error_text = (
	error: RequestError | null | undefined,
	reasons?: RequestErrorReasons
): string | null => (error == null ? null : format_cord_error(error, FUZ_APP_TEXTS_EN, reasons));
