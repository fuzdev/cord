import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { cord_text_length } from '#lib/cord_text.ts';
import {
	CORD_CHAT_MESSAGE_MAX,
	CORD_FORUM_POST_MAX,
	CORD_HOLD_REFUSED_KEEP_SECONDS,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import {
	CORD_HOLD_QUOTE_LENGTH_MAX,
	CORD_HOLD_QUOTE_LINES_MAX,
	CORD_HOLD_REFUSED_NOTE,
	compare_cord_holds,
	cord_hold_edit_changes_title,
	cord_hold_entry_open,
	cord_hold_entry_shows,
	cord_hold_is_written_by,
	to_cord_chat_holds,
	to_cord_forum_held_threads,
	to_cord_forum_thread_holds,
	to_cord_hold_edit_rules,
	to_cord_hold_groups,
	to_cord_hold_mark,
	to_cord_hold_noun,
	to_cord_hold_quote,
	to_cord_hold_sections,
	to_cord_hold_target,
	to_cord_hold_title_change,
	to_cord_hold_what,
	to_cord_holds_known,
	to_cord_space_holds_by,
	to_cord_span_words,
	to_merged_cord_hold,
	type CordHoldEntry
} from '#lib/ui/cord_holds.ts';

import {
	create_chat_hold,
	create_chat_message,
	create_forum_hold,
	create_space,
	to_row_id as id
} from './cord_fixtures.ts';

const AUTHOR = '44444444-4444-4444-8444-444444444444' as Uuid;
const BEA = '66666666-6666-4666-8666-666666666666' as Uuid;
const SPACE = '22222222-2222-4222-8222-222222222222' as Uuid;
const OTHER_SPACE = '77777777-7777-4777-8777-777777777777' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;

const entry = (hold: CordHoldJson, overrides: Partial<CordHoldEntry> = {}): CordHoldEntry => ({
	hold,
	awaiting_write: false,
	written: false,
	dropped_as_of_read: null,
	...overrides
});

/** `hold` erased as the server pushes it gone, one revision on. */
const gone = (hold: CordHoldJson, state: 'approved' | 'withdrawn'): CordHoldJson => ({
	...hold,
	body: '',
	attachments: [],
	revision: hold.revision + 1,
	state
});

/** `hold` refused, as the server pushes it, one revision on. */
const refuse = (hold: CordHoldJson): CordHoldJson => ({
	...hold,
	revision: hold.revision + 1,
	state: 'refused'
});

describe('to_merged_cord_hold', () => {
	const waiting = create_chat_hold(1);

	test('a first copy is kept as it is', () => {
		const merged = to_merged_cord_hold(undefined, waiting);
		assert.deepEqual(merged, entry(waiting));
	});

	test('a higher revision wins whatever its state', () => {
		const refused = refuse(waiting);
		const reopened = { ...refused, revision: 2, state: 'waiting' as const, body: 'again' };
		assert.deepEqual(to_merged_cord_hold(entry(waiting), refused)?.hold, refused);
		assert.deepEqual(to_merged_cord_hold(entry(refused), reopened)?.hold, reopened);
		const withdrawn = gone(refused, 'withdrawn');
		assert.strictEqual(to_merged_cord_hold(entry(refused), withdrawn)?.hold.state, 'withdrawn');
		// and an older one never brings back what it replaced
		assert.isNull(to_merged_cord_hold(entry(reopened), refused));
		assert.isNull(to_merged_cord_hold(entry(reopened), waiting));
		assert.isNull(to_merged_cord_hold(entry(withdrawn), refused));
		assert.isNull(to_merged_cord_hold(entry(withdrawn), waiting));
	});

	test('the revision alone decides: an equal one changes nothing, whatever its state', () => {
		// the same copy again
		assert.isNull(to_merged_cord_hold(entry(waiting), waiting));
		// one revision is one change's copy, so no state outranks another there
		const refused = { ...waiting, state: 'refused' as const };
		assert.isNull(to_merged_cord_hold(entry(waiting), refused));
		assert.isNull(to_merged_cord_hold(entry(refused), waiting));
		assert.isNull(to_merged_cord_hold(entry(waiting), { ...waiting, state: 'withdrawn' }));
	});

	test('gone over words keeps the words, an approved one awaiting its write', () => {
		const with_files = create_chat_hold(1, {
			attachments: [
				{ ordinal: 0, name: 'a.png', content_type: 'image/png', size: 3 }
			] as CordHoldJson['attachments']
		});
		const approved = to_merged_cord_hold(entry(with_files), gone(with_files, 'approved'));
		assert.ok(approved);
		assert.strictEqual(approved.hold.state, 'approved');
		assert.strictEqual(approved.hold.body, 'm1');
		assert.lengthOf(approved.hold.attachments, 1);
		assert.isTrue(approved.awaiting_write);
		const withdrawn = to_merged_cord_hold(entry(waiting), gone(waiting, 'withdrawn'));
		assert.isFalse(withdrawn?.awaiting_write);
	});

	test('a gone copy first heard of has no words to keep and awaits nothing', () => {
		const merged = to_merged_cord_hold(undefined, gone(waiting, 'approved'));
		assert.ok(merged);
		assert.isFalse(merged.awaiting_write);
		assert.isFalse(cord_hold_entry_shows(merged));
	});

	test('a dropped hold shows again only from a read begun after the drop', () => {
		const dropped = entry(waiting, { dropped_as_of_read: 2 });
		assert.isFalse(cord_hold_entry_shows(dropped));
		assert.isFalse(cord_hold_entry_open(dropped));
		// a push of the same copy, or a read begun before or as it dropped, shows nothing
		assert.isNull(to_merged_cord_hold(dropped, waiting));
		assert.isNull(to_merged_cord_hold(dropped, waiting, 1));
		assert.isNull(to_merged_cord_hold(dropped, waiting, 2));
		// a newer copy pushed merges, still hidden
		const refused = refuse(waiting);
		const pushed = to_merged_cord_hold(dropped, refused);
		assert.deepEqual(pushed, entry(refused, { dropped_as_of_read: 2 }));
		// a read begun after lists it: shown again, as the copy it already had
		const listed = to_merged_cord_hold(dropped, waiting, 3);
		assert.deepEqual(listed, entry(waiting));
		assert.isTrue(listed && cord_hold_entry_open(listed));
	});

	test('a dropped hold shown again keeps the copy the rule keeps', () => {
		// withdrawn while hidden: a later read's older listing leaves it gone
		const withdrawn = to_merged_cord_hold(
			entry(waiting, { dropped_as_of_read: 2 }),
			gone(waiting, 'withdrawn')
		);
		assert.ok(withdrawn);
		const after_withdrawn = to_merged_cord_hold(withdrawn, waiting, 3);
		assert.ok(after_withdrawn);
		assert.strictEqual(after_withdrawn.hold.state, 'withdrawn');
		assert.isNull(after_withdrawn.dropped_as_of_read);
		assert.isFalse(cord_hold_entry_shows(after_withdrawn));
		// refused while hidden: the later read's waiting listing shows it refused
		const refused = to_merged_cord_hold(entry(waiting, { dropped_as_of_read: 2 }), refuse(waiting));
		assert.ok(refused);
		const after_refused = to_merged_cord_hold(refused, waiting, 3);
		assert.strictEqual(after_refused?.hold.state, 'refused');
		assert.isTrue(after_refused && cord_hold_entry_open(after_refused));
		// a newer copy from the read wins as ever
		const reopened = { ...waiting, revision: 2, body: 'again' };
		assert.deepEqual(
			to_merged_cord_hold(entry(waiting, { dropped_as_of_read: 2 }), reopened, 3),
			entry(reopened)
		);
	});

	test('a written entry stays written', () => {
		const merged = to_merged_cord_hold(
			entry(waiting, { written: true }),
			gone(waiting, 'approved')
		);
		assert.isTrue(merged?.written);
		assert.isFalse(merged && cord_hold_entry_shows(merged));
	});
});

describe('cord_hold_is_written_by', () => {
	test('a create by its space, nonce, and author', () => {
		const hold = create_chat_hold(1);
		const message = create_chat_message(9, { author_id: AUTHOR, nonce: 'n1' });
		assert.isTrue(cord_hold_is_written_by(hold, message));
		// another member repeating the nonce isn't it
		assert.isFalse(cord_hold_is_written_by(hold, { ...message, author_id: BEA }));
		assert.isFalse(cord_hold_is_written_by(hold, { ...message, nonce: 'n2' }));
		// nor the author's same nonce in another space
		assert.isFalse(cord_hold_is_written_by(hold, { ...message, space_id: OTHER_SPACE }));
	});

	test('an edit by its post past the revision it was held over', () => {
		const message = create_chat_message(5, { author_id: AUTHOR, revision: 2 });
		const hold = create_chat_hold(1, {
			act: 'edit',
			nonce: null,
			edits_id: message.id,
			edits_revision: 2
		});
		assert.isFalse(cord_hold_is_written_by(hold, message));
		assert.isTrue(cord_hold_is_written_by(hold, { ...message, revision: 3 }));
		assert.isFalse(
			cord_hold_is_written_by(hold, {
				...create_chat_message(6, { author_id: AUTHOR }),
				revision: 9
			})
		);
	});

	test('a second edit held in the same second as the first was written', () => {
		// the first edit approved, written as revision 1, and a second held
		// over it at once: the first's copy, arriving late, isn't the second's
		const message = create_chat_message(5, { author_id: AUTHOR });
		const second = create_chat_hold(2, {
			act: 'edit',
			nonce: null,
			edits_id: message.id,
			edits_revision: 1,
			created_at: '2026-01-02T00:00:00Z',
			updated_at: '2026-01-02T00:00:00Z'
		});
		const first_written = { ...message, revision: 1, edited_at: '2026-01-02T00:00:00Z' };
		assert.isFalse(cord_hold_is_written_by(second, first_written));
		assert.isTrue(cord_hold_is_written_by(second, { ...first_written, revision: 2 }));
	});

	test('an approval racing a decline: the written copy answers the hold either way', () => {
		const message = create_chat_message(5, { author_id: AUTHOR });
		const held = create_chat_hold(1, {
			act: 'edit',
			nonce: null,
			edits_id: message.id,
			edits_revision: 0
		});
		// the decline answered after the approval wrote, its copy later in time
		const refused = { ...held, state: 'refused' as const, updated_at: '2026-01-02T00:00:05Z' };
		const written = { ...message, revision: 1, edited_at: '2026-01-02T00:00:01Z' };
		assert.isTrue(cord_hold_is_written_by(refused, written));
	});
});

describe('which holds show', () => {
	const hold = create_chat_hold(1);

	test('in place: waiting, refused, and approved until written', () => {
		assert.isTrue(cord_hold_entry_shows(entry(hold)));
		assert.isTrue(cord_hold_entry_shows(entry({ ...hold, state: 'refused' })));
		assert.isTrue(
			cord_hold_entry_shows(entry({ ...hold, state: 'approved' }, { awaiting_write: true }))
		);
		assert.isFalse(cord_hold_entry_shows(entry({ ...hold, state: 'approved' })));
		assert.isFalse(cord_hold_entry_shows(entry({ ...hold, state: 'withdrawn' })));
		assert.isFalse(cord_hold_entry_shows(entry(hold, { written: true })));
	});

	test('on the queue: waiting and refused alone', () => {
		assert.isTrue(cord_hold_entry_open(entry(hold)));
		assert.isTrue(cord_hold_entry_open(entry({ ...hold, state: 'refused' })));
		assert.isFalse(
			cord_hold_entry_open(entry({ ...hold, state: 'approved' }, { awaiting_write: true }))
		);
		assert.isFalse(cord_hold_entry_open(entry(hold, { written: true })));
	});

	test('a space shows its own author’s', () => {
		const holds = [
			create_chat_hold(1),
			create_chat_hold(2, { author_id: BEA }),
			create_chat_hold(3, { space_id: OTHER_SPACE })
		];
		assert.deepEqual(
			to_cord_space_holds_by(holds, SPACE, AUTHOR).map((h) => h.body),
			['m1']
		);
		assert.deepEqual(to_cord_space_holds_by(holds, SPACE, null), []);
	});

	test('what’s dropped without a push is left out', () => {
		const holds = [
			create_chat_hold(1),
			create_chat_hold(2, { author_id: BEA }),
			create_chat_hold(3, { space_id: OTHER_SPACE })
		];
		const spaces = new Set([SPACE]);
		assert.deepEqual(
			to_cord_holds_known(holds, spaces, null).map((h) => h.body),
			['m1', 'm2']
		);
		assert.deepEqual(
			to_cord_holds_known(holds, spaces, (actor_id) => actor_id === AUTHOR).map((h) => h.body),
			['m1']
		);
	});
});

describe('where holds show', () => {
	test('chat: new messages, and edits by their message', () => {
		const edit = create_chat_hold(2, { act: 'edit', nonce: null, edits_id: id(7) });
		const placed = to_cord_chat_holds([create_chat_hold(1), edit]);
		assert.deepEqual(
			placed.creates.map((h) => h.body),
			['m1']
		);
		assert.strictEqual(placed.edits.get(id(7)), edit);
	});

	test('a forum list: new threads alone', () => {
		const thread = create_forum_hold(1, id(0), THREAD, { parent_id: null, thread_id: null });
		const reply = create_forum_hold(2, id(1), THREAD);
		assert.deepEqual(to_cord_forum_held_threads([thread, reply]), [thread]);
	});

	test('a thread: replies under their parents, edits by their posts, the rest at its foot', () => {
		const shown = new Set([id(1), id(2)]);
		const reply = create_forum_hold(1, id(1), THREAD);
		const orphan = create_forum_hold(2, id(9), THREAD);
		const edit = create_forum_hold(3, id(1), THREAD, {
			act: 'edit',
			parent_id: null,
			nonce: null,
			edits_id: id(2)
		});
		const elsewhere = create_forum_hold(4, id(1), id(99));
		const placed = to_cord_forum_thread_holds([reply, orphan, edit, elsewhere], THREAD, (p) =>
			shown.has(p)
		);
		assert.deepEqual(placed.replies.get(id(1)), [reply]);
		assert.strictEqual(placed.edits.get(id(2)), edit);
		assert.deepEqual(placed.elsewhere, [orphan]);
	});

	test('the queue: by space in the spaces’ order, oldest first', () => {
		const porch = create_space(SPACE, { kind: 'chat', name: 'porch' });
		const garden = create_space(OTHER_SPACE, { kind: 'forum', name: 'garden' });
		const later = create_chat_hold(1, { created_at: '2026-01-03T00:00:00Z' });
		const earlier = create_chat_hold(2, { created_at: '2026-01-02T00:00:00Z' });
		const in_garden = create_chat_hold(3, { space_id: OTHER_SPACE });
		const gone_space = create_chat_hold(4, { space_id: id(42) });
		const groups = to_cord_hold_groups([later, in_garden, earlier, gone_space], [garden, porch]);
		assert.deepEqual(
			groups.map((g) => [g.space.name, g.holds.map((h) => h.body)]),
			[
				['garden', ['m3']],
				['porch', ['m2', 'm1']]
			]
		);
		assert.isBelow(compare_cord_holds(earlier, later), 0);
	});

	test("the queue's sections: what waits, others' then your own, then what wasn't approved", () => {
		const porch = create_space(SPACE, { kind: 'chat', name: 'porch' });
		const garden = create_space(OTHER_SPACE, { kind: 'forum', name: 'garden' });
		const bea_waiting = create_chat_hold(1, { author_id: BEA });
		const own_waiting = create_chat_hold(2);
		const bea_refused = create_chat_hold(3, {
			author_id: BEA,
			state: 'refused',
			created_at: '2026-01-03T00:00:00Z'
		});
		const own_refused = create_chat_hold(4, {
			state: 'refused',
			created_at: '2026-01-02T00:00:00Z'
		});
		const garden_refused = create_chat_hold(5, {
			author_id: BEA,
			space_id: OTHER_SPACE,
			state: 'refused'
		});
		const all = [own_refused, bea_refused, garden_refused, own_waiting, bea_waiting];
		const names = (groups: ReturnType<typeof to_cord_hold_sections>['others']) =>
			groups.map((g) => [g.space.name, g.holds.map((h) => h.body)]);
		// a decider: others' waiting, their own, then every one declined, others' first in a space
		const deciding = to_cord_hold_sections(all, AUTHOR, true, [porch, garden]);
		assert.deepEqual(names(deciding.others), [['porch', ['m1']]]);
		assert.deepEqual(names(deciding.own), [['porch', ['m2']]]);
		assert.deepEqual(names(deciding.not_approved), [
			['porch', ['m3', 'm4']],
			['garden', ['m5']]
		]);
		// anyone else: their own alone, what waits above what wasn't approved
		const member = to_cord_hold_sections(all, AUTHOR, false, [porch, garden]);
		assert.deepEqual(names(member.others), []);
		assert.deepEqual(names(member.own), [['porch', ['m2']]]);
		assert.deepEqual(names(member.not_approved), [['porch', ['m4']]]);
	});
});

describe('words', () => {
	test('a span in whole units', () => {
		assert.strictEqual(to_cord_span_words(CORD_HOLD_REFUSED_KEEP_SECONDS), '30 days');
		assert.strictEqual(to_cord_span_words(86_400), '1 day');
		assert.strictEqual(to_cord_span_words(7_200), '2 hours');
		assert.strictEqual(to_cord_span_words(60), '1 minute');
		assert.strictEqual(
			CORD_HOLD_REFUSED_NOTE,
			"Only you and the cord's owners and stewards can see this. It's kept for 30 days after it wasn't approved, to copy, edit and send again, or dismiss."
		);
	});

	test('the marks', () => {
		assert.strictEqual(to_cord_hold_mark('waiting'), 'waiting for approval');
		assert.strictEqual(to_cord_hold_mark('approved'), 'waiting for approval');
		assert.strictEqual(to_cord_hold_mark('refused'), 'not approved');
	});

	test('what a hold is, and what its controls act on', () => {
		const message = create_chat_hold(1);
		const thread = create_forum_hold(2, id(0), THREAD, { parent_id: null, thread_id: null });
		const reply = create_forum_hold(3, id(1), THREAD);
		const edit = create_forum_hold(4, id(1), THREAD, { act: 'edit', parent_id: null });
		const titled = { ...edit, title: 'new title' };
		assert.strictEqual(to_cord_hold_what(message, 'chat'), 'a message');
		assert.strictEqual(
			to_cord_hold_what({ ...message, act: 'edit' }, 'chat'),
			'an edit of a message'
		);
		assert.strictEqual(to_cord_hold_what(thread, 'forum'), 'a new thread');
		assert.strictEqual(to_cord_hold_what(reply, 'forum'), 'a reply');
		assert.strictEqual(to_cord_hold_what(edit, 'forum'), 'an edit of a post');
		assert.strictEqual(to_cord_hold_what(titled, 'forum'), 'an edit of an opening post');
		assert.strictEqual(to_cord_hold_noun(message, 'chat'), 'message');
		assert.strictEqual(to_cord_hold_noun(thread, 'forum'), 'thread');
		assert.strictEqual(to_cord_hold_noun(reply, 'forum'), 'reply');
		assert.strictEqual(to_cord_hold_noun(edit, 'forum'), 'edit');
		assert.strictEqual(
			to_cord_hold_target('your', 'reply', 'waiting', 'Jan 1'),
			'your waiting reply from Jan 1'
		);
		assert.strictEqual(
			to_cord_hold_target('your', 'reply', 'refused', 'Jan 1'),
			"your reply from Jan 1 that wasn't approved"
		);
	});

	test('the edit rules by kind and title', () => {
		const message = create_chat_hold(1);
		assert.deepEqual(to_cord_hold_edit_rules(message, 'chat'), {
			max: CORD_CHAT_MESSAGE_MAX,
			allow_blank: false
		});
		const thread = create_forum_hold(2, id(0), THREAD, { parent_id: null, title: 'hello' });
		assert.deepEqual(to_cord_hold_edit_rules(thread, 'forum'), {
			max: CORD_FORUM_POST_MAX,
			allow_blank: false,
			title: 'hello'
		});
		const reply = create_forum_hold(3, id(1), THREAD);
		assert.isUndefined(to_cord_hold_edit_rules(reply, 'forum').title);
	});

	test("a held edit of a message with files may be blank, once what it's about says so", () => {
		const edit = create_chat_hold(1, { act: 'edit', nonce: null, edits_id: id(7) });
		const replaces = (attachment_count: number) => ({ title: null, body: '', attachment_count });
		assert.isFalse(to_cord_hold_edit_rules(edit, 'chat').allow_blank);
		assert.isFalse(to_cord_hold_edit_rules(edit, 'chat', null).allow_blank);
		assert.isFalse(to_cord_hold_edit_rules(edit, 'chat', replaces(0)).allow_blank);
		assert.isTrue(to_cord_hold_edit_rules(edit, 'chat', replaces(2)).allow_blank);
	});

	test("an edit's title shows when it changes the post's", () => {
		const edit = create_forum_hold(1, id(1), THREAD, { act: 'edit', parent_id: null });
		const replaces = { title: 'old', body: 'b', attachment_count: 0 };
		assert.isFalse(cord_hold_edit_changes_title(edit, replaces), 'no title: the post keeps its');
		assert.isFalse(cord_hold_edit_changes_title({ ...edit, title: 'old' }, replaces));
		assert.isTrue(cord_hold_edit_changes_title({ ...edit, title: 'new' }, replaces));
	});

	test('an edit names a title only when it was changed from the one its form opened with', () => {
		assert.isUndefined(to_cord_hold_title_change('old', 'old'), 'left as it opened');
		assert.strictEqual(to_cord_hold_title_change('new', 'old'), 'new');
		assert.strictEqual(to_cord_hold_title_change('', 'old'), '', 'blanked');
		assert.isUndefined(to_cord_hold_title_change(undefined, undefined), 'the body alone');
	});

	test('a quote is kept short, never the whole of a long post', () => {
		assert.strictEqual(to_cord_hold_quote('short and sweet'), 'short and sweet');
		const lines = Array.from({ length: CORD_HOLD_QUOTE_LINES_MAX + 2 }, (_, i) => `line ${i}`);
		assert.strictEqual(
			to_cord_hold_quote(lines.join('\n')),
			`${lines.slice(0, CORD_HOLD_QUOTE_LINES_MAX).join('\n')}…`
		);
		const long = 'word '.repeat(CORD_HOLD_QUOTE_LENGTH_MAX);
		const quote = to_cord_hold_quote(long);
		assert.ok(quote.endsWith('word…'), quote.slice(-20));
		assert.isAtMost(cord_text_length(quote), CORD_HOLD_QUOTE_LENGTH_MAX + 1);
		// one long word is cut where it must be
		const unbroken = 'x'.repeat(CORD_HOLD_QUOTE_LENGTH_MAX * 2);
		assert.strictEqual(to_cord_hold_quote(unbroken), `${'x'.repeat(CORD_HOLD_QUOTE_LENGTH_MAX)}…`);
		// code points, not code units
		const emoji = '🌱'.repeat(CORD_HOLD_QUOTE_LENGTH_MAX);
		assert.strictEqual(to_cord_hold_quote(emoji), emoji);
		// a space under half the length in, though past half of it in code units
		const early_space = `${'🌱'.repeat(71)} ${'🌱'.repeat(300)}`;
		assert.strictEqual(
			to_cord_hold_quote(early_space),
			`${'🌱'.repeat(71)} ${'🌱'.repeat(CORD_HOLD_QUOTE_LENGTH_MAX - 72)}…`
		);
		const late_space = `${'🌱'.repeat(200)} ${'🌱'.repeat(300)}`;
		assert.strictEqual(to_cord_hold_quote(late_space), `${'🌱'.repeat(200)}…`);
	});
});
