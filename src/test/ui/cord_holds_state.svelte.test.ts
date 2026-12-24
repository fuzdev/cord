import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	ERROR_CORD_HOLD_CHANGED,
	ERROR_CORD_HOLD_NOT_FOUND,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CordHoldsState } from '#lib/ui/cord_holds_state.svelte.ts';
import {
	CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS,
	CORD_HOLD_EMPTY_MESSAGE,
	CORD_HOLD_GONE_MESSAGE,
	to_cord_hold_too_long_message
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { cord_error_text } from './cord_error_text.ts';
import { create_chat_hold, create_chat_message } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';
import { hold_calls } from './held_calls_test_helpers.ts';

type Api = ThrowingApi<FrontendActionsApi>;

const CORD = '11111111-1111-4111-8111-111111111111' as Uuid;
const OTHER_CORD = '99999999-9999-4999-8999-999999999999' as Uuid;
const AUTHOR = '44444444-4444-4444-8444-444444444444' as Uuid;
const OTHER_AUTHOR = '66666666-6666-4666-8666-666666666666' as Uuid;

/** `hold` erased as the server pushes it gone, one revision on. */
const gone = (hold: CordHoldJson, state: 'approved' | 'withdrawn'): CordHoldJson => ({
	...hold,
	body: '',
	attachments: [],
	revision: hold.revision + 1,
	state
});

/** `hold` refused, as the server answers and pushes it, one revision on. */
const refuse = (hold: CordHoldJson): CordHoldJson => ({
	...hold,
	revision: hold.revision + 1,
	state: 'refused'
});

/** A push of `hold` in its cord. */
const push = (hold: CordHoldJson) => ({ cord_id: hold.cord_id, space_id: hold.space_id, hold });

/** Lists answered by hand, in call order. */
const hold_finds = () =>
	hold_calls(['cord_hold_find'], (holds: Array<CordHoldJson>) => ({ holds }));

const create_state = (api: Partial<Api>, timers = new FakeTimers()) =>
	new CordHoldsState({ api: create_stub_api<Api>(api), timers });

describe('CordHoldsState', () => {
	test('fetch loads the holds, and another cord forgets them', async () => {
		const state = create_state({
			cord_hold_find: (input: { cord_id: string }) =>
				Promise.resolve({ holds: input.cord_id === CORD ? [create_chat_hold(1)] : [] })
		});
		await state.fetch(CORD);
		assert.strictEqual(state.loaded_cord_id, CORD);
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1']
		);
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m1']
		);
		await state.fetch(OTHER_CORD);
		assert.deepEqual(state.shown, []);
		// a push for a cord it has moved off is dropped
		state.receive(push(create_chat_hold(2)));
		assert.deepEqual(state.shown, []);
	});

	test('pushes merge in any order', async () => {
		const state = create_state({ cord_hold_find: () => Promise.resolve({ holds: [] }) });
		await state.fetch(CORD);
		const waiting = create_chat_hold(1);
		const refused = refuse(waiting);
		const reopened = { ...waiting, revision: 2, body: 'again' };
		state.receive(push(refused));
		state.receive(push(waiting));
		assert.strictEqual(state.get(waiting.id)?.state, 'refused');
		state.receive(push(reopened));
		state.receive(push(refused));
		assert.strictEqual(state.get(waiting.id)?.body, 'again');
		assert.strictEqual(state.get(waiting.id)?.state, 'waiting');
		state.receive(push(gone(reopened, 'withdrawn')));
		state.receive(push(reopened));
		assert.deepEqual(state.shown, []);
	});

	test('a send’s hold shows at once, and gives way to its written message, approval first', async () => {
		const state = create_state({ cord_hold_find: () => Promise.resolve({ holds: [] }) });
		await state.fetch(CORD);
		const hold = create_chat_hold(1);
		state.held(hold);
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1']
		);
		// approved, its message not yet here: it keeps showing, with its words
		state.receive(push(gone(hold, 'approved')));
		assert.deepEqual(
			state.shown.map((h) => [h.body, h.state]),
			[['m1', 'approved']]
		);
		assert.deepEqual(state.open, []);
		// another member's message under the same nonce isn't it
		state.note_written(CORD, create_chat_message(7, { author_id: null, nonce: 'n1' }));
		assert.lengthOf(state.shown, 1);
		state.note_written(CORD, create_chat_message(7, { author_id: AUTHOR, nonce: 'n1' }));
		assert.deepEqual(state.shown, []);
	});

	test('the written message first hides the hold, and the approval after changes nothing', async () => {
		const state = create_state({ cord_hold_find: () => Promise.resolve({ holds: [] }) });
		await state.fetch(CORD);
		const hold = create_chat_hold(1);
		state.held(hold);
		state.note_written(CORD, create_chat_message(7, { author_id: AUTHOR, nonce: 'n1' }));
		assert.deepEqual(state.shown, []);
		state.receive(push(gone(hold, 'approved')));
		state.receive(push(hold));
		assert.deepEqual(state.shown, []);
	});

	test('a new subscription reads again, dropping what it lacks unless pushed meanwhile', async () => {
		const held = hold_finds();
		const timers = new FakeTimers();
		const state = create_state(held.methods, timers);
		const first = create_chat_hold(1);
		const second = create_chat_hold(2);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([first, second]);
		await fetched;
		state.set_subscribed(1);
		assert.lengthOf(held.calls, 2);
		// pushed while the read is on its way, which may predate it
		const third = create_chat_hold(3);
		state.receive(push(third));
		held.calls[1]!.answer([first]);
		await wait();
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1', 'm3']
		);
		// and an older copy can't bring back one dropped
		state.receive(push(second));
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1', 'm3']
		);
	});

	test('a read drops an approved hold still awaiting its message', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const hold = create_chat_hold(1);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await fetched;
		state.receive(push(gone(hold, 'approved')));
		assert.lengthOf(state.shown, 1);
		state.set_subscribed(1);
		held.calls[1]!.answer([]);
		await wait();
		assert.deepEqual(state.shown, []);
	});

	test('overlapping reads each keep what was pushed while they were on their way', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([]);
		await fetched;
		// a catch-up read, then a fetch of the loaded cord, both on their way
		state.set_subscribed(1);
		const refetched = state.fetch(CORD);
		assert.lengthOf(held.calls, 3);
		const pushed = create_chat_hold(1);
		state.receive(push(pushed));
		// the catch-up predates the push, the fetch lists it
		held.calls[1]!.answer([]);
		held.calls[2]!.answer([pushed]);
		await refetched;
		await wait();
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1']
		);
	});

	test('a read answered after one begun later is too old to take', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const hold = create_chat_hold(1);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([]);
		await fetched;
		state.set_subscribed(1);
		const refetched = state.fetch(CORD);
		// the later read lists the hold first, and the earlier one, lacking it, lands after
		held.calls[2]!.answer([hold]);
		await refetched;
		held.calls[1]!.answer([]);
		await wait();
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1']
		);
	});

	test('a hold a read dropped comes back when a later read lists it, never from a push', async () => {
		const held = hold_finds();
		const timers = new FakeTimers();
		const state = create_state(held.methods, timers);
		const hold = create_chat_hold(1);
		const first = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await first;
		// read without it, as when its space is hidden from the reader
		state.set_subscribed(1);
		held.calls[1]!.answer([]);
		await wait();
		assert.deepEqual(state.shown, []);
		state.receive(push(hold));
		assert.deepEqual(state.shown, []);
		// and listed again, as when the space is shown to them again
		const again = state.fetch(CORD);
		held.calls[2]!.answer([hold]);
		await again;
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m1']
		);
	});

	test('a withdrawal pushed while a read that lists the hold again is on its way stays', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const hold = create_chat_hold(1);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await fetched;
		state.set_subscribed(1);
		held.calls[1]!.answer([]);
		await wait();
		// a read begun, which lists it waiting; then it's withdrawn
		const again = state.fetch(CORD);
		state.receive(push(gone(hold, 'withdrawn')));
		held.calls[2]!.answer([hold]);
		await again;
		assert.deepEqual(state.shown, []);
		assert.deepEqual(state.open, []);
	});

	test('a refusal pushed while a read that lists the hold again is on its way shows refused', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const hold = create_chat_hold(1);
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await fetched;
		state.set_subscribed(1);
		held.calls[1]!.answer([]);
		await wait();
		const again = state.fetch(CORD);
		state.receive(push(refuse(hold)));
		held.calls[2]!.answer([hold]);
		await again;
		assert.deepEqual(
			state.shown.map((h) => h.state),
			['refused']
		);
	});

	test('a hold a verb found gone shows again when a later read lists it', async () => {
		const hold = create_chat_hold(1, { author_id: OTHER_AUTHOR });
		const held = hold_finds();
		const state = create_state({
			...held.methods,
			cord_hold_approve: () => Promise.reject(rpc_error(ERROR_CORD_HOLD_NOT_FOUND))
		});
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await fetched;
		// no longer the caller's to decide: not found
		assert.isFalse(await state.approve(hold));
		assert.deepEqual(state.open, []);
		// a push can't show it again, a read begun after can
		state.receive(push(hold));
		assert.deepEqual(state.open, []);
		const again = state.fetch(CORD);
		held.calls[1]!.answer([hold]);
		await again;
		assert.deepEqual(
			state.open.map((h) => h.id),
			[hold.id]
		);
	});

	test('a hold a verb found gone stays hidden from every read begun before, even as one lacks it', async () => {
		const hold = create_chat_hold(1, { author_id: OTHER_AUTHOR });
		const held = hold_finds();
		const state = create_state({
			...held.methods,
			cord_hold_approve: () => Promise.reject(rpc_error(ERROR_CORD_HOLD_NOT_FOUND))
		});
		const fetched = state.fetch(CORD);
		held.calls[0]!.answer([hold]);
		await fetched;
		// a catch-up read, then a fetch of the loaded cord, both on their way
		state.set_subscribed(1);
		const refetched = state.fetch(CORD);
		assert.lengthOf(held.calls, 3);
		assert.isFalse(await state.approve(hold));
		held.calls[1]!.answer([]);
		await wait();
		held.calls[2]!.answer([hold]);
		await refetched;
		assert.deepEqual(state.open, []);
	});

	test('a read as a decider lists others’ holds, and again after a read as a member', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const own = create_chat_hold(1);
		const others = create_chat_hold(2, { author_id: OTHER_AUTHOR });
		const as_member = state.fetch(CORD);
		held.calls[0]!.answer([own]);
		await as_member;
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m1']
		);
		// promoted: the layout reads again
		const promoted = state.fetch(CORD);
		held.calls[1]!.answer([own, others]);
		await promoted;
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m1', 'm2']
		);
		const demoted = state.fetch(CORD);
		held.calls[2]!.answer([own]);
		await demoted;
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m1']
		);
		const promoted_again = state.fetch(CORD);
		held.calls[3]!.answer([own, others]);
		await promoted_again;
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m1', 'm2']
		);
	});

	test('what shows is oldest first, whatever order it arrives in', async () => {
		const older = create_chat_hold(2, { created_at: '2026-01-01T00:00:01Z' });
		const newer = create_chat_hold(1, { created_at: '2026-01-01T00:00:02Z' });
		const newest = create_chat_hold(3, { created_at: '2026-01-01T00:00:03Z' });
		const state = create_state({
			cord_hold_find: () => Promise.resolve({ holds: [newest, newer, older] })
		});
		await state.fetch(CORD);
		assert.deepEqual(
			state.shown.map((h) => h.body),
			['m2', 'm1', 'm3']
		);
		assert.deepEqual(
			state.open.map((h) => h.body),
			['m2', 'm1', 'm3']
		);
	});

	test('an approved edit gives way to its post past the revision it was held over', async () => {
		const state = create_state({ cord_hold_find: () => Promise.resolve({ holds: [] }) });
		await state.fetch(CORD);
		const message = create_chat_message(5, { author_id: AUTHOR, revision: 1 });
		const edit = create_chat_hold(1, {
			act: 'edit',
			nonce: null,
			edits_id: message.id,
			edits_revision: 1
		});
		state.held(edit);
		state.receive(push(gone(edit, 'approved')));
		// the message as it was, pushed late, isn't the approved edit
		state.note_written(CORD, message);
		assert.lengthOf(state.shown, 1);
		state.note_written(CORD, { ...message, revision: 2 });
		assert.deepEqual(state.shown, []);
	});

	test('withdraw merges what it answers, and a hold not found is dropped with no error', async () => {
		const first = create_chat_hold(1);
		const second = create_chat_hold(2);
		const state = create_state({
			cord_hold_find: () => Promise.resolve({ holds: [first, second] }),
			cord_hold_withdraw: (input: { hold_id: string }) =>
				input.hold_id === first.id
					? Promise.resolve({ hold: gone(first, 'withdrawn') })
					: Promise.reject(rpc_error(ERROR_CORD_HOLD_NOT_FOUND))
		});
		await state.fetch(CORD);
		assert.isTrue(await state.withdraw(first));
		assert.isTrue(await state.withdraw(second));
		assert.deepEqual(state.shown, []);
		assert.isNull(state.hold_withdraw.error(second.id));
	});

	test('update checks the words, sends a refused one again, and drops one not found', async () => {
		const waiting = create_chat_hold(1);
		const refused = create_chat_hold(2, { state: 'refused' });
		const expired = create_chat_hold(3);
		const sent: Array<{ hold_id: string; body: string; title?: string }> = [];
		const state = create_state({
			cord_hold_find: () => Promise.resolve({ holds: [waiting, refused, expired] }),
			cord_hold_update: (input: { hold_id: string; body: string; title?: string }) => {
				sent.push(input);
				if (input.hold_id === expired.id) {
					return Promise.reject(rpc_error(ERROR_CORD_HOLD_NOT_FOUND));
				}
				const hold = input.hold_id === waiting.id ? waiting : refused;
				return Promise.resolve({
					hold: { ...hold, body: input.body, revision: hold.revision + 1, state: 'waiting' }
				});
			}
		});
		await state.fetch(CORD);
		const rules = { max: 5, allow_blank: false };
		assert.deepEqual(state.update(waiting.id, '  ', rules), {
			ok: false,
			message: CORD_HOLD_EMPTY_MESSAGE
		});
		assert.deepEqual(state.update(waiting.id, '123456', rules), {
			ok: false,
			message: to_cord_hold_too_long_message(5)
		});
		// the same words waiting change nothing, and send nothing
		const same = state.update(waiting.id, 'm1', rules);
		assert.isTrue(same.ok && (await same.settled).ok);
		assert.deepEqual(sent, []);
		const changed = state.update(waiting.id, 'new', rules);
		assert.isTrue(changed.ok && (await changed.settled).ok);
		assert.strictEqual(state.get(waiting.id)?.body, 'new');
		// a refused one's same words send it again
		const again = state.update(refused.id, 'm2', { ...rules, title: 'a title' });
		assert.isTrue(again.ok && (await again.settled).ok);
		assert.strictEqual(state.get(refused.id)?.state, 'waiting');
		assert.strictEqual(sent.at(-1)?.title, 'a title');
		const lost = state.update(expired.id, 'gone', rules);
		assert.ok(lost.ok);
		assert.deepEqual(await lost.settled, { ok: true, gone: true }, 'its words went nowhere');
		assert.isUndefined(state.shown.find((h) => h.id === expired.id));
		assert.deepEqual(state.update(expired.id, 'more', rules), {
			ok: false,
			message: CORD_HOLD_GONE_MESSAGE
		});
	});

	test('a held edit changed back to its post’s words is answered withdrawn, and goes', async () => {
		const message = create_chat_message(5, { author_id: AUTHOR });
		const edit = create_chat_hold(1, {
			act: 'edit',
			nonce: null,
			edits_id: message.id,
			edits_revision: 0,
			body: 'changed'
		});
		const state = create_state({
			cord_hold_find: () => Promise.resolve({ holds: [edit] }),
			cord_hold_update: () => Promise.resolve({ hold: gone(edit, 'withdrawn') })
		});
		await state.fetch(CORD);
		const back = state.update(edit.id, message.body, { max: 50, allow_blank: false });
		assert.isTrue(back.ok && (await back.settled).ok);
		assert.strictEqual(state.get(edit.id)?.state, 'withdrawn');
		assert.deepEqual(state.shown, []);
		assert.deepEqual(state.open, []);
	});

	test('approve sends the revision held; refused as changed, it reads again', async () => {
		let hold = create_chat_hold(1);
		const approved: Array<number> = [];
		let finds = 0;
		const state = create_state({
			cord_hold_find: () => {
				finds++;
				return Promise.resolve({ holds: [hold] });
			},
			cord_hold_approve: (input: { revision: number }) => {
				approved.push(input.revision);
				return input.revision === hold.revision
					? Promise.resolve({ hold: gone(hold, 'approved') })
					: Promise.reject(rpc_error(ERROR_CORD_HOLD_CHANGED));
			},
			cord_hold_refuse: () => Promise.resolve({ hold: refuse(hold) })
		});
		await state.fetch(CORD);
		const read = state.get(hold.id)!;
		hold = { ...hold, revision: 1, body: 'changed' };
		assert.isFalse(await state.approve(read));
		assert.strictEqual(
			cord_error_text(state.hold_approve.error(hold.id), CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS),
			'It changed since you read it. It shows as it is now, to look over again.'
		);
		await wait();
		assert.strictEqual(finds, 2);
		assert.strictEqual(state.get(hold.id)?.body, 'changed');
		assert.isTrue(await state.approve(state.get(hold.id)!));
		assert.deepEqual(approved, [0, 1]);
		// a decider's queue drops it at once
		assert.deepEqual(state.open, []);
	});

	test('refuse sends the revision held and merges the refusal', async () => {
		// changed twice since it was held, so the revision sent is the copy's own
		const hold = create_chat_hold(1, { revision: 2 });
		const refused: Array<number> = [];
		const state = create_state({
			cord_hold_find: () => Promise.resolve({ holds: [hold] }),
			cord_hold_refuse: (input: { revision: number }) => {
				refused.push(input.revision);
				return Promise.resolve({ hold: refuse(hold) });
			}
		});
		await state.fetch(CORD);
		assert.isTrue(await state.refuse(hold));
		assert.deepEqual(refused, [2]);
		assert.deepEqual(
			state.open.map((h) => [h.state, h.revision]),
			[['refused', 3]]
		);
	});

	test('refused as changed, a refusal reads again and shows it as it is now', async () => {
		let hold = create_chat_hold(1);
		let finds = 0;
		const state = create_state({
			cord_hold_find: () => {
				finds++;
				return Promise.resolve({ holds: [hold] });
			},
			cord_hold_refuse: (input: { revision: number }) =>
				input.revision === hold.revision
					? Promise.resolve({ hold: refuse(hold) })
					: Promise.reject(rpc_error(ERROR_CORD_HOLD_CHANGED))
		});
		await state.fetch(CORD);
		const read = state.get(hold.id)!;
		// another decider refused it meanwhile
		hold = refuse(hold);
		assert.isFalse(await state.refuse(read));
		assert.strictEqual(
			cord_error_text(state.hold_refuse.error(hold.id), CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS),
			'It changed since you read it. It shows as it is now, to look over again.'
		);
		await wait();
		assert.strictEqual(finds, 2);
		assert.deepEqual(
			state.open.map((h) => [h.state, h.revision]),
			[['refused', 1]]
		);
	});

	test('reset forgets the cord and its holds, and a read on its way lands nowhere', async () => {
		const held = hold_finds();
		const state = create_state(held.methods);
		const first = state.fetch(CORD);
		held.calls[0]!.answer([create_chat_hold(1)]);
		await first;
		assert.lengthOf(state.shown, 1);
		state.set_subscribed(1);
		state.reset();
		assert.isNull(state.cord_id);
		assert.deepEqual(state.shown, []);
		held.calls[1]!.answer([create_chat_hold(2)]);
		await wait();
		assert.deepEqual(state.shown, []);
		assert.isNull(state.loaded_cord_id);
	});

	test('held_create knows a new post held here, whatever its state, by author and nonce', async () => {
		const state = create_state({ cord_hold_find: () => Promise.resolve({ holds: [] }) });
		await state.fetch(CORD);
		const hold = create_chat_hold(1);
		state.held(hold);
		state.receive(push(gone(hold, 'approved')));
		assert.isTrue(state.held_create({ author_id: AUTHOR, nonce: 'n1' }));
		assert.isFalse(state.held_create({ author_id: null, nonce: 'n1' }));
		assert.isFalse(state.held_create({ author_id: AUTHOR, nonce: 'n2' }));
	});
});
