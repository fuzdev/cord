//! `cordd`'s command line and start-failure exit codes, against the real
//! binary: `--help` exits `0` with usage on stdout; an unknown command or an
//! extra argument exits `2` with usage on stderr before the env is read; and a
//! configuration failure exits `2` with the error and cord's env hint on
//! stderr — a blank `PORT` among them. None of these needs a database or
//! binds a port.

use fuz_testing::{assert_strict_server_argv, refused_server_start};

const CORDD: &str = env!("CARGO_BIN_EXE_cordd");

#[test]
fn keeps_the_strict_server_command_line() {
    assert_strict_server_argv(CORDD, "cordd");
}

#[test]
fn a_config_error_exits_two_with_the_env_hint() {
    for (args, env, error) in [
        (
            &[][..],
            &[][..],
            "error: invalid configuration: FUZ_ALLOWED_ORIGINS: ",
        ),
        (
            &["start"],
            &[("FUZ_ALLOWED_ORIGINS", "http://localhost"), ("PORT", "")],
            "error: invalid configuration: PORT: ",
        ),
    ] {
        let stderr = refused_server_start(CORDD, args, env);
        assert!(stderr.contains(error), "{args:?} {env:?}: {stderr}");
        assert!(
            stderr.contains("hint: see .env.development.example"),
            "{args:?} {env:?}: {stderr}"
        );
    }
}
