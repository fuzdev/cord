import { create_cross_backend_global_setup } from '@fuzdev/fuz_app/testing/cross_backend/create_cross_backend_global_setup.ts';

import {
	CORD_CARGO_BINARY,
	rust_backend_config,
	rust_forum_backend_config,
	rust_no_kinds_backend_config
} from './cord_backend_config.ts';

// Builds `testing_cordd`, opens its database (a `pglet_server` built in cord's
// Cargo workspace, or a PostgreSQL database under `FUZ_TEST_POSTGRES_URL`),
// spawns it once per run, bootstraps the keeper through the bootstrap token,
// and provides the serialized handle as `backend_handle`. Each project picks
// its backend by name (`cross_backend_rust`, `cross_backend_rust_no_kinds`,
// `cross_backend_rust_forum`); each runs the one binary, which Cargo builds once.
export default create_cross_backend_global_setup({
	configs: {
		rust: rust_backend_config,
		rust_no_kinds: rust_no_kinds_backend_config,
		rust_forum: rust_forum_backend_config
	},
	cargo_binaries: {
		rust: CORD_CARGO_BINARY,
		rust_no_kinds: CORD_CARGO_BINARY,
		rust_forum: CORD_CARGO_BINARY
	}
});
