/**
 * The words for approval's two switches, the cord's and a space's, and for the
 * line a form shows where the caller's posts wait.
 *
 * @module
 */

import type { CordKnownSpace, CordSpaceApproval } from '../cord_action_specs.ts';

/** The settings section both switches sit in. */
export const CORD_APPROVAL_HEADING = 'approval';

export const CORD_APPROVAL_LABEL = "Members' posts in chat and forums";

/** The cord's switch's options, by `approval_required`, on first. */
export const CORD_APPROVAL_OPTIONS: ReadonlyArray<{ value: boolean; label: string }> = [
	{ value: true, label: 'wait for approval' },
	{ value: false, label: 'appear right away' }
];

export const CORD_APPROVAL_ON_NOTE =
	'Owners and stewards approve each post before the rest of the cord sees it.';

export const CORD_APPROVAL_OFF_NOTE =
	"Members' posts appear as soon as they're sent. What's already waiting stays waiting until someone decides.";

export const CORD_SPACE_APPROVAL_LABEL = "Members' posts here";

export const CORD_SPACE_APPROVAL_OPTIONS: ReadonlyArray<{
	value: CordSpaceApproval;
	label: string;
}> = [
	{ value: 'cord', label: 'follow the cord' },
	{ value: 'always', label: 'always wait for approval' }
];

/** What a space's "follow the cord" means: which way the cord has it now. */
export const to_cord_space_approval_follow_note = (cord_approval_required: boolean): string =>
	cord_approval_required
		? 'The cord has them waiting for approval now.'
		: 'The cord has them appearing right away now.';

export const CORD_SPACE_APPROVAL_ALWAYS_NOTE =
	"Owners and stewards approve each member's post here, whatever the cord's setting.";

/** What a space's switch at `approval` means, given how the cord's own switch stands. */
export const to_cord_space_approval_note = (
	approval: CordSpaceApproval,
	cord_approval_required: boolean
): string =>
	approval === 'always'
		? CORD_SPACE_APPROVAL_ALWAYS_NOTE
		: to_cord_space_approval_follow_note(cord_approval_required);

/** Beside either switch, for the cord's stewards, who see it but don't change it. */
export const CORD_APPROVAL_OWNERS_ONLY = "Only the cord's owners change this.";

/** The label of the option with `value`, empty when none has it. */
export const to_cord_approval_option_label = <T>(
	options: ReadonlyArray<{ value: T; label: string }>,
	value: T
): string => options.find((option) => option.value === value)?.label ?? '';

/**
 * The line a form shows, before anything's written, where the caller's posts
 * wait for approval (a space's `posts_wait`). Chat's says messages, a forum's
 * posts.
 */
export const to_cord_posts_wait_note = (kind: CordKnownSpace['kind']): string =>
	`${kind === 'chat' ? 'Messages' : 'Posts'} here wait for an owner or steward to approve them.`;
