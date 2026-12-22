/**
 * What the `CordChatState` suites share: a chat space, `HEARTH` of the cord
 * `PORCH`, the state opened on it as `ME`, and `ada`, who writes in it.
 *
 * @module
 */

import { assert } from 'vitest';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type {
	CordChatMessageJson,
	CordChatSentOutput,
	CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CordChatState, type CordChatMessageEntry } from '#lib/ui/cord_chat_state.svelte.ts';
import type { CordTextSent, CordTextSettled } from '#lib/ui/cord_text_draft.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_chat_message } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';
import type { HeldCall } from './held_calls_test_helpers.ts';

export const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
export const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
export const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
/** The signed-in actor, whose messages are this tab's own. */
export const ME = '66666666-6666-4666-8666-666666666666' as Uuid;

/** The space every state here is for. */
export const IDS = { cord_id: PORCH, space_id: HEARTH };

/** The message of `HEARTH` numbered `seq`, by ada. */
export const message = (
	seq: number,
	overrides: Partial<CordChatMessageJson> = {}
): CordChatMessageJson =>
	create_chat_message(seq, { space_id: HEARTH, author_id: ADA, ...overrides });

/** The answer to a create or an edit that needed no approval. */
export const to_written = (m: CordChatMessageJson): CordChatSentOutput => ({
	outcome: 'written',
	message: m
});

/**
 * Open `HEARTH` over `held`, a suite's API with its lists answered by hand,
 * with its newest page `page`, its cord subscribed as of `since` before the
 * page was asked for (`null`: not subscribed).
 */
export const open_chat = async <
	T extends {
		api: ThrowingApi<FrontendActionsApi>;
		lists: Array<HeldCall<'cord_chat_message_list'>>;
	}
>(
	held: T,
	page: Array<CordChatMessageJson>,
	has_more: boolean,
	since: number | null = null
): Promise<T & { chat: CordChatState; timers: FakeTimers; held_holds: Array<CordHoldJson> }> => {
	const timers = new FakeTimers();
	const held_holds: Array<CordHoldJson> = [];
	const chat = new CordChatState({
		api: held.api,
		...IDS,
		timers,
		get_self_actor_id: () => ME,
		on_held: (hold) => held_holds.push(hold)
	});
	chat.set_subscribed(since);
	const fetched = chat.fetch();
	held.lists[0]!.answer({ messages: page, has_more });
	await fetched;
	return { ...held, chat, timers, held_holds };
};

/** A push of `m` to its space. */
export const push = (chat: CordChatState, m: CordChatMessageJson): void =>
	chat.receive({ cord_id: PORCH, space_id: m.space_id, message: m });

/** The entry for `seq`. */
export const entry_of = (chat: CordChatState, seq: number): CordChatMessageEntry => {
	const entry = chat.messages.find((e) => e.message.seq === seq);
	assert.ok(entry, `seq ${seq}`);
	return entry;
};

/** How a text `send` took will settle. */
export const settled_of = (sent: CordTextSent): Promise<CordTextSettled> => {
	assert.ok(sent.ok, 'taken');
	return sent.settled;
};
