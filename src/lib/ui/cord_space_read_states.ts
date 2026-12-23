/**
 * What the reader has left to read in a space, whatever its kind: the read
 * states of the kinds a build mounts, by kind, for what shows them all alike
 * (the rail). Each kind counts by its own rules and answers the same shape,
 * so nothing that shows a count asks which kind it's of. A kind with nothing
 * to read (a line) has none.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { CordSpaceKind } from '../cord_action_specs.ts';

/** What's left to read in one space, as it's shown. */
export interface CordSpaceUnread {
	/** The count, short enough to sit beside a name. */
	count: string;
	/** Whether any of it mentions the reader. */
	mentions: boolean;
	/** What the count says, in words, for an accessible name. */
	words: string;
}

/** A kind's read state, as what shows every kind's reads it. */
export interface CordSpaceReadState {
	/** What's left to read in a space, or `null` for nothing, or while unknown. Reactive. */
	space_unread: (space_id: Uuid) => CordSpaceUnread | null;
	/** Whether any of the cord's spaces of the kind has something left to read. Reactive. */
	cord_has_unread: (cord_id: Uuid) => boolean;
	/** Whether anything left to read in the cord's spaces of the kind mentions the reader. Reactive. */
	cord_has_mention: (cord_id: Uuid) => boolean;
	/** Load a cord's unread again, as when its spaces or who sees them changed. Untracked. */
	reload: (cord_id: Uuid) => void;
	/** Forget everything, as on an account change, and load afresh. Untracked. */
	reset: () => void;
}

/** The read states of the kinds mounted that have one. */
export type CordSpaceReadStates = Readonly<Partial<Record<CordSpaceKind, CordSpaceReadState>>>;

/** Svelte context for the build's `CordSpaceReadStates`, which the root layout provides. */
export const cord_space_read_states_context = create_context<CordSpaceReadStates>();
