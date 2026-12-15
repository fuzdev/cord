/**
 * The words for approval's two switches, the cord's and a space's, and for
 * the line a form shows where the caller's posts wait, apart from the
 * components that show them (`CordApprovalForm`, `CordSpaceApprovalForm`,
 * and the chat and forum forms), so each string lives in one place.
 *
 * @module
 */

import type { CordKnownSpace, CordSpaceApproval } from '../cord_action_specs.ts';

/** The settings section both switches sit in. */
export const CORD_APPROVAL_HEADING = 'approval';

/** What the cord's switch decides. */
export const CORD_APPROVAL_LABEL = "Members' posts in chat and forums";

/** The cord's switch's options, by `approval_required`, on first. */
export const CORD_APPROVAL_OPTIONS: ReadonlyArray<{ value: boolean; label: string }> = [
	{ value: true, label: 'wait for approval' },
	{ value: false, label: 'appear right away' }
];

/** What the cord's switch on means. */
export const CORD_APPROVAL_ON_NOTE =
	'Owners and stewards approve each post before the rest of the cord sees it.';

/**
 * What the cord's switch off means: it opens something, so its owners read
 * it beside the control before they press.
 */
export const CORD_APPROVAL_OFF_NOTE =
	"Members' posts appear as soon as they're sent. What's already waiting stays waiting until someone decides.";

/** What a space's switch decides. */
export const CORD_SPACE_APPROVAL_LABEL = "Members' posts here";

/** A space's switch's options. */
export const CORD_SPACE_APPROVAL_OPTIONS: ReadonlyArray<{
	value: CordSpaceApproval;
	label: string;
}> = [
	{ value: 'cord', label: 'follow the cord' },
	{ value: 'always', label: 'always wait for approval' }
];

/**
 * What a space's "follow the cord" means: which way the cord has it now.
 *
 * @param cord_approval_required - the cord's switch
 */
export const to_cord_space_approval_follow_note = (cord_approval_required: boolean): string =>
	cord_approval_required
		? 'The cord has them waiting for approval now.'
		: 'The cord has them appearing right away now.';

/** What a space's "always wait for approval" means. */
export const CORD_SPACE_APPROVAL_ALWAYS_NOTE =
	"Owners and stewards approve each member's post here, whatever the cord's setting.";

/**
 * What a space's switch at `approval` means, so either option reads before
 * it's pressed, and the picked one beside a switch shown without its
 * control.
 *
 * @param approval - the option
 * @param cord_approval_required - the cord's switch, which "follow the cord" follows
 */
export const to_cord_space_approval_note = (
	approval: CordSpaceApproval,
	cord_approval_required: boolean
): string =>
	approval === 'always'
		? CORD_SPACE_APPROVAL_ALWAYS_NOTE
		: to_cord_space_approval_follow_note(cord_approval_required);

/** Beside either switch, for the cord's stewards, who see it but don't change it. */
export const CORD_APPROVAL_OWNERS_ONLY = "Only the cord's owners change this.";

/**
 * An option's label by its value, as a switch shown without its control
 * reads.
 */
export const to_cord_approval_option_label = <T>(
	options: ReadonlyArray<{ value: T; label: string }>,
	value: T
): string => options.find((option) => option.value === value)?.label ?? '';

/**
 * The line a form shows, before anything's written, where the caller's
 * posts wait for approval (`posts_wait`): chat's says messages, a forum's
 * posts.
 *
 * @param kind - the space's kind
 */
export const to_cord_posts_wait_note = (kind: CordKnownSpace['kind']): string =>
	`${kind === 'chat' ? 'Messages' : 'Posts'} here wait for an owner or steward to approve them.`;
