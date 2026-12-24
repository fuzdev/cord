import { readdirSync, readFileSync } from 'node:fs';
import { assert, describe, test } from 'vitest';
import { is, parse, parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import { get_meta } from '@fuzdev/fuz_schema/meta.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { all_room_action_specs } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { all_presence_action_specs } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import {
	resolve_issues_invalid_reason,
	schema_has_sensitive_field
} from '@fuzdev/fuz_app/schema_meta.ts';
import { generate_valid_body } from '@fuzdev/fuz_app/testing/schema_generators.ts';

import {
	CORD_NAME_FORBIDDEN_CHAR_RANGES,
	CORD_NAME_JOIN_CHARS,
	CORD_NAME_LENGTH_MAX,
	CordName,
	CordPresenceSetInput,
	CORD_PRESENCE_CORDS_MAX,
	is_forbidden_cord_name_char,
	all_cord_domain_action_specs,
	cord_admin_find_action_spec,
	cord_create_action_spec,
	CORD_INVITE_EXPIRES_IN_SECONDS_MAX,
	CORD_INVITE_EXPIRES_IN_SECONDS_MIN,
	CORD_INVITE_MAX_USES_MAX,
	CORD_INVITE_REDEMPTION_HOLD_SECONDS,
	CordInviteCreateInput,
	CORD_INVITE_TOKEN_LENGTH_MAX,
	CordInviteToken,
	cord_invite_preview_action_spec,
	cord_invite_redeem_action_spec,
	CordInviteRedeemInput,
	CordInvitePreviewOutput,
	CordAdminJson,
	CordCreateInput,
	CordInviteCreateOutput,
	CordInviteJson,
	CordHoldJson,
	CordHoldContextJson,
	CordHoldContextFindInput,
	CORD_HOLD_CONTEXT_IDS_MAX,
	CordForumPostCreateOutput,
	CordForumPostUpdateOutput,
	CordForumThreadCreateOutput,
	CordJson,
	CordMemberJson,
	CordUpdateInput,
	CORD_KIND_MOUNTS_ALL,
	CORD_SPACE_NAME_LENGTH_MAX,
	CordSpaceCreateInput,
	CordSpaceMemberFindOutput,
	CordSpaceMembersInput,
	CORD_SPACE_MEMBER_IDS_MAX,
	CordSpaceKind,
	CordSpaceJson,
	CordSpaceName,
	CordSpaceUpdateInput,
	ERROR_CORD_INVITE_USERNAME_INVALID,
	ERROR_CORD_NAME_INVALID,
	ERROR_CORD_SPACE_NAME_INVALID,
	CORD_CHAT_MESSAGE_FIND_LIMIT_MAX,
	CORD_CHAT_MESSAGE_MAX,
	CordChatMessageBody,
	CordChatMessageCreateInput,
	CordChatMessageJson,
	CordChatMessageFindInput,
	CordNonce,
	CordChatEventParams,
	CORD_MENTION_MAX,
	CORD_NONCE_LENGTH_MAX,
	cord_chat_event_action_spec,
	cord_chat_reaction_event_action_spec,
	cord_forum_event_action_spec,
	CORD_REACTION_EMOJIS,
	CordChatReactionEventParams,
	CordChatReactionInput,
	CordChatReactionOutput,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	ERROR_CORD_CHAT_ATTACHMENT_INVALID,
	CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX,
	CORD_ATTACHMENT_INLINE_CONTENT_TYPES,
	CORD_ATTACHMENT_MAX,
	CORD_ATTACHMENT_NAME_MAX,
	CORD_ATTACHMENT_SIZE_MAX,
	CordAttachmentContentType,
	CordChatAttachmentJson,
	CordAttachmentName,
	CordChatAttachmentUploadOutput,
	to_cord_chat_attachment_path,
	CORD_FORUM_POST_FIND_LIMIT_MAX,
	CORD_FORUM_POST_MAX,
	CORD_FORUM_READ_SEQS_MAX,
	CORD_FORUM_THREAD_FIND_LIMIT_MAX,
	CORD_FORUM_THREAD_TITLE_LENGTH_MAX,
	CordForumPostBody,
	CordForumPostChangeFindInput,
	CordForumPostCreateInput,
	CordForumPostUpdateInput,
	CordForumEventParams,
	CordForumPostJson,
	CordForumPostFindInput,
	CordForumReadSetInput,
	CordForumThreadChangeFindInput,
	CordForumThreadCreateInput,
	CordForumThreadJson,
	CordForumThreadUpdateInput,
	CordForumThreadFindInput,
	CordForumThreadTitle,
	CordForumThreadUnreadJson,
	CordForumUnreadJson,
	CordSpaceFindOutput,
	ERROR_CORD_FORUM_POST_BODY_INVALID,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	is_cord_known_space
} from '#lib/cord_action_specs.ts';
import * as cord_action_specs from '#lib/cord_action_specs.ts';
import {
	all_cord_action_specs,
	cord_kind_action_specs,
	to_cord_action_specs
} from '#lib/action_specs.ts';

import {
	RUST_BOOL_CASE,
	RUST_STRING,
	read_rust_cases,
	unescape_rust_string
} from './rust_cases.ts';

describe('CordName', () => {
	test('trims', () => {
		assert.strictEqual(parse_or_throw(CordName, '  the porch  '), 'the porch');
	});

	test('refuses an empty or blank name', () => {
		assert.isFalse(is(CordName, ''));
		assert.isFalse(is(CordName, '   '));
	});

	test('counts characters as the server does, by code point', () => {
		const longest = '🌙'.repeat(CORD_NAME_LENGTH_MAX);
		assert.isTrue(is(CordName, longest), 'astral characters count once each');
		assert.isFalse(is(CordName, 'a'.repeat(CORD_NAME_LENGTH_MAX + 1)));
	});

	test('refuses invisible, control, and line-breaking characters', () => {
		for (const name of [
			'two\nlines',
			'tab\there',
			'\u0085next line',
			'\u200B',
			'zero\u200Bwidth',
			'ltr\u200Emark',
			'evil\u202Etxt.exe',
			'isolate\u2066',
			'\uFEFFbom',
			'soft\u00ADhyphen',
			'word\u2060joiner',
			'tag\u{E0041}',
			'line\u2028separator',
			'\u3164',
			'hangul\u115Ffiller',
			'half\uFFA0width',
			'selector\u{E0100}',
			'grapheme\u034Fjoiner',
			'khmer\u17B4vowel',
			'mongolian\u180Bselector',
			'unassigned\u2065',
			'reserved\uFFF0',
			'tag\u{E0000}'
		]) {
			assert.isFalse(is(CordName, name), JSON.stringify(name));
		}
		// visible non-ASCII, interior spaces, and emoji variation selectors are fine
		assert.strictEqual(parse_or_throw(CordName, '\u3000la cabaña 🌙\u00A0'), 'la cabaña 🌙');
		assert.strictEqual(parse_or_throw(CordName, '☀\uFE0F'), '☀\uFE0F');
	});

	test('refuses lone surrogates, which the server cannot receive', () => {
		for (const name of ['a\uD800b', 'a\uDFFFb', '\uDC00', 'x\uD83D']) {
			assert.isFalse(is(CordName, name), JSON.stringify(name));
		}
		// a paired surrogate is an ordinary astral character
		assert.strictEqual(parse_or_throw(CordName, 'a\uD83C\uDF19b'), 'a🌙b');
	});

	test('allows join characters between letters and emoji', () => {
		for (const name of [
			'🏳\uFE0F\u200D🌈',
			'❤\uFE0F\u200D🔥',
			'🧑\u200D💻',
			'🧑🏽\u200D💻',
			'👨\u200D👩\u200D👧\u200D👦',
			'می\u200Cخواهم',
			'ශ්\u200Dරී'
		]) {
			assert.strictEqual(parse_or_throw(CordName, name), name, JSON.stringify(name));
		}
	});

	test('refuses join characters that only pad', () => {
		for (const name of [
			'\u200D',
			'\u200C',
			'a\u200D',
			'\u200Ca',
			' \u200Da ',
			'a \u200Db',
			'a\u200D b',
			'a\u200D\u200Db',
			'a\u200C\u200Db'
		]) {
			assert.isFalse(is(CordName, name), JSON.stringify(name));
		}
	});

	test('trims as the server does', () => {
		// JS `trim` would strip a leading BOM and keep U+0085; Rust's does the
		// reverse. Both are refused before trimming, so the twins agree.
		assert.isFalse(is(CordName, '\uFEFFx'));
		assert.isFalse(is(CordName, '\u0085x'));
		assert.strictEqual(parse_or_throw(CordName, '\u2000\u202F\u205F x \u1680\u00A0'), 'x');
	});

	test('the forbidden ranges match the server and the Unicode-property formula', () => {
		// the server's list, copied: keep the two in step
		const rust_source = readFileSync('crates/cord_server/src/cord_queries.rs', 'utf8');
		const list = rust_source.slice(
			rust_source.indexOf('pub const CORD_NAME_FORBIDDEN_CHAR_RANGES'),
			rust_source.indexOf('];', rust_source.indexOf('pub const CORD_NAME_FORBIDDEN_CHAR_RANGES'))
		);
		const rust_ranges = Array.from(
			list.matchAll(/\('\\u\{([0-9A-F]+)\}', '\\u\{([0-9A-F]+)\}'\)/g),
			(m) => [parseInt(m[1]!, 16), parseInt(m[2]!, 16)]
		);
		assert.deepEqual(
			rust_ranges,
			CORD_NAME_FORBIDDEN_CHAR_RANGES.map((r) => [...r])
		);
		// both directions at once: a listed code point is exactly one the
		// formula names, (Cf ∪ Default_Ignorable ∪ {U+2028, U+2029}) − the join
		// characters − U+FE00–FE0F, so a missing or over-broad range fails here;
		// the properties come from Node's ICU, so a Node upgrade that adds Cf or
		// default-ignorable characters fails this on purpose until both twins'
		// lists are updated
		const expected = (c: string, code: number): boolean =>
			(/\p{Cf}/u.test(c) ||
				/\p{Default_Ignorable_Code_Point}/u.test(c) ||
				code === 0x2028 ||
				code === 0x2029) &&
			!CORD_NAME_JOIN_CHARS.includes(c) &&
			!(code >= 0xfe00 && code <= 0xfe0f);
		const listed = (code: number): boolean =>
			CORD_NAME_FORBIDDEN_CHAR_RANGES.some(([start, end]) => code >= start && code <= end);
		const mismatches: Array<string> = [];
		for (let code = 0; code <= 0x10ffff; code++) {
			if (code >= 0xd800 && code <= 0xdfff) continue;
			const c = String.fromCodePoint(code);
			const want = expected(c, code);
			if (listed(code) !== want) mismatches.push(code.toString(16));
			// and the character check is the list plus the control characters
			if (is_forbidden_cord_name_char(c) !== (want || /\p{Cc}/u.test(c))) {
				mismatches.push(`check:${code.toString(16)}`);
			}
		}
		assert.deepEqual(mismatches, []);
	});
});

describe('CordSpaceName', () => {
	test('keeps the cord name rules, bounded by its own length', () => {
		assert.strictEqual(parse_or_throw(CordSpaceName, '  the den  '), 'the den');
		for (const name of ['', '   ', 'two\nlines', '\u200B', 'a\u200D\u200Db', '\uFEFFx']) {
			assert.isFalse(is(CordSpaceName, name), JSON.stringify(name));
		}
		assert.strictEqual(parse_or_throw(CordSpaceName, '🧑\u200D💻 desk'), '🧑\u200D💻 desk');
		assert.isTrue(is(CordSpaceName, '🌙'.repeat(CORD_SPACE_NAME_LENGTH_MAX)));
		assert.isFalse(is(CordSpaceName, 'a'.repeat(CORD_SPACE_NAME_LENGTH_MAX + 1)));
	});
});

describe('cord action specs', () => {
	test('are all in the frontend surface', () => {
		for (const spec of all_cord_domain_action_specs) {
			assert.include(all_cord_action_specs, spec, spec.method);
		}
	});

	test('gate creating and the ops list on the admin role', () => {
		for (const spec of [cord_create_action_spec, cord_admin_find_action_spec]) {
			assert.deepEqual(spec.auth.roles, [ROLE_ADMIN], spec.method);
		}
	});

	test('declare side effects exactly on the writes', () => {
		const writes = all_cord_domain_action_specs
			.filter((spec) => spec.side_effects)
			.map((spec) => spec.method);
		assert.deepEqual(writes, [
			'cord_create',
			'cord_update',
			'cord_invite_create',
			'cord_invite_revoke',
			'cord_invite_redeem',
			'cord_invite_accept',
			'cord_member_role_set',
			'cord_member_remove',
			'cord_leave',
			'cord_member_ban',
			'cord_ban_delete',
			'cord_space_create',
			'cord_space_update',
			'cord_space_delete',
			'cord_space_member_add',
			'cord_space_member_remove',
			'cord_approval_set',
			'cord_space_approval_set',
			'cord_presence_set',
			'cord_chat_message_create',
			'cord_chat_message_update',
			'cord_chat_message_delete',
			'cord_chat_reaction_add',
			'cord_chat_reaction_remove',
			'cord_chat_read_set',
			'cord_forum_thread_create',
			'cord_forum_post_create',
			'cord_forum_post_update',
			'cord_forum_post_delete',
			'cord_forum_thread_update',
			'cord_forum_read_set',
			'cord_forum_read_through',
			'cord_forum_thread_read_through',
			'cord_hold_approve',
			'cord_hold_refuse',
			'cord_hold_withdraw',
			'cord_hold_update'
		]);
	});

	test('take the verbs that confer or strip a role, mint a link, ban, rename a cord, change or delete a space, show someone, or speak for someone over a cookie session only', () => {
		const session_methods = new Set([
			'cord_update',
			'cord_space_create',
			'cord_space_update',
			'cord_space_delete',
			'cord_space_member_add',
			'cord_space_member_remove',
			'cord_presence_set',
			'cord_chat_message_create',
			'cord_chat_message_update',
			'cord_chat_message_delete',
			'cord_chat_reaction_add',
			'cord_chat_reaction_remove',
			'cord_forum_thread_create',
			'cord_forum_post_create',
			'cord_forum_post_update',
			'cord_forum_post_delete',
			'cord_forum_thread_update',
			'cord_invite_create',
			'cord_invite_accept',
			'cord_member_role_set',
			'cord_member_remove',
			'cord_member_ban',
			'cord_ban_find',
			'cord_former_member_find',
			'cord_ban_delete',
			// approval: its switches, what waits, and deciding it
			'cord_approval_set',
			'cord_space_approval_set',
			'cord_hold_find',
			'cord_hold_approve',
			'cord_hold_refuse',
			'cord_hold_withdraw',
			'cord_hold_update',
			'cord_hold_context_find'
		]);
		for (const spec of all_cord_domain_action_specs) {
			const session_only = session_methods.has(spec.method);
			assert.deepEqual(
				spec.auth?.credential_types,
				session_only ? ['session'] : undefined,
				spec.method
			);
		}
	});

	test("a line's verbs are the spine's room verbs, join and watch over a cookie session only", () => {
		for (const spec of all_room_action_specs) {
			assert.include(all_cord_action_specs, spec, spec.method);
			assert.include(cord_kind_action_specs.line, spec, spec.method);
			assert.deepEqual(
				(spec.auth as { credential_types?: unknown } | null)?.credential_types,
				spec.method === 'room_join' || spec.method === 'room_watch' ? ['session'] : undefined,
				spec.method
			);
		}
	});

	test('rate-limit minting, role changes, cord creation and paging messages per account, what anonymous callers reach per IP, and the other writes on the mutation budget', () => {
		// the verbs that mint a credential or change who holds a role, as the
		// spine's role-grant and offer operations are classed, and the
		// message and unread lists, reads a client repeats as it scrolls and
		// moves between cords, and the roster setting's read
		const account_methods = new Set([
			'cord_presence_get',
			'cord_space_member_find',
			'cord_chat_message_find',
			'cord_chat_unread_find',
			'cord_forum_thread_find',
			'cord_forum_post_find',
			'cord_forum_thread_change_find',
			'cord_forum_post_change_find',
			'cord_forum_unread_find',
			'cord_hold_find',
			'cord_hold_context_find',
			'cord_create',
			'cord_invite_create',
			'cord_invite_revoke',
			'cord_invite_accept',
			'cord_member_role_set',
			'cord_member_remove',
			'cord_leave',
			'cord_member_ban',
			'cord_ban_delete'
		]);
		for (const spec of all_cord_domain_action_specs) {
			const expected = account_methods.has(spec.method)
				? 'account'
				: spec === cord_invite_preview_action_spec || spec === cord_invite_redeem_action_spec
					? 'ip'
					: spec.side_effects
						? 'mutation'
						: undefined;
			assert.strictEqual(spec.rate_limit, expected, spec.method);
		}
	});

	test('admit anonymous callers only to the preview and redemption', () => {
		for (const spec of all_cord_domain_action_specs) {
			const expected: Array<string | undefined> =
				spec === cord_invite_preview_action_spec
					? ['optional', 'optional']
					: spec === cord_invite_redeem_action_spec
						? ['none', 'none']
						: ['required', 'required'];
			assert.deepEqual([spec.auth?.account, spec.auth?.actor], expected, spec.method);
		}
	});
});

describe('CordForumReadSetInput', () => {
	const id = '11111111-1111-4111-8111-111111111111';
	const ids = { cord_id: id, space_id: id, thread_id: id };
	const full = Array.from({ length: CORD_FORUM_READ_SEQS_MAX }, (_, i) => i + 1);

	// the server's `a_read_set_reads_its_seqs`, case for case
	test("names a page's worth of posts at most, by their numbers", () => {
		for (const seqs of [[1], [7, 7.0, 3], full]) {
			assert.ok(is(CordForumReadSetInput, { ...ids, seqs }), JSON.stringify(seqs).slice(0, 80));
		}
		for (const seqs of [
			[],
			[...full, full.length + 1],
			[0],
			[-1],
			[1.5],
			['1'],
			[null],
			1,
			null,
			undefined
		]) {
			assert.ok(!is(CordForumReadSetInput, { ...ids, seqs }), JSON.stringify(seqs)?.slice(0, 80));
		}
		assert.ok(!is(CordForumReadSetInput, { ...ids, seqs: [1], seq: 1 }), 'an extra key');
	});
});

describe('CordPresenceSetInput', () => {
	const cord_id = '11111111-1111-4111-8111-111111111111';
	const other_id = '22222222-2222-4222-8222-222222222222';
	const cords = (count: number) =>
		Array.from({ length: count }, (_, i) => ({
			cord_id: `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
			visible: true
		}));

	// the server's `a_set_reads_the_flag_and_the_overrides` and
	// `a_bad_set_refuses_with_no_reason`, case for case
	test('takes the flag, the overrides set or cleared, or both', () => {
		for (const input of [
			{ visible: true },
			{
				cords: [
					{ cord_id, visible: false },
					{ cord_id: other_id, visible: null }
				]
			},
			{ visible: false, cords: [{ cord_id, visible: null }] },
			{ cords: cords(CORD_PRESENCE_CORDS_MAX) }
		]) {
			assert.ok(is(CordPresenceSetInput, input), JSON.stringify(input).slice(0, 80));
		}
	});

	test('refuses an empty set, a missing override value, a repeat, and too many cords', () => {
		for (const input of [
			{},
			{ visible: null },
			{ visible: 'yes' },
			{ cords: [] },
			{ visible: true, cords: [] },
			{ cords: null },
			{ cords: [{ cord_id }] },
			{ cords: [{ cord_id: 'not-a-uuid', visible: true }] },
			{ cords: [{ cord_id, visible: true, extra: 1 }] },
			{
				cords: [
					{ cord_id, visible: true },
					{ cord_id, visible: null }
				]
			},
			{ cords: cords(CORD_PRESENCE_CORDS_MAX + 1) },
			{ visible: true, extra: 1 },
			{ visible: null, cords: [{ cord_id, visible: true }] },
			{ visible: true, cords: null }
		]) {
			assert.ok(!is(CordPresenceSetInput, input), JSON.stringify(input).slice(0, 80));
		}
	});
});

describe('CordInviteRedeemInput', () => {
	test('takes a token and a username the instance would create, lowercased', () => {
		assert.deepEqual(parse_or_throw(CordInviteRedeemInput, { token: 't', username: 'NewComer' }), {
			token: 't',
			username: 'newcomer'
		});
		for (const username of ['ab', '1abc', 'abc_', 'a b c', 'ab.cd', 'x'.repeat(40)]) {
			assert.ok(!is(CordInviteRedeemInput, { token: 't', username }), JSON.stringify(username));
		}
	});

	test("states the reservation's hold and that a retry doesn't extend it", () => {
		const { description } = cord_invite_redeem_action_spec;
		assert.include(
			description,
			`The username is held for ${CORD_INVITE_REDEMPTION_HOLD_SECONDS / 60} minutes`
		);
		assert.include(description, "the hold isn't extended");
		// a link that expires during the hold keeps its reservations
		assert.include(description, "on a link that hasn't expired, if its signup hasn't claimed it");
		assert.include(description, 'the reservation lapses on the next sweep');
		assert.include(description, 'Past the hold, on a link not yet expired');
	});

	test('takes no acting actor, since redeem never reads the caller', () => {
		assert.ok(
			!is(CordInviteRedeemInput, {
				token: 't',
				username: 'newcomer',
				acting: '11111111-1111-4111-8111-111111111111'
			})
		);
	});
});

describe('CordInvitePreviewOutput', () => {
	test('says whether the link can be redeemed now', () => {
		const preview = {
			status: 'active',
			admits_newcomers: true,
			newcomers_open: false,
			cord: null,
			role: null
		};
		assert.ok(is(CordInvitePreviewOutput, preview));
		const { newcomers_open: _, ...without } = preview;
		assert.ok(!is(CordInvitePreviewOutput, without));
	});
});

describe('CordInviteToken', () => {
	test('is bounded as the server looks tokens up', () => {
		assert.ok(is(CordInviteToken, 'x'));
		assert.ok(is(CordInviteToken, 'x'.repeat(CORD_INVITE_TOKEN_LENGTH_MAX)));
		assert.ok(!is(CordInviteToken, ''));
		assert.ok(!is(CordInviteToken, 'x'.repeat(CORD_INVITE_TOKEN_LENGTH_MAX + 1)));
	});

	test('counts UTF-16 code units, as the server does', () => {
		const emoji = '\u{1F600}';
		assert.ok(is(CordInviteToken, emoji.repeat(CORD_INVITE_TOKEN_LENGTH_MAX / 2)), '128 units');
		assert.ok(
			!is(CordInviteToken, emoji.repeat(CORD_INVITE_TOKEN_LENGTH_MAX / 2 + 1)),
			'130 units, 65 code points'
		);
	});

	test('is secret, so cord_invite_preview carries it in a POST body, not a GET URL', () => {
		assert.strictEqual(get_meta(CordInviteToken)?.sensitivity, 'secret');
		assert.isTrue(schema_has_sensitive_field(cord_invite_preview_action_spec.input));
	});
});

describe('CordInviteCreateInput', () => {
	const cord_id = '11111111-1111-4111-8111-111111111111';

	test('takes optional, bounded limits', () => {
		assert.ok(is(CordInviteCreateInput, { cord_id }));
		assert.ok(
			is(CordInviteCreateInput, {
				cord_id,
				expires_in_seconds: 3600,
				max_uses: 5,
				admits_newcomers: true
			})
		);
		assert.ok(
			is(CordInviteCreateInput, {
				cord_id,
				expires_in_seconds: CORD_INVITE_EXPIRES_IN_SECONDS_MAX,
				max_uses: CORD_INVITE_MAX_USES_MAX
			})
		);
		for (const limits of [
			{ expires_in_seconds: CORD_INVITE_EXPIRES_IN_SECONDS_MIN - 1 },
			{ expires_in_seconds: CORD_INVITE_EXPIRES_IN_SECONDS_MAX + 1 },
			{ expires_in_seconds: 90.5 },
			{ expires_in_seconds: null },
			{ max_uses: 0 },
			{ max_uses: 1.5 },
			{ max_uses: CORD_INVITE_MAX_USES_MAX + 1 },
			{ max_uses: null },
			{ admits_newcomers: null },
			{ admits_newcomers: 'yes' }
		]) {
			assert.ok(!is(CordInviteCreateInput, { cord_id, ...limits }), JSON.stringify(limits));
		}
	});
});

describe('the server twins', () => {
	const RUST_SRC = 'crates/cord_server/src';

	/**
	 * Every `pub const` in the server crate whose value is a string literal
	 * or an integer (a product of integer literals, as the limits are
	 * written), by name.
	 */
	const rust_consts = (): Map<string, string | number> => {
		const consts: Map<string, string | number> = new Map();
		for (const file of readdirSync(RUST_SRC, { recursive: true, encoding: 'utf8' })) {
			if (!file.endsWith('.rs')) continue;
			const source = readFileSync(`${RUST_SRC}/${file}`, 'utf8');
			for (const m of source.matchAll(/pub const (\w+): &str =\s*"([^"]*)";/g)) {
				consts.set(m[1]!, m[2]!);
			}
			for (const m of source.matchAll(/pub const (\w+): (?:u32|u64|usize) =\s*([\d_ *]+);/g)) {
				const factors = m[2]!.split('*').map((f) => Number(f.trim().replaceAll('_', '')));
				consts.set(
					m[1]!,
					factors.reduce((a, b) => a * b, 1)
				);
			}
			for (const m of source.matchAll(
				/pub const (\w+): NonZeroUsize =\s*NonZeroUsize::new\(([\d_]+)\)\.unwrap\(\);/g
			)) {
				consts.set(m[1]!, Number(m[2]!.replaceAll('_', '')));
			}
		}
		return consts;
	};

	/** The entries of `consts` whose names pass `keep`, sorted by name. */
	const entries = (
		consts: Iterable<[string, unknown]>,
		keep: (name: string, value: unknown) => boolean
	): Array<[string, unknown]> =>
		Array.from(consts)
			.filter(([name, value]) => keep(name, value))
			.sort(([a], [b]) => a.localeCompare(b));

	const rust = rust_consts();
	const ts = Object.entries(cord_action_specs);

	test('every error reason is on both sides, with the same value', () => {
		const is_reason = (name: string, value: unknown): boolean =>
			name.startsWith('ERROR_CORD_') && typeof value === 'string';
		const rust_reasons = entries(rust, is_reason);
		assert.ok(
			rust_reasons.some(([name]) => name === 'ERROR_CORD_NOT_FOUND'),
			'the sweep reads the Rust sources'
		);
		assert.deepEqual(rust_reasons, entries(ts, is_reason));
	});

	test('every limit is on both sides, with the same value', () => {
		const is_limit = (name: string, value: unknown): boolean =>
			name.startsWith('CORD_') && typeof value === 'number';
		const rust_limits = entries(rust, is_limit);
		assert.ok(
			rust_limits.some(([name]) => name === 'CORD_NAME_LENGTH_MAX'),
			'the sweep reads the Rust sources'
		);
		assert.deepEqual(rust_limits, entries(ts, is_limit));
	});

	test("the server's cord verbs are exactly the TS twin's", () => {
		// every spec the crate builds, by the method it's constructed with
		const rust_methods: Array<string> = [];
		for (const file of readdirSync(RUST_SRC, { recursive: true, encoding: 'utf8' })) {
			if (!file.endsWith('.rs')) continue;
			const source = readFileSync(`${RUST_SRC}/${file}`, 'utf8');
			for (const m of source.matchAll(/ActionSpec::\w+\(\s*"(\w+)"/g)) {
				rust_methods.push(m[1]!);
			}
		}
		assert.ok(rust_methods.includes('cord_create'), 'the sweep reads the Rust sources');
		// a pushed notification is no spec the server builds
		const ts_methods = all_cord_action_specs
			.filter((spec) => spec.kind === 'request_response')
			.map((spec) => spec.method)
			.filter((method) => method.startsWith('cord_'));
		assert.deepEqual(rust_methods.sort(), ts_methods.sort());
	});

	test("the pushes' methods are the ones the server publishes", () => {
		const methods: Array<string> = [];
		for (const file of readdirSync(RUST_SRC, { recursive: true, encoding: 'utf8' })) {
			if (!file.endsWith('.rs')) continue;
			const source = readFileSync(`${RUST_SRC}/${file}`, 'utf8');
			for (const m of source.matchAll(/pub const CORD_\w+_METHOD: &str =\s*"(\w+)"/g)) {
				methods.push(m[1]!);
			}
		}
		assert.deepEqual(
			methods.sort(),
			all_cord_action_specs
				.filter((spec) => spec.kind === 'remote_notification' && spec.method.startsWith('cord_'))
				.map((spec) => spec.method)
				.sort()
		);
	});

	test("the kind mounts are the server's, a flag per space kind", () => {
		const source = readFileSync(`${RUST_SRC}/cord_space_queries.rs`, 'utf8');
		const block = (name: string): string => {
			const m = new RegExp(`pub (?:struct|enum) ${name} \\{([^}]*)\\}`).exec(source);
			assert.ok(m, `the sweep finds \`${name}\``);
			return m[1]!.replaceAll(/^\s*\/\/.*$/gm, '');
		};
		const fields = Array.from(block('CordKindMounts').matchAll(/pub (\w+): bool,/g), (m) => m[1]!);
		// the variants, by their wire names (`rename_all = "snake_case"`)
		const kinds = Array.from(block('CordSpaceKind').matchAll(/(\w+),/g), (m) =>
			m[1]!.replaceAll(/(?<!^)([A-Z])/g, '_$1').toLowerCase()
		);
		assert.ok(fields.includes('line'), 'the sweep reads the Rust sources');
		assert.deepEqual(fields, kinds, "the server's mounts are a flag per kind");
		assert.deepEqual(Object.keys(CORD_KIND_MOUNTS_ALL), fields);
		assert.deepEqual([...CordSpaceKind.def], kinds);
		const all = /pub const ALL: Self = Self \{([^}]*)\}/.exec(source);
		assert.ok(all, 'the sweep finds `CordKindMounts::ALL`');
		assert.deepEqual(
			Array.from(all[1]!.matchAll(/(\w+): (true|false),/g), (m) => [m[1], m[2] === 'true']),
			Object.entries(CORD_KIND_MOUNTS_ALL)
		);
	});

	test('each kind brings the verbs the server mounts with it', () => {
		const methods_built_in = (file: string): Array<string> =>
			Array.from(
				readFileSync(`${RUST_SRC}/${file}`, 'utf8').matchAll(/ActionSpec::\w+\(\s*"(\w+)"/g),
				(m) => m[1]!
			).sort();
		const requests = (kind: CordSpaceKind): Array<string> =>
			cord_kind_action_specs[kind]
				.filter((spec) => spec.kind === 'request_response')
				.map((spec) => spec.method)
				.sort();
		assert.deepEqual(requests('chat'), methods_built_in('cord_chat_actions.rs'));
		// a line's are the spine's room verbs, which `cord_lines.rs` mounts
		assert.deepEqual(requests('line'), all_room_action_specs.map((spec) => spec.method).sort());
		assert.deepEqual(requests('forum'), methods_built_in('cord_forum_actions.rs'));
	});
});

describe('the reaction palette', () => {
	test("is the server's, in its order, each emoji exactly", () => {
		const source = readFileSync('crates/cord_server/src/cord_reactions.rs', 'utf8');
		const start = source.indexOf('pub const CORD_REACTION_EMOJIS');
		assert.ok(start >= 0, 'the sweep finds the palette');
		const list = source.slice(start, source.indexOf('];', start));
		const rust = Array.from(list.matchAll(/"((?:\\u\{[0-9A-F]+\})+)"/g), (m) =>
			String.fromCodePoint(
				...Array.from(m[1]!.matchAll(/\\u\{([0-9A-F]+)\}/g), (c) => parseInt(c[1]!, 16))
			)
		);
		assert.ok(rust.length > 0, 'the sweep reads the palette');
		assert.deepEqual(rust, [...CORD_REACTION_EMOJIS]);
		// the heart carries its variation selector
		assert.include(CORD_REACTION_EMOJIS, '\u2764\uFE0F');
		assert.strictEqual(new Set(CORD_REACTION_EMOJIS).size, CORD_REACTION_EMOJIS.length);
	});

	test('is the only thing a reaction takes, refused with no reason', () => {
		const base = {
			cord_id: '11111111-1111-4111-8111-111111111111',
			space_id: '11111111-1111-4111-8111-111111111111',
			message_id: '11111111-1111-4111-8111-111111111111'
		};
		for (const emoji of CORD_REACTION_EMOJIS) {
			assert.ok(is(CordChatReactionInput, { ...base, emoji }), emoji);
		}
		for (const emoji of ['\u2764', '\u{1F44E}', '+1', '', ' \u{1F44D}', 1, null, undefined]) {
			const input = { ...base, emoji };
			const parsed = parse(CordChatReactionInput, input);
			assert.ok(!parsed.ok, JSON.stringify(emoji));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordChatReactionInput, parsed.issues, input),
				undefined,
				JSON.stringify(emoji)
			);
		}
	});
});

describe('the nonce', () => {
	test("is a short URL-safe token, as the server's rule reads it", () => {
		const cases = read_rust_cases(
			'crates/cord_server/src/cord_nonce.rs',
			'NONCE_CASES',
			RUST_BOOL_CASE
		).map((m) => [unescape_rust_string(m[1]!), m[2] === 'true'] as const);
		for (const [nonce, ok] of cases) {
			assert.strictEqual(is(CordNonce, nonce), ok, JSON.stringify(nonce));
		}
		assert.ok(is(CordNonce, crypto.randomUUID()));
		assert.ok(is(CordNonce, 'x'.repeat(CORD_NONCE_LENGTH_MAX)));
		assert.ok(!is(CordNonce, 'x'.repeat(CORD_NONCE_LENGTH_MAX + 1)));
	});
});

describe('the presence verbs', () => {
	test('are the spine’s WebSocket-only verbs beside the domain verbs, mounted whatever the kinds', () => {
		assert.deepEqual(
			all_presence_action_specs.map((spec) => spec.method),
			['presence_watch', 'presence_unwatch', 'presence_hold', 'presence_release']
		);
		for (const spec of all_presence_action_specs) {
			assert.notInclude(all_cord_domain_action_specs, spec, spec.method);
			assert.include(all_cord_action_specs, spec, spec.method);
			assert.include(
				to_cord_action_specs({ line: false, chat: false, forum: false }),
				spec,
				spec.method
			);
			assert.isFalse(spec.side_effects, spec.method);
		}
	});

	test('watch and hold take a cookie session and the account budget; unwatch and release take any credential and none', () => {
		for (const spec of all_presence_action_specs) {
			const admits = spec.method === 'presence_watch' || spec.method === 'presence_hold';
			assert.deepEqual(
				(spec.auth as { credential_types?: unknown } | null)?.credential_types,
				admits ? ['session'] : undefined,
				spec.method
			);
			assert.strictEqual(
				(spec as { rate_limit?: unknown }).rate_limit,
				admits ? 'account' : undefined,
				spec.method
			);
		}
	});
	test('a chat event and a reaction event are pushes of the chat kind', () => {
		for (const spec of [cord_chat_event_action_spec, cord_chat_reaction_event_action_spec]) {
			assert.strictEqual(spec.initiator, 'backend', spec.method);
			assert.include(cord_kind_action_specs.chat, spec, spec.method);
			assert.include(all_cord_action_specs, spec, spec.method);
			assert.notInclude(
				to_cord_action_specs({ ...CORD_KIND_MOUNTS_ALL, chat: false }),
				spec,
				spec.method
			);
		}
	});

	test('a forum event is a push of the forum kind', () => {
		const spec = cord_forum_event_action_spec;
		assert.strictEqual(spec.initiator, 'backend');
		assert.include(cord_kind_action_specs.forum, spec);
		assert.include(all_cord_action_specs, spec);
		assert.include(to_cord_action_specs({ line: false, chat: false, forum: true }), spec);
		assert.notInclude(to_cord_action_specs({ ...CORD_KIND_MOUNTS_ALL, forum: false }), spec);
	});
});

describe('to_cord_action_specs', () => {
	test('registers every spec when every kind is mounted', () => {
		assert.deepEqual(to_cord_action_specs(CORD_KIND_MOUNTS_ALL), all_cord_action_specs);
	});

	test("leaves out exactly an unmounted kind's own specs, in order", () => {
		for (const kind of CordSpaceKind.def) {
			const mounts = { ...CORD_KIND_MOUNTS_ALL, [kind]: false };
			const own = cord_kind_action_specs[kind];
			assert.isNotEmpty(own, kind);
			assert.deepEqual(
				to_cord_action_specs(mounts),
				all_cord_action_specs.filter((spec) => !own.includes(spec)),
				kind
			);
		}
		const none = to_cord_action_specs({ line: false, chat: false, forum: false });
		assert.ok(none.some((spec) => spec.method === 'cord_space_find'));
		// the room verbs and notifications are a line's alone, and the cords'
		// presence sets everyone's
		assert.ok(!none.some((spec) => spec.method.startsWith('room_')));
		assert.deepEqual(
			none.filter((spec) => spec.method.startsWith('presence_')).map((spec) => spec.method),
			[
				'presence_watch',
				'presence_unwatch',
				'presence_hold',
				'presence_release',
				'presence_joined',
				'presence_left',
				'presence_watch_ended',
				'presence_hold_lost'
			]
		);
		assert.ok(none.some((spec) => spec.method === 'cord_presence_changed'));
		assert.ok(!none.some((spec) => spec.method.startsWith('cord_chat_')));
		assert.ok(!none.some((spec) => spec.method.startsWith('cord_forum_')));
	});

	test("every kind's specs are in the full list", () => {
		for (const kind of CordSpaceKind.def) {
			for (const spec of cord_kind_action_specs[kind]) {
				assert.include(all_cord_action_specs, spec, spec.method);
			}
		}
	});
});

describe('the output shapes', () => {
	const id = '11111111-1111-4111-8111-111111111111';
	// what both spines write: `to_char(... 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
	const AT = '2026-01-01T00:00:00Z';
	const invite = {
		id,
		cord_id: id,
		role: 'cord_member',
		admits_newcomers: false,
		created_by: id,
		created_at: AT,
		expires_at: AT,
		max_uses: 5,
		use_count: 0,
		revoked_at: AT,
		status: 'active',
		redemption_count: 0,
		redemption_accepted_count: 0
	};
	const none: Array<string> = [];
	const cases = [
		{
			schema: CordJson,
			value: { id, name: 'the porch', role: 'cord_owner', approval_required: true, created_at: AT },
			nullable: none
		},
		{
			schema: CordAdminJson,
			value: { id, name: 'the porch', member_count: 3, created_at: AT },
			nullable: none
		},
		{
			schema: CordInviteJson,
			value: invite,
			nullable: ['created_by', 'expires_at', 'max_uses', 'revoked_at']
		},
		{
			schema: CordMemberJson,
			value: { actor_id: id, username: 'alice', display_name: 'Al', role: 'cord_steward' },
			nullable: ['display_name']
		},
		{ schema: CordInviteCreateOutput, value: { invite, token: 't' }, nullable: none },
		{
			schema: CordSpaceJson,
			value: {
				id,
				cord_id: id,
				kind: 'line',
				name: 'the den',
				restricted: true,
				approval: 'always',
				posts_wait: false,
				created_at: AT
			},
			nullable: none
		},
		{
			schema: CordHoldJson,
			value: {
				id,
				cord_id: id,
				space_id: id,
				author_id: id,
				act: 'edit',
				parent_id: id,
				thread_id: id,
				edits_id: id,
				edits_revision: 0,
				title: 't',
				body: 'hi',
				nonce: 'n-1',
				attachments: [],
				revision: 1,
				state: 'waiting',
				created_at: AT,
				updated_at: AT
			},
			nullable: ['parent_id', 'thread_id', 'edits_id', 'edits_revision', 'title', 'nonce']
		},
		{
			schema: CordChatMessageJson,
			value: {
				id,
				space_id: id,
				seq: 1,
				author_id: id,
				body: 'hi',
				created_at: AT,
				edited_at: AT,
				deleted_at: AT,
				nonce: 'n-1',
				revision: 2,
				deleted_by_author: true,
				mentions: [id],
				reaction_revision: 3,
				reactions: [{ emoji: CORD_REACTION_EMOJIS[0], actor_ids: [id] }],
				attachments: [{ ordinal: 0, name: 'photo.jpg', content_type: 'image/jpeg', size: 10 }]
			},
			nullable: ['author_id', 'edited_at', 'deleted_at', 'deleted_by_author']
		},
		{
			schema: CordChatAttachmentJson,
			value: { ordinal: 1, name: 'notes.pdf', content_type: 'application/pdf', size: 0 },
			nullable: none
		},
		{
			schema: CordForumThreadJson,
			value: {
				id,
				space_id: id,
				seq: 1,
				title: 'the plan',
				author_id: id,
				created_at: AT,
				activity_seq: 3,
				activity_at: AT,
				reply_count: 2,
				live_count: 2,
				pinned: false,
				locked: true,
				changed_seq: 5
			},
			nullable: ['author_id']
		},
		{
			schema: CordForumPostJson,
			value: {
				id,
				space_id: id,
				thread_id: id,
				parent_id: id,
				depth: 1,
				seq: 2,
				author_id: id,
				body: 'hi',
				created_at: AT,
				edited_at: AT,
				deleted_at: AT,
				nonce: 'n-1',
				revision: 1,
				deleted_by_author: false,
				changed_seq: 4,
				mentions: [id]
			},
			nullable: ['parent_id', 'author_id', 'edited_at', 'deleted_at', 'deleted_by_author']
		},
		{
			schema: CordForumThreadUnreadJson,
			value: { thread_id: id, seqs: [3, 8], has_more: true, mentions: [8] },
			nullable: none
		},
		{
			schema: CordForumUnreadJson,
			value: {
				space_id: id,
				last_seq: 0,
				threads: [{ thread_id: id, seqs: [1], has_more: false, mentions: [] }],
				has_more: false
			},
			nullable: none
		},
		{
			schema: CordChatAttachmentUploadOutput,
			value: { hash: `blake3:${'a'.repeat(64)}`, size: 1 },
			nullable: none
		},
		{
			schema: CordChatReactionOutput,
			value: {
				message_id: id,
				seq: 1,
				reaction_revision: 1,
				reactions: [{ emoji: CORD_REACTION_EMOJIS[1], actor_ids: [id, id] }]
			},
			nullable: none
		},
		{
			schema: CordChatReactionEventParams,
			value: {
				cord_id: id,
				space_id: id,
				message_id: id,
				seq: 1,
				reaction_revision: 0,
				reactions: []
			},
			nullable: none
		}
	];

	test('require every field, and take null exactly where the server sends it', () => {
		for (const { schema, value, nullable } of cases) {
			assert.ok(is(schema, value), JSON.stringify(value));
			for (const key of Object.keys(value)) {
				const { [key]: _, ...without } = value as Record<string, unknown>;
				assert.ok(!is(schema, without), `${key} is required`);
				assert.strictEqual(is(schema, { ...value, [key]: null }), nullable.includes(key), key);
			}
		}
	});

	test("the forum's thread, reply, and edit answer written or waiting, tagged", () => {
		const value_of = (schema: unknown): Record<string, unknown> =>
			cases.find((c) => c.schema === schema)!.value;
		const [thread, post, hold] = [
			value_of(CordForumThreadJson),
			value_of(CordForumPostJson),
			value_of(CordHoldJson)
		];
		const waiting = { outcome: 'waiting', hold };
		for (const [schema, written] of [
			[CordForumThreadCreateOutput, { thread, post }],
			[CordForumPostCreateOutput, { post }],
			[CordForumPostUpdateOutput, { thread, post }]
		] as const) {
			assert.ok(is(schema, { outcome: 'written', ...written }));
			assert.ok(is(schema, waiting));
			assert.ok(!is(schema, written), 'untagged');
			assert.ok(!is(schema, { outcome: 'written', hold }), 'the waiting arm under the other tag');
			assert.ok(!is(schema, { ...waiting, ...written }), 'both');
		}
	});

	test('take integer counts and known enum values, and lowercase ids', () => {
		for (const bad of [
			{ use_count: 1.5 },
			{ max_uses: 2 ** 53 },
			{ status: 'paused' },
			{ role: 'cord_guest' }
		]) {
			assert.ok(!is(CordInviteJson, { ...invite, ...bad }), JSON.stringify(bad));
		}
		// a space's kind is any string on the way out, so a kind this client
		// doesn't know parses, and is no known space
		for (const kind of ['line', 'chat', 'forum', 'board', 'Line', '']) {
			const space = {
				id,
				cord_id: id,
				kind,
				name: 'n',
				restricted: false,
				approval: 'cord',
				posts_wait: false,
				created_at: AT
			};
			assert.ok(is(CordSpaceJson, space), kind);
			assert.strictEqual(
				is_cord_known_space(parse_or_throw(CordSpaceJson, space), CORD_KIND_MOUNTS_ALL),
				(CordSpaceKind.def as ReadonlyArray<string>).includes(kind),
				kind
			);
		}
		const { spaces } = parse_or_throw(CordSpaceFindOutput, {
			spaces: [
				{
					id,
					cord_id: id,
					kind: 'gallery',
					name: 'n',
					restricted: false,
					approval: 'cord',
					posts_wait: false,
					created_at: AT
				}
			]
		});
		assert.strictEqual(spaces[0]!.kind, 'gallery');
		for (const kind of [null, 1, undefined]) {
			assert.ok(
				!is(CordSpaceJson, {
					id,
					cord_id: id,
					kind,
					name: 'n',
					restricted: false,
					approval: 'cord',
					posts_wait: false,
					created_at: AT
				}),
				JSON.stringify(kind)
			);
		}
		// a known kind the build doesn't mount is no space either
		assert.isFalse(
			is_cord_known_space(
				parse_or_throw(CordSpaceJson, {
					id,
					cord_id: id,
					kind: 'chat',
					name: 'n',
					restricted: false,
					approval: 'cord',
					posts_wait: false,
					created_at: AT
				}),
				{ ...CORD_KIND_MOUNTS_ALL, chat: false }
			)
		);
		const thread = {
			id,
			space_id: id,
			seq: 1,
			title: 't',
			author_id: null,
			created_at: AT,
			activity_seq: 1,
			activity_at: AT,
			reply_count: 0,
			live_count: 0,
			pinned: false,
			locked: false,
			changed_seq: 1
		};
		for (const bad of [
			{ seq: 0 },
			{ reply_count: -1 },
			{ reply_count: 0.5 },
			{ live_count: -1 },
			{ changed_seq: 0 },
			{ pinned: 'no' }
		]) {
			assert.ok(!is(CordForumThreadJson, { ...thread, ...bad }), JSON.stringify(bad));
		}
		const post = {
			id,
			space_id: id,
			thread_id: id,
			parent_id: null,
			depth: 0,
			seq: 1,
			author_id: null,
			body: 'b',
			created_at: AT,
			edited_at: null,
			deleted_at: null,
			nonce: 'n',
			revision: 0,
			deleted_by_author: null,
			changed_seq: 1,
			mentions: [] as Array<string>
		};
		assert.ok(is(CordForumPostJson, post));
		for (const bad of [
			{ depth: -1 },
			{ seq: 0 },
			{ revision: -1 },
			{ changed_seq: 0 },
			{ nonce: 'a b' },
			{ mentions: ['ada'] }
		]) {
			assert.ok(!is(CordForumPostJson, { ...post, ...bad }), JSON.stringify(bad));
		}
		// at most the cap's worth of mentioned actors, as a chat message's
		const mentioned = Array.from({ length: CORD_MENTION_MAX + 1 }, () => id);
		assert.ok(is(CordForumPostJson, { ...post, mentions: mentioned.slice(1) }));
		assert.ok(!is(CordForumPostJson, { ...post, mentions: mentioned }));
		// the push carries the thread and the post whole, as the lists answer
		// them, and no post when the change was to the thread alone
		const forum_event = { cord_id: id, space_id: id, thread, post };
		assert.ok(is(CordForumEventParams, forum_event));
		assert.ok(is(CordForumEventParams, { ...forum_event, post: null }));
		for (const bad of [{ thread: null }, { post: undefined }, { thread: { ...thread, seq: 0 } }]) {
			assert.ok(!is(CordForumEventParams, { ...forum_event, ...bad }), JSON.stringify(bad));
		}
		const message = {
			id,
			space_id: id,
			seq: 1,
			author_id: null,
			body: '',
			created_at: AT,
			edited_at: null,
			deleted_at: null,
			nonce: crypto.randomUUID(),
			revision: 0,
			deleted_by_author: null,
			mentions: [] as Array<string>,
			reaction_revision: 0,
			reactions: [] as Array<unknown>,
			attachments: [] as Array<unknown>
		};
		// files: at most the cap's worth, each at a place below it and no larger than the cap
		const file = {
			ordinal: 0,
			name: 'f',
			content_type: 'a/b',
			size: CORD_ATTACHMENT_SIZE_MAX
		};
		const files = Array.from({ length: CORD_ATTACHMENT_MAX + 1 }, (_, ordinal) => ({
			...file,
			ordinal: Math.min(ordinal, CORD_ATTACHMENT_MAX - 1)
		}));
		assert.ok(is(CordChatMessageJson, { ...message, attachments: files.slice(1) }));
		assert.ok(!is(CordChatMessageJson, { ...message, attachments: files }));
		for (const bad of [
			{ ordinal: CORD_ATTACHMENT_MAX },
			{ ordinal: -1 },
			{ size: CORD_ATTACHMENT_SIZE_MAX + 1 },
			{ size: 1.5 }
		]) {
			assert.ok(
				!is(CordChatMessageJson, { ...message, attachments: [{ ...file, ...bad }] }),
				JSON.stringify(bad)
			);
		}
		for (const seq of [0, 1.5, -1]) {
			assert.ok(!is(CordChatMessageJson, { ...message, seq }), String(seq));
		}
		for (const revision of [-1, 0.5, null]) {
			assert.ok(!is(CordChatMessageJson, { ...message, revision }), String(revision));
		}
		assert.ok(is(CordChatMessageJson, { ...message, deleted_at: AT, deleted_by_author: false }));
		assert.ok(!is(CordChatMessageJson, { ...message, deleted_by_author: 'yes' }));
		// at most the cap's worth of mentioned actors, each an id
		const crowd = Array.from({ length: CORD_MENTION_MAX + 1 }, () => id);
		assert.ok(is(CordChatMessageJson, { ...message, mentions: crowd.slice(1) }));
		assert.ok(!is(CordChatMessageJson, { ...message, mentions: crowd }));
		assert.ok(!is(CordChatMessageJson, { ...message, mentions: ['ada'] }));
		// reactions: palette emoji, each with someone, a revision that counts
		for (const reaction_revision of [-1, 0.5, null]) {
			assert.ok(
				!is(CordChatMessageJson, { ...message, reaction_revision }),
				String(reaction_revision)
			);
		}
		const heart = { emoji: CORD_REACTION_EMOJIS[1], actor_ids: [id] };
		assert.ok(is(CordChatMessageJson, { ...message, reactions: [heart] }));
		for (const reaction of [
			{ ...heart, actor_ids: [] },
			{ ...heart, emoji: '\u2764' },
			{ ...heart, actor_ids: ['ada'] }
		]) {
			assert.ok(
				!is(CordChatMessageJson, { ...message, reactions: [reaction] }),
				JSON.stringify(reaction)
			);
		}
		assert.ok(is(CordChatEventParams, { cord_id: id, space_id: id, message }));
		assert.ok(!is(CordAdminJson, { id, name: 'n', member_count: 0.5, created_at: AT }));
		// a timestamp is the wire's, UTC seconds with a `Z`
		for (const at of ['t', '2026-01-01T00:00:00+00:00', '2026-01-01 00:00:00Z']) {
			assert.ok(
				!is(CordJson, {
					id,
					name: 'n',
					role: 'cord_owner',
					approval_required: true,
					created_at: at
				}),
				at
			);
			assert.ok(!is(CordInviteJson, { ...invite, expires_at: at }), at);
		}
		assert.ok(
			!is(CordJson, {
				id: 'x',
				name: 'n',
				role: 'cord_owner',
				approval_required: true,
				created_at: AT
			})
		);
		assert.strictEqual(
			parse_or_throw(CordJson, {
				id: id.toUpperCase(),
				name: 'n',
				role: 'cord_owner',
				approval_required: true,
				created_at: AT
			}).id,
			id
		);
	});
});

describe('the input contracts', () => {
	test('owe the server reasons for a bad name or username', () => {
		for (const [schema, input, reason] of [
			[CordCreateInput, { name: '' }, ERROR_CORD_NAME_INVALID],
			[
				CordUpdateInput,
				{ cord_id: '11111111-1111-4111-8111-111111111111', name: '' },
				ERROR_CORD_NAME_INVALID
			],
			[CordInviteRedeemInput, { token: 't', username: 'ab' }, ERROR_CORD_INVITE_USERNAME_INVALID],
			[
				CordSpaceCreateInput,
				{ cord_id: '11111111-1111-4111-8111-111111111111', kind: 'line', name: '' },
				ERROR_CORD_SPACE_NAME_INVALID
			],
			[
				CordSpaceUpdateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					name: '\u200B'
				},
				ERROR_CORD_SPACE_NAME_INVALID
			],
			[
				CordChatMessageCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					body: ' \u200B ',
					nonce: 'n'
				},
				ERROR_CORD_CHAT_MESSAGE_BODY_INVALID
			],
			[
				CordChatMessageCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					body: 'x'.repeat(CORD_CHAT_MESSAGE_MAX + 1)
				},
				ERROR_CORD_CHAT_MESSAGE_BODY_INVALID
			],
			[
				CordChatMessageCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					body: 'x',
					nonce: 'n',
					attachments: []
				},
				ERROR_CORD_CHAT_ATTACHMENT_INVALID
			],
			[
				CordForumThreadCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					title: ' ',
					body: ' ',
					nonce: 'n'
				},
				ERROR_CORD_FORUM_THREAD_TITLE_INVALID
			],
			[
				CordForumThreadCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					title: 't',
					body: ' \u200B ',
					nonce: '?'
				},
				ERROR_CORD_FORUM_POST_BODY_INVALID
			],
			[
				CordForumPostCreateInput,
				{
					cord_id: '11111111-1111-4111-8111-111111111111',
					space_id: '11111111-1111-4111-8111-111111111111',
					parent_id: '11111111-1111-4111-8111-111111111111',
					body: 'x'.repeat(CORD_FORUM_POST_MAX + 1),
					nonce: 'n'
				},
				ERROR_CORD_FORUM_POST_BODY_INVALID
			]
		] as const) {
			const parsed = parse(schema, input);
			assert.ok(!parsed.ok);
			assert.strictEqual(resolve_issues_invalid_reason(schema, parsed.issues, input), reason);
		}
	});

	test('owe no reason for a missing or bad nonce behind a good body', () => {
		const message = {
			cord_id: '11111111-1111-4111-8111-111111111111',
			space_id: '11111111-1111-4111-8111-111111111111',
			body: 'hi'
		};
		for (const nonce of [undefined, null, 7, '', 'a b']) {
			const input = { ...message, nonce };
			const parsed = parse(CordChatMessageCreateInput, input);
			assert.ok(!parsed.ok, JSON.stringify(nonce));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordChatMessageCreateInput, parsed.issues, input),
				undefined,
				JSON.stringify(nonce)
			);
		}
		assert.ok(is(CordChatMessageCreateInput, { ...message, nonce: crypto.randomUUID() }));
	});

	test("name a space's list only with restricted, and change one by one to the cap", () => {
		const cord_id = '11111111-1111-4111-8111-111111111111';
		const space_id = '22222222-2222-4222-8222-222222222222';
		const actor = '33333333-3333-4333-8333-333333333333';
		const create = { cord_id, kind: 'chat', name: 'n' };
		assert.ok(is(CordSpaceCreateInput, create));
		assert.ok(is(CordSpaceCreateInput, { ...create, restricted: true }));
		assert.ok(is(CordSpaceCreateInput, { ...create, restricted: true, actor_ids: [actor] }));
		assert.ok(is(CordSpaceCreateInput, { ...create, restricted: true, actor_ids: [] }));
		for (const bad of [
			{ actor_ids: [actor] },
			{ actor_ids: [] },
			{ restricted: false, actor_ids: [actor] },
			{ restricted: null },
			{ restricted: true, actor_ids: null },
			{ restricted: true, actor_ids: ['nope'] },
			{
				restricted: true,
				actor_ids: Array.from({ length: CORD_SPACE_MEMBER_IDS_MAX + 1 }, () => crypto.randomUUID())
			}
		]) {
			const input = { ...create, ...bad };
			const parsed = parse(CordSpaceCreateInput, input);
			assert.ok(!parsed.ok, JSON.stringify(bad));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordSpaceCreateInput, parsed.issues, input),
				undefined,
				JSON.stringify(bad)
			);
		}
		const update = { cord_id, space_id };
		assert.ok(is(CordSpaceUpdateInput, { ...update, restricted: true }));
		assert.ok(is(CordSpaceUpdateInput, { ...update, name: 'n', restricted: false }));
		for (const bad of [{}, { restricted: null }]) {
			const input = { ...update, ...bad };
			const parsed = parse(CordSpaceUpdateInput, input);
			assert.ok(!parsed.ok, JSON.stringify(bad));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordSpaceUpdateInput, parsed.issues, input),
				undefined,
				JSON.stringify(bad)
			);
		}
		const members = { cord_id, space_id };
		assert.ok(is(CordSpaceMembersInput, { ...members, actor_ids: [actor, actor] }));
		const longest = Array.from({ length: CORD_SPACE_MEMBER_IDS_MAX }, () => crypto.randomUUID());
		assert.ok(is(CordSpaceMembersInput, { ...members, actor_ids: longest }));
		for (const actor_ids of [[], [...longest, actor], null, ['nope']]) {
			assert.ok(!is(CordSpaceMembersInput, { ...members, actor_ids }), JSON.stringify(actor_ids));
		}
		assert.ok(is(CordSpaceMemberFindOutput, { restricted: false, actor_ids: [] }));
		assert.ok(!is(CordSpaceMemberFindOutput, { restricted: false }));
	});

	test('owe no reason for a bad space kind, which comes before the name', () => {
		const input = { cord_id: '11111111-1111-4111-8111-111111111111', kind: 'board', name: '' };
		const parsed = parse(CordSpaceCreateInput, input);
		assert.ok(!parsed.ok);
		assert.strictEqual(
			resolve_issues_invalid_reason(CordSpaceCreateInput, parsed.issues, input),
			undefined
		);
	});

	test('take an acting actor everywhere but redemption', () => {
		const acting = '11111111-1111-4111-8111-111111111111';
		for (const spec of all_cord_domain_action_specs) {
			const body = { ...(generate_valid_body(spec.input) as object), acting };
			assert.strictEqual(
				parse(spec.input, body).ok,
				spec !== cord_invite_redeem_action_spec,
				spec.method
			);
		}
	});
});

describe('CordChatMessageBody', () => {
	test('trims as the server does, white space and the byte order mark', () => {
		assert.strictEqual(parse_or_throw(CordChatMessageBody, '  hello there\n'), 'hello there');
		assert.strictEqual(
			parse_or_throw(CordChatMessageBody, '\uFEFFline one\n\nline two\u0085'),
			'line one\n\nline two'
		);
	});

	test('reads a blank body, white space and invisible characters only, as empty', () => {
		for (const body of ['', '   ', '\n\t', '\u200b\u3000\u00ad', '\ufe0f']) {
			assert.strictEqual(parse_or_throw(CordChatMessageBody, body), '', JSON.stringify(body));
		}
		for (const body of ['x', '\u200bx', '🌊', '\u0600']) {
			assert.strictEqual(parse_or_throw(CordChatMessageBody, body), body, JSON.stringify(body));
		}
	});

	test('counts code points after trimming, as the server does', () => {
		const longest = '🌊'.repeat(CORD_CHAT_MESSAGE_MAX);
		assert.strictEqual(parse_or_throw(CordChatMessageBody, ` ${longest} `), longest);
		assert.isFalse(is(CordChatMessageBody, 'x'.repeat(CORD_CHAT_MESSAGE_MAX + 1)));
	});

	test('refuses lone surrogates, which the server cannot receive', () => {
		assert.isFalse(is(CordChatMessageBody, 'a\ud800b'));
		assert.isFalse(is(CordChatMessageBody, '\udc00'));
	});

	test('agrees with the server on every case of its table', () => {
		const kept = String.raw`(?:Some\(${RUST_STRING}\)|None)`;
		const to_kept = (contents: string | undefined): string | null =>
			contents === undefined ? null : unescape_rust_string(contents);
		const cases = read_rust_cases(
			'crates/cord_server/src/cord_text.rs',
			'BODY_CASES',
			String.raw`\(\s*${RUST_STRING},\s*${kept},\s*${kept},?\s*\)`
		).map((m) => [unescape_rust_string(m[1]!), to_kept(m[2]), to_kept(m[3])] as const);
		const ids = {
			cord_id: '11111111-1111-4111-8111-111111111111',
			space_id: '11111111-1111-4111-8111-111111111111',
			nonce: 'n'
		};
		const attachments = [{ hash: `blake3:${'a'.repeat(64)}`, name: 'f', content_type: 'a/b' }];
		for (const [body, kept, kept_attached] of cases) {
			// with a file: the field's own rule
			const parsed = parse(CordChatMessageBody, body);
			assert.strictEqual(parsed.ok ? parsed.value : null, kept_attached, JSON.stringify(body));
			const with_file = parse(CordChatMessageCreateInput, { ...ids, body, attachments });
			assert.strictEqual(with_file.ok ? with_file.value.body : null, kept_attached);
			// with none: the create input's check refuses a blank one
			const without = parse(CordChatMessageCreateInput, { ...ids, body });
			assert.strictEqual(without.ok ? without.value.body : null, kept, JSON.stringify(body));
			// a forum post: never blank
			const post = parse(CordForumPostBody, body);
			assert.strictEqual(post.ok ? post.value : null, kept, JSON.stringify(body));
		}
	});
});

describe('the attachment rules', () => {
	test('agree with the server on every content type case of its table', () => {
		const cases = read_rust_cases(
			'crates/cord_server/src/cord_attachments.rs',
			'CONTENT_TYPE_CASES',
			RUST_BOOL_CASE
		).map((m) => [unescape_rust_string(m[1]!), m[2] === 'true'] as const);
		for (const [content_type, ok] of cases) {
			assert.strictEqual(is(CordAttachmentContentType, content_type), ok, content_type);
		}
		const longest = `a/${'b'.repeat(CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX - 2)}`;
		assert.ok(is(CordAttachmentContentType, longest));
		assert.ok(!is(CordAttachmentContentType, `${longest}b`));
	});

	test("serve inline exactly the server's raster types", () => {
		const source = readFileSync('crates/cord_server/src/cord_attachments.rs', 'utf8');
		const start = source.indexOf('pub const CORD_ATTACHMENT_INLINE_CONTENT_TYPES');
		const block = source.slice(start, source.indexOf('];', start));
		assert.deepEqual(
			Array.from(block.matchAll(/"([^"]+)"/g), (m) => m[1]),
			[...CORD_ATTACHMENT_INLINE_CONTENT_TYPES]
		);
	});

	test('name a file under the cord name rules', () => {
		assert.strictEqual(parse_or_throw(CordAttachmentName, '  photo.jpg '), 'photo.jpg');
		assert.ok(is(CordAttachmentName, 'x'.repeat(CORD_ATTACHMENT_NAME_MAX)));
		for (const name of [
			'',
			' ',
			'a\nb',
			'\u202Egpj.exe',
			'x'.repeat(CORD_ATTACHMENT_NAME_MAX + 1)
		]) {
			assert.ok(!is(CordAttachmentName, name), JSON.stringify(name));
		}
	});

	test('take 1 to the cap of files on a create, each with its reason', () => {
		const message = {
			cord_id: '11111111-1111-4111-8111-111111111111',
			space_id: '11111111-1111-4111-8111-111111111111',
			body: '',
			nonce: 'n'
		};
		const file = { hash: `blake3:${'a'.repeat(64)}`, name: 'f.png', content_type: 'image/png' };
		const full = Array.from({ length: CORD_ATTACHMENT_MAX }, () => file);
		assert.ok(is(CordChatMessageCreateInput, { ...message, attachments: full }));
		for (const attachments of [
			[],
			[...full, file],
			null,
			[{ ...file, hash: `blake3:${'A'.repeat(64)}` }],
			[{ ...file, hash: `sha256:${'a'.repeat(64)}` }],
			[{ ...file, name: '' }],
			[{ ...file, content_type: 'Image/PNG' }],
			[{ ...file, size: 1 }]
		]) {
			const input = { ...message, body: 'x', attachments };
			const parsed = parse(CordChatMessageCreateInput, input);
			assert.ok(!parsed.ok, JSON.stringify(attachments));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordChatMessageCreateInput, parsed.issues, input),
				ERROR_CORD_CHAT_ATTACHMENT_INVALID,
				JSON.stringify(attachments)
			);
		}
	});

	test("derive a file's path from its message and place", () => {
		assert.strictEqual(to_cord_chat_attachment_path('c', 's', 'm', 3), '/api/attachments/c/s/m/3');
	});
});

describe('CordChatMessageFindInput', () => {
	const ids = {
		cord_id: '11111111-1111-4111-8111-111111111111',
		space_id: '11111111-1111-4111-8111-111111111111'
	};

	test('takes optional seq bounds and a bounded limit', () => {
		for (const page of [
			{},
			{ before_seq: 40 },
			{ after_seq: 0 },
			{ before_seq: 6, after_seq: 2, limit: CORD_CHAT_MESSAGE_FIND_LIMIT_MAX }
		]) {
			assert.ok(is(CordChatMessageFindInput, { ...ids, ...page }), JSON.stringify(page));
		}
		for (const page of [
			{ before_seq: -1 },
			{ after_seq: 1.5 },
			{ after_seq: null },
			{ limit: 0 },
			{ limit: CORD_CHAT_MESSAGE_FIND_LIMIT_MAX + 1 }
		]) {
			assert.ok(!is(CordChatMessageFindInput, { ...ids, ...page }), JSON.stringify(page));
		}
	});
});

describe('the forum inputs', () => {
	const ids = {
		cord_id: '11111111-1111-4111-8111-111111111111',
		space_id: '11111111-1111-4111-8111-111111111111'
	};

	test('a title keeps the cord name rules, bounded by its own length', () => {
		assert.strictEqual(parse_or_throw(CordForumThreadTitle, '  the plan '), 'the plan');
		assert.ok(is(CordForumThreadTitle, '🌙'.repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX)));
		for (const title of [
			'',
			' ',
			'a\nb',
			'\u202Eevil',
			'x'.repeat(CORD_FORUM_THREAD_TITLE_LENGTH_MAX + 1)
		]) {
			assert.ok(!is(CordForumThreadTitle, title), JSON.stringify(title));
		}
	});

	test('a post body is never blank, and counts code points after trimming', () => {
		const longest = '🌊'.repeat(CORD_FORUM_POST_MAX);
		assert.strictEqual(parse_or_throw(CordForumPostBody, ` ${longest} `), longest);
		assert.isFalse(is(CordForumPostBody, 'x'.repeat(CORD_FORUM_POST_MAX + 1)));
		for (const body of ['', ' ', '\u200B', 'a\ud800']) {
			assert.isFalse(is(CordForumPostBody, body), JSON.stringify(body));
		}
	});

	test('each thread order takes its own cursor', () => {
		for (const page of [
			{ order: 'activity' },
			{ order: 'activity', before_pinned: true, before_activity_seq: 4 },
			{ order: 'new' },
			{ order: 'new', before_seq: 4, limit: CORD_FORUM_THREAD_FIND_LIMIT_MAX }
		]) {
			assert.ok(is(CordForumThreadFindInput, { ...ids, ...page }), JSON.stringify(page));
		}
		for (const page of [
			{},
			{ order: 'top' },
			{ order: 'activity', before_pinned: true },
			{ order: 'activity', before_activity_seq: 4 },
			{ order: 'activity', before_seq: 4 },
			{ order: 'activity', before_pinned: null, before_activity_seq: 4 },
			{ order: 'new', before_pinned: false },
			{ order: 'new', before_activity_seq: 4 },
			{ order: 'new', before_seq: -1 },
			{ order: 'new', limit: 0 },
			{ order: 'new', limit: CORD_FORUM_THREAD_FIND_LIMIT_MAX + 1 }
		]) {
			const input = { ...ids, ...page };
			const parsed = parse(CordForumThreadFindInput, input);
			assert.ok(!parsed.ok, JSON.stringify(page));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordForumThreadFindInput, parsed.issues, input),
				undefined,
				JSON.stringify(page)
			);
		}
	});

	test('a post list takes a thread, an optional cursor, and a bounded limit', () => {
		const thread = { ...ids, thread_id: ids.cord_id };
		assert.ok(is(CordForumPostFindInput, thread));
		assert.ok(
			is(CordForumPostFindInput, { ...thread, after_seq: 0, limit: CORD_FORUM_POST_FIND_LIMIT_MAX })
		);
		for (const page of [
			{ after_seq: -1 },
			{ after_seq: null },
			{ limit: 0 },
			{ limit: CORD_FORUM_POST_FIND_LIMIT_MAX + 1 },
			{ before_seq: 1 }
		]) {
			assert.ok(!is(CordForumPostFindInput, { ...thread, ...page }), JSON.stringify(page));
		}
		assert.ok(!is(CordForumPostFindInput, ids));
	});

	test('an edit takes a body, and a title only as a title', () => {
		const post = { ...ids, post_id: ids.cord_id };
		assert.ok(is(CordForumPostUpdateInput, { ...post, body: 'b' }));
		assert.ok(is(CordForumPostUpdateInput, { ...post, body: 'b', title: 't' }));
		for (const [words, reason] of [
			[{}, ERROR_CORD_FORUM_POST_BODY_INVALID],
			[{ body: ' ' }, ERROR_CORD_FORUM_POST_BODY_INVALID],
			[{ body: 'b', title: null }, ERROR_CORD_FORUM_THREAD_TITLE_INVALID],
			[{ body: 'b', title: '' }, ERROR_CORD_FORUM_THREAD_TITLE_INVALID]
		] as const) {
			const input = { ...post, ...words };
			const parsed = parse(CordForumPostUpdateInput, input);
			assert.ok(!parsed.ok, JSON.stringify(words));
			assert.strictEqual(
				resolve_issues_invalid_reason(CordForumPostUpdateInput, parsed.issues, input),
				reason,
				JSON.stringify(words)
			);
		}
	});

	test('a thread update sets at least one flag', () => {
		const thread = { ...ids, thread_id: ids.cord_id };
		for (const flags of [{ pinned: true }, { locked: false }, { pinned: false, locked: true }]) {
			assert.ok(is(CordForumThreadUpdateInput, { ...thread, ...flags }), JSON.stringify(flags));
		}
		for (const flags of [{}, { pinned: null }, { pinned: true, locked: 'no' }]) {
			assert.ok(!is(CordForumThreadUpdateInput, { ...thread, ...flags }), JSON.stringify(flags));
		}
	});

	test('a change list reads after a number it must be given', () => {
		const thread = { ...ids, thread_id: ids.cord_id };
		for (const [schema, base, max] of [
			[CordForumThreadChangeFindInput, ids, CORD_FORUM_THREAD_FIND_LIMIT_MAX],
			[CordForumPostChangeFindInput, thread, CORD_FORUM_POST_FIND_LIMIT_MAX]
		] as const) {
			assert.ok(is(schema, { ...base, after_changed_seq: 0 }));
			assert.ok(is(schema, { ...base, after_changed_seq: 8, limit: max }));
			for (const page of [
				{},
				{ after_changed_seq: -1 },
				{ after_changed_seq: null },
				{ after_changed_seq: 0, limit: 0 },
				{ after_changed_seq: 0, limit: max + 1 },
				{ after_seq: 0 }
			]) {
				assert.ok(!is(schema, { ...base, ...page }), JSON.stringify(page));
			}
		}
	});

	test('owe no reason for a missing or bad nonce or parent behind a good body', () => {
		for (const [schema, input] of [
			[CordForumThreadCreateInput, { ...ids, title: 't', body: 'b', nonce: 'a b' }],
			[CordForumThreadCreateInput, { ...ids, title: 't', body: 'b' }],
			[CordForumPostCreateInput, { ...ids, parent_id: 'x', body: 'b', nonce: 'n' }],
			[CordForumPostCreateInput, { ...ids, parent_id: ids.cord_id, body: 'b' }]
		] as const) {
			const parsed = parse(schema, input);
			assert.ok(!parsed.ok, JSON.stringify(input));
			assert.strictEqual(
				resolve_issues_invalid_reason(schema, parsed.issues, input),
				undefined,
				JSON.stringify(input)
			);
		}
	});
});

describe('CordHoldContextFindInput', () => {
	const cord_id = '11111111-1111-4111-8111-111111111111';
	const hold = '22222222-2222-4222-8222-222222222222';

	// the server's `a_context_find_names_one_to_its_bound_of_holds_once_each`
	test('names one to its bound of holds, a repeat allowed, as the server keeps each once', () => {
		assert.ok(is(CordHoldContextFindInput, { cord_id, hold_ids: [hold, hold] }));
		const longest = Array.from({ length: CORD_HOLD_CONTEXT_IDS_MAX }, () => crypto.randomUUID());
		assert.ok(is(CordHoldContextFindInput, { cord_id, hold_ids: longest }));
		for (const hold_ids of [[], [...longest, hold], null, ['nope'], hold]) {
			const input = { cord_id, hold_ids };
			const parsed = parse(CordHoldContextFindInput, input);
			assert.ok(!parsed.ok, JSON.stringify(hold_ids)?.slice(0, 80));
			// reasonless, as the server's refusals are
			assert.strictEqual(
				resolve_issues_invalid_reason(CordHoldContextFindInput, parsed.issues, input),
				undefined
			);
		}
		assert.ok(!is(CordHoldContextFindInput, { cord_id, hold_ids: [hold], space_id: hold }));
	});

	test("a context's parts are each present or null", () => {
		const none = { hold_id: hold, thread_title: null, replaces: null, answers: null };
		assert.ok(is(CordHoldContextJson, none));
		assert.ok(
			is(CordHoldContextJson, {
				...none,
				thread_title: 't',
				replaces: { title: null, body: 'b', attachment_count: 2 },
				answers: { post_id: hold, author_id: null, body: '', deleted: true }
			})
		);
		for (const bad of [
			{ replaces: { title: null, body: 'b' } },
			{ replaces: { title: null, body: 'b', attachment_count: -1 } },
			{ answers: { post_id: hold, author_id: null, body: '' } },
			{ thread_title: undefined }
		]) {
			assert.ok(!is(CordHoldContextJson, { ...none, ...bad }), JSON.stringify(bad));
		}
	});
});
