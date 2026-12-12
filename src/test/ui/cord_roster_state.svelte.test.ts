import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type {
	PresenceJoinedParams,
	PresenceLeftParams,
	PresenceSnapshot
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';

import { CordRosterState, create_cord_roster_handlers } from '#lib/ui/cord_roster_state.svelte.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const HEARTH = 'c0000000-0000-4000-8000-000000000003' as Uuid;
const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;

const snapshot = (set_id: Uuid, seq: number, actors: Array<Uuid>): PresenceSnapshot => ({
	set_id,
	seq,
	members: actors.map((actor_id) => ({ actor_id }))
});

const joined = (set_id: Uuid, seq: number, actor_id: Uuid): PresenceJoinedParams => ({
	set_id,
	seq,
	member: { actor_id }
});

const left = (set_id: Uuid, seq: number, actor_id: Uuid): PresenceLeftParams => ({
	set_id,
	seq,
	actor_id
});

describe('CordRosterState', () => {
	test('holds no roster until its snapshot lands, then the snapshot', () => {
		const roster = new CordRosterState();
		assert.isNull(roster.online(PORCH));
		assert.isFalse(roster.has_roster(PORCH));
		roster.receive_snapshots([snapshot(PORCH, 3, [ADA])]);
		assert.isTrue(roster.has_roster(PORCH));
		assert.deepEqual(roster.online(PORCH), [ADA]);
		assert.isTrue(roster.is_online(PORCH, ADA));
		assert.isFalse(roster.is_online(PORCH, BEA));
		assert.isNull(roster.online(BARN), 'another cord holds none');
	});

	test('an empty roster is held, and online is empty', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([snapshot(PORCH, 0, [])]);
		assert.deepEqual(roster.online(PORCH), []);
	});

	test('events past the seq apply, and those at or below it are stale', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([snapshot(PORCH, 5, [ADA])]);
		roster.receive_joined(joined(PORCH, 4, BEA));
		roster.receive_left(left(PORCH, 5, ADA));
		assert.deepEqual(roster.online(PORCH), [ADA], 'both predate the snapshot');
		roster.receive_joined(joined(PORCH, 6, BEA));
		assert.deepEqual(roster.online(PORCH), [ADA, BEA]);
		roster.receive_left(left(PORCH, 7, ADA));
		assert.deepEqual(roster.online(PORCH), [BEA]);
		roster.receive_joined(joined(PORCH, 7, ADA));
		assert.deepEqual(roster.online(PORCH), [BEA], 'a repeat of a seq is stale');
		assert.strictEqual(roster.rosters.get(PORCH)?.seq, 7);
	});

	test('events before the snapshot wait, then replay past its seq', () => {
		const roster = new CordRosterState();
		roster.receive_joined(joined(PORCH, 2, ADA));
		roster.receive_joined(joined(PORCH, 4, BEA));
		assert.isNull(roster.online(PORCH), 'nothing shows before the snapshot');
		roster.receive_snapshots([snapshot(PORCH, 3, [ADA])]);
		assert.deepEqual(roster.online(PORCH), [ADA, BEA], 'the one past seq 3 replays');
		assert.strictEqual(roster.rosters.get(PORCH)?.seq, 4);
	});

	test('a person is one entry, whatever the server repeats', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([snapshot(PORCH, 1, [ADA, BEA])]);
		// the server tells a person's first hold alone, but a join of someone
		// held already replaces them rather than listing them twice
		roster.receive_joined(joined(PORCH, 2, ADA));
		assert.deepEqual(roster.online(PORCH), [BEA, ADA]);
		roster.receive_left(left(PORCH, 3, ADA));
		assert.isFalse(roster.is_online(PORCH, ADA));
		assert.deepEqual(roster.online(PORCH), [BEA]);
	});

	test('a release forgets its cords, waiting events included, and a clear every cord', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([snapshot(PORCH, 1, [ADA]), snapshot(BARN, 1, [BEA])]);
		roster.release([PORCH]);
		assert.isFalse(roster.has_roster(PORCH));
		assert.isTrue(roster.has_roster(BARN));
		assert.deepEqual(roster.online(BARN), [BEA]);

		// an event waiting on a snapshot is forgotten with its cord, so the
		// next watch's snapshot isn't replayed over by a set since gone
		roster.receive_joined(joined(PORCH, 9, BEA));
		roster.release([PORCH]);
		roster.receive_snapshots([snapshot(PORCH, 0, [])]);
		assert.deepEqual(roster.online(PORCH), []);

		roster.receive_joined(joined(HEARTH, 1, ADA));
		roster.clear();
		assert.strictEqual(roster.rosters.size, 0);
		roster.receive_snapshots([snapshot(HEARTH, 0, [])]);
		assert.deepEqual(roster.online(HEARTH), [], 'a clear forgets waiting events too');
	});
});

describe('create_cord_roster_handlers', () => {
	const event = (input: unknown) => ({ data: { input } }) as any;

	test('the presence events of a cord the tab hears reach the roster, and no other', () => {
		const roster = new CordRosterState();
		const handlers = create_cord_roster_handlers(roster, (cord_id) => cord_id === PORCH) as Record<
			string,
			{ receive: (event: any) => unknown }
		>;
		assert.deepEqual(Object.keys(handlers).sort(), ['presence_joined', 'presence_left']);
		roster.receive_snapshots([snapshot(PORCH, 0, [])]);
		handlers.presence_joined!.receive(event(joined(PORCH, 1, ADA)));
		assert.deepEqual(roster.online(PORCH), [ADA]);
		handlers.presence_left!.receive(event(left(PORCH, 2, ADA)));
		assert.deepEqual(roster.online(PORCH), []);

		// a set the tab doesn't hear: dropped, so nothing waits for a snapshot
		handlers.presence_joined!.receive(event(joined(BARN, 5, ADA)));
		roster.receive_snapshots([snapshot(BARN, 0, [])]);
		assert.deepEqual(roster.online(BARN), [], 'nothing replayed');
	});
});
