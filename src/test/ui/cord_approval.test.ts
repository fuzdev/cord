import { assert, describe, test } from 'vitest';

import {
	CORD_APPROVAL_OPTIONS,
	CORD_SPACE_APPROVAL_OPTIONS,
	to_cord_approval_option_label,
	to_cord_posts_wait_note,
	to_cord_space_approval_follow_note,
	to_cord_space_approval_note
} from '#lib/ui/cord_approval.ts';

describe('the approval words', () => {
	test('each switch offers both of its values, on or waiting first', () => {
		assert.deepEqual(
			CORD_APPROVAL_OPTIONS.map((o) => o.value),
			[true, false]
		);
		assert.deepEqual(
			CORD_SPACE_APPROVAL_OPTIONS.map((o) => o.value),
			['cord', 'always']
		);
	});

	test('a switch shown without its control reads its option’s label', () => {
		assert.strictEqual(
			to_cord_approval_option_label(CORD_APPROVAL_OPTIONS, true),
			'wait for approval'
		);
		assert.strictEqual(
			to_cord_approval_option_label(CORD_APPROVAL_OPTIONS, false),
			'appear right away'
		);
		assert.strictEqual(
			to_cord_approval_option_label(CORD_SPACE_APPROVAL_OPTIONS, 'always'),
			'always wait for approval'
		);
	});

	test('following the cord says which way the cord has it now', () => {
		assert.strictEqual(
			to_cord_space_approval_follow_note(true),
			'The cord has them waiting for approval now.'
		);
		assert.strictEqual(
			to_cord_space_approval_follow_note(false),
			'The cord has them appearing right away now.'
		);
	});

	test('a space’s option means the cord’s way when it follows, and waiting whatever it is when always', () => {
		for (const cord_required of [true, false]) {
			assert.strictEqual(
				to_cord_space_approval_note('cord', cord_required),
				to_cord_space_approval_follow_note(cord_required)
			);
			assert.strictEqual(
				to_cord_space_approval_note('always', cord_required),
				"Owners and stewards approve each member's post here, whatever the cord's setting."
			);
		}
	});

	test('a form’s line says messages in chat and posts in a forum', () => {
		assert.strictEqual(
			to_cord_posts_wait_note('chat'),
			'Messages here wait for an owner or steward to approve them.'
		);
		assert.strictEqual(
			to_cord_posts_wait_note('forum'),
			'Posts here wait for an owner or steward to approve them.'
		);
	});
});
