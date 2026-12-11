import { assert, describe, test, vi } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type {
	MemberId,
	RoomMember,
	RoomMemberJoinedParams,
	RoomMemberLeftParams,
	RoomSeatLostParams
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';

import {
	CordRosterState,
	create_cord_room_routing_handlers
} from '#lib/ui/cord_roster_state.svelte.ts';
import type { FrontendActionHandlers } from '#lib/frontend_action_types.ts';

const PORCH = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const BARN = 'c0000000-0000-4000-8000-000000000002' as Uuid;
const HEARTH = '10000000-0000-4000-8000-000000000001' as Uuid;
const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;

const seat = (member_id: string, actor_id: Uuid): RoomMember => ({
	member_id: member_id as MemberId,
	actor_id,
	state: null
});

const joined = (room_id: Uuid, seq: number, member: RoomMember): RoomMemberJoinedParams => ({
	room_id,
	seq,
	member
});

const left = (room_id: Uuid, seq: number, member_id: string): RoomMemberLeftParams =>
	({ room_id, seq, member_id, reason: 'left' }) as unknown as RoomMemberLeftParams;

const lost = (room_id: Uuid, member_id: string): RoomSeatLostParams =>
	({ room_id, member_id, reason: 'access_ended', moved_to: null }) as unknown as RoomSeatLostParams;

describe('CordRosterState', () => {
	test('holds no roster until its snapshot lands, then the snapshot', () => {
		const roster = new CordRosterState();
		assert.isNull(roster.online(PORCH));
		assert.isFalse(roster.has_roster(PORCH));
		roster.receive_snapshots([{ cord_id: PORCH, seq: 3, members: [seat('m1', ADA)] }]);
		assert.isTrue(roster.has_roster(PORCH));
		assert.deepEqual(roster.online(PORCH), [ADA]);
		assert.isTrue(roster.is_online(PORCH, ADA));
		assert.isFalse(roster.is_online(PORCH, BEA));
		assert.isNull(roster.online(BARN), 'another cord holds none');
	});

	test('an empty roster is held, and online is empty', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([{ cord_id: PORCH, seq: 0, members: [] }]);
		assert.deepEqual(roster.online(PORCH), []);
	});

	test('events past the seq apply, and those at or below it are stale', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([{ cord_id: PORCH, seq: 5, members: [seat('m1', ADA)] }]);
		roster.receive_member_joined(joined(PORCH, 4, seat('m0', BEA)));
		roster.receive_member_left(left(PORCH, 5, 'm1'));
		assert.deepEqual(roster.online(PORCH), [ADA], 'both predate the snapshot');
		roster.receive_member_joined(joined(PORCH, 6, seat('m2', BEA)));
		assert.deepEqual(roster.online(PORCH), [ADA, BEA]);
		roster.receive_member_left(left(PORCH, 7, 'm1'));
		assert.deepEqual(roster.online(PORCH), [BEA]);
		roster.receive_member_joined(joined(PORCH, 7, seat('m1', ADA)));
		assert.deepEqual(roster.online(PORCH), [BEA], 'a repeat of a seq is stale');
		assert.strictEqual(roster.rosters.get(PORCH)?.seq, 7);
	});

	test('events before the snapshot wait, then replay past its seq', () => {
		const roster = new CordRosterState();
		roster.receive_member_joined(joined(PORCH, 2, seat('m1', ADA)));
		roster.receive_member_joined(joined(PORCH, 4, seat('m2', BEA)));
		assert.isNull(roster.online(PORCH), 'nothing shows before the snapshot');
		roster.receive_snapshots([{ cord_id: PORCH, seq: 3, members: [seat('m1', ADA)] }]);
		assert.deepEqual(roster.online(PORCH), [ADA, BEA], 'the one past seq 3 replays');
		assert.strictEqual(roster.rosters.get(PORCH)?.seq, 4);
	});

	test('one person in several tabs is online once, until their last tab leaves', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([
			{ cord_id: PORCH, seq: 1, members: [seat('m1', ADA), seat('m2', BEA)] }
		]);
		roster.receive_member_joined(joined(PORCH, 2, seat('m3', ADA)));
		roster.receive_member_joined(joined(PORCH, 3, seat('m4', ADA)));
		assert.deepEqual(roster.online(PORCH), [ADA, BEA]);
		roster.receive_member_left(left(PORCH, 4, 'm1'));
		roster.receive_member_left(left(PORCH, 5, 'm3'));
		assert.isTrue(roster.is_online(PORCH, ADA), 'one tab is left');
		roster.receive_member_left(left(PORCH, 6, 'm4'));
		assert.isFalse(roster.is_online(PORCH, ADA));
		assert.deepEqual(roster.online(PORCH), [BEA]);
	});

	test('a leave drops the seat whatever its reason', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([{ cord_id: PORCH, seq: 1, members: [seat('m1', ADA)] }]);
		roster.receive_member_left({
			room_id: PORCH,
			seq: 2,
			member_id: 'm1' as MemberId
		} as unknown as RoomMemberLeftParams);
		assert.deepEqual(roster.online(PORCH), []);
	});

	test('a rejoined seat replaces the one with its member id', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([{ cord_id: PORCH, seq: 1, members: [seat('m1', ADA)] }]);
		roster.receive_member_joined(joined(PORCH, 2, seat('m1', ADA)));
		assert.strictEqual(roster.rosters.get(PORCH)?.members.length, 1);
	});

	test("this tab's own seat lost leaves the roster, and the roster stays", () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([
			{ cord_id: PORCH, seq: 4, members: [seat('mine', ADA), seat('m2', BEA)] }
		]);
		roster.receive_seat_lost(lost(PORCH, 'mine'));
		assert.deepEqual(roster.online(PORCH), [BEA]);
		assert.isTrue(roster.has_roster(PORCH), 'a lost seat never ends the cord');
		assert.strictEqual(roster.rosters.get(PORCH)?.seq, 4, 'it carries no seq');
		// the watch hears the seat leave too, which then changes nothing
		roster.receive_member_left(left(PORCH, 5, 'mine'));
		assert.deepEqual(roster.online(PORCH), [BEA]);
		roster.receive_seat_lost(lost(BARN, 'mine'));
		assert.isFalse(roster.has_roster(BARN), 'a cord without a roster is left alone');
	});

	test('a release forgets its cords, waiting events included, and a clear every cord', () => {
		const roster = new CordRosterState();
		roster.receive_snapshots([
			{ cord_id: PORCH, seq: 1, members: [seat('m1', ADA)] },
			{ cord_id: BARN, seq: 1, members: [seat('m2', BEA)] }
		]);
		roster.release([PORCH]);
		assert.isFalse(roster.has_roster(PORCH));
		assert.deepEqual(roster.online(BARN), [BEA]);

		// an event waiting on a snapshot is forgotten with its cord, so the
		// next subscribe's snapshot isn't replayed over by a room since gone
		roster.receive_member_joined(joined(PORCH, 9, seat('m9', BEA)));
		roster.release([PORCH]);
		roster.receive_snapshots([{ cord_id: PORCH, seq: 0, members: [] }]);
		assert.deepEqual(roster.online(PORCH), []);

		roster.receive_member_joined(joined(HEARTH, 1, seat('m3', ADA)));
		roster.clear();
		assert.strictEqual(roster.rosters.size, 0);
		roster.receive_snapshots([{ cord_id: HEARTH, seq: 0, members: [] }]);
		assert.deepEqual(roster.online(HEARTH), [], 'a clear forgets waiting events too');
	});
});

describe('create_cord_room_routing_handlers', () => {
	const event = (input: unknown) => ({ data: { input } }) as any;

	const create = () => {
		const roster = new CordRosterState();
		const line_calls: Array<[string, unknown]> = [];
		const lines: FrontendActionHandlers = {
			room_member_joined: {
				receive: ({ data }) => void line_calls.push(['room_member_joined', data.input])
			},
			room_member_left: {
				receive: ({ data }) => void line_calls.push(['room_member_left', data.input])
			},
			room_seat_lost: {
				receive: ({ data }) => void line_calls.push(['room_seat_lost', data.input])
			},
			room_message: { receive: ({ data }) => void line_calls.push(['room_message', data.input]) }
		};
		const handlers = create_cord_room_routing_handlers({
			is_cord: (room_id) => room_id === PORCH,
			roster,
			lines
		}) as Record<string, { receive: (event: any) => unknown }>;
		return { roster, line_calls, handlers };
	};

	test("a cord's room events go to the roster, and a line's to the line", () => {
		const { roster, line_calls, handlers } = create();
		roster.receive_snapshots([{ cord_id: PORCH, seq: 0, members: [] }]);
		handlers.room_member_joined!.receive(event(joined(PORCH, 1, seat('m1', ADA))));
		handlers.room_member_joined!.receive(event(joined(HEARTH, 1, seat('m2', BEA))));
		assert.deepEqual(roster.online(PORCH), [ADA]);
		assert.isNull(roster.online(HEARTH), 'the roster never sees a line');
		assert.deepEqual(
			line_calls.map(([method, input]) => [method, (input as { room_id: string }).room_id]),
			[['room_member_joined', HEARTH]],
			'the line never sees a cord'
		);

		// a cord's lost seat goes to the roster too, never the line
		handlers.room_seat_lost!.receive(event(lost(PORCH, 'm1')));
		assert.deepEqual(roster.online(PORCH), []);
		assert.strictEqual(line_calls.length, 1, 'the line heard nothing of it');
		handlers.room_member_joined!.receive(event(joined(PORCH, 2, seat('m1', ADA))));
		assert.deepEqual(roster.online(PORCH), [ADA]);

		handlers.room_member_left!.receive(event(left(PORCH, 3, 'm1')));
		handlers.room_seat_lost!.receive(event(lost(HEARTH, 'm2')));
		handlers.room_message!.receive(event({ room_id: HEARTH }));
		assert.deepEqual(roster.online(PORCH), []);
		assert.deepEqual(
			line_calls.map(([method]) => method),
			['room_member_joined', 'room_seat_lost', 'room_message'],
			'every other method passes through'
		);
	});

	test('without lines, a room that isn’t a cord’s goes nowhere', () => {
		const roster = new CordRosterState();
		const handlers = create_cord_room_routing_handlers({
			is_cord: () => false,
			roster,
			lines: {}
		}) as Record<string, { receive: (event: any) => unknown }>;
		const receive_spy = vi.spyOn(roster, 'receive_member_joined');
		handlers.room_member_joined!.receive(event(joined(HEARTH, 1, seat('m1', ADA))));
		assert.strictEqual(receive_spy.mock.calls.length, 0);
		assert.isUndefined(handlers.room_message, 'no line handlers, none added');
	});
});
