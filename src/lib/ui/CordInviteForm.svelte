<script lang="ts">
	/**
	 * The form for minting a cord's invite link: an expiry
	 * (`CORD_INVITE_EXPIRES_IN_SECONDS_DEFAULT` to start, or never), an
	 * optional use limit, and, for instance admins, whether the link also
	 * lets someone new join the instance, which needs both a use limit and an
	 * expiry of at most `CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX`.
	 *
	 * @module
	 */

	import PendingButton from '@fuzdev/fuz_ui/PendingButton.svelte';
	import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
	import type { RequestError } from '@fuzdev/fuz_app/ui/request_error.ts';

	import { CORD_INVITE_MAX_USES_MAX } from '../cord_action_specs.ts';
	import {
		CORD_INVITE_EXPIRES_IN_SECONDS_DEFAULT,
		CORD_INVITE_NEWCOMER_EXPIRES_IN_DAYS_MAX,
		cord_invite_expiry_choices,
		to_cord_invite_create_request,
		type CordInviteCreateRequest
	} from './cord_invites_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';

	const {
		cord_id,
		can_admit_newcomers,
		onsubmit,
		pending = false,
		error = null
	}: {
		cord_id: Uuid;
		/** Whether to offer the newcomer toggle: the viewer is an instance admin. */
		can_admit_newcomers: boolean;
		/** Called with a checked request. The form ignores the result and keeps its fields. */
		onsubmit: (request: CordInviteCreateRequest) => Promise<boolean>;
		/** True while the mint request runs. */
		pending?: boolean;
		/** The server's error for the last mint, if any. */
		error?: RequestError | null;
	} = $props();

	const format_error = use_format_cord_error();

	let expires_in_seconds: number | null = $state.raw(CORD_INVITE_EXPIRES_IN_SECONDS_DEFAULT);
	let max_uses: number | null | undefined = $state.raw(null);
	let max_uses_el: HTMLInputElement | undefined = $state.raw();
	let admits_newcomers = $state.raw(false);
	let invalid: string | null = $state.raw(null);

	const choices = $derived(cord_invite_expiry_choices(admits_newcomers));

	const toggle_newcomers = (on: boolean): void => {
		admits_newcomers = on;
		// a newcomer link can't keep an expiry it doesn't allow
		if (on && !choices.some((c) => c.seconds === expires_in_seconds)) {
			expires_in_seconds = CORD_INVITE_EXPIRES_IN_SECONDS_DEFAULT;
		}
	};

	const submit = async (): Promise<void> => {
		if (pending) return;
		const checked = to_cord_invite_create_request(cord_id, {
			expires_in_seconds,
			// a number field holding text the browser can't read ("5e") binds `null`,
			// as an empty one does, which would mean no limit: `NaN` is refused
			max_uses: max_uses_el?.validity.badInput ? NaN : max_uses,
			admits_newcomers
		});
		if (!checked.ok) {
			invalid = checked.message;
			return;
		}
		invalid = null;
		await onsubmit(checked.value);
	};
</script>

<form
	class="width_atmost_sm"
	oninput={() => {
		invalid = null;
	}}
	onsubmit={(e) => {
		e.preventDefault();
		void submit();
	}}
>
	{#if can_admit_newcomers}
		<label class="row gap_sm">
			<input
				type="checkbox"
				name="admits_newcomers"
				checked={admits_newcomers}
				onchange={(e) => toggle_newcomers(e.currentTarget.checked)}
			/>
			<span>also lets someone new join the instance</span>
		</label>
		{#if admits_newcomers}
			<p class="font_size_sm">
				Someone without an account here picks a username and password with this link, then joins the
				cord. It needs an expiry of up to {CORD_INVITE_NEWCOMER_EXPIRES_IN_DAYS_MAX} days and a use
				limit; keep the limit to the people you have in mind.
			</p>
		{/if}
	{/if}
	<label>
		<div class="title">expires</div>
		<select
			name="expires_in_seconds"
			value={String(expires_in_seconds)}
			onchange={(e) => {
				const v = e.currentTarget.value;
				expires_in_seconds = v === 'null' ? null : Number(v);
			}}
		>
			{#each choices as choice (choice.label)}
				<option value={String(choice.seconds)}>
					{choice.seconds === null ? 'never expires' : `in ${choice.label}`}
				</option>
			{/each}
		</select>
	</label>
	<label>
		<div class="title">use limit{admits_newcomers ? '' : ' (optional)'}</div>
		<input
			name="max_uses"
			type="number"
			min="1"
			max={CORD_INVITE_MAX_USES_MAX}
			step="1"
			bind:value={max_uses}
			bind:this={max_uses_el}
			placeholder={admits_newcomers ? 'how many people' : 'no limit'}
			readonly={pending}
		/>
	</label>
	<div class="row gap_sm">
		<PendingButton {pending} onclick={submit}>make a link</PendingButton>
	</div>
	{#if invalid ?? error}
		<p class="negative_60 font_size_sm mt_xs mb_0">{invalid ?? format_error(error)}</p>
	{/if}
</form>
