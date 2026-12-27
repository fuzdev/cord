<!--
@component

The role grants offered to the signed-in account, to accept or decline. It fetches them when it
mounts, and shows nothing while there are none, or why the fetch failed.

Needs `cord_rpc_context` and `cord_auth_state_context`.
-->
<script lang="ts">
	import { role_grant_offers_state_context } from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';
	import RoleGrantOfferInbox from '@fuzdev/fuz_app/ui/RoleGrantOfferInbox.svelte';
	import { fuz_app_texts_context } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';

	import { cord_auth_state_context } from './cord_auth_state.svelte.ts';
	import { use_format_cord_error } from './cord_errors.ts';
	import { create_role_grant_offers_state } from './role_grant_offers.ts';
	import { cord_rpc_context } from './rpc.ts';

	const { api } = cord_rpc_context.get();
	const auth_state = cord_auth_state_context.get();
	const get_texts = fuz_app_texts_context.get();
	const texts = $derived(get_texts());
	const format_error = use_format_cord_error();

	const offers = role_grant_offers_state_context.set(
		create_role_grant_offers_state(api, auth_state)
	);

	void offers.fetch();
</script>

{#if offers.incoming_count > 0}
	<RoleGrantOfferInbox />
{:else if offers.load.error}
	<!-- the inbox would add that there are none, which a failed fetch doesn't know -->
	<section>
		<h2>{texts.pending_offers()}</h2>
		<p class="negative_60">{format_error(offers.load.error)}</p>
	</section>
{/if}
