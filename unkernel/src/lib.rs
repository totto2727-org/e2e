//! NixOS EROFS + `unkernel-rs` live RAM snapshot backend for Caseyard.

pub mod cache;
pub mod error;
pub mod protocol;
pub mod runtime;

pub use cache::{
    DEFAULT_FLAKE_ATTR, DEFAULT_FLAKE_REF, ImageSource, PrepareOptions, PreparedImage,
    default_cache_dir, hash_file, hash_flake_inputs, hash_flake_ref, hash_snapshot_key,
    prepare_image,
};
pub use error::Error;
pub use runtime::{
    Command, CommandResult, PathKind, ScopeError, UnkernelEnvironment, UnkernelRuntime,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn flake_hash_is_deterministic_and_sensitive_to_lock_and_scripts() {
        let dir = tempdir().ok();
        let Some(dir) = dir else {
            panic!("tempdir");
        };
        assert!(fs::write(dir.path().join("flake.nix"), "{ description = \"a\"; }").is_ok());
        assert!(fs::write(dir.path().join("flake.lock"), "{\"version\":7}").is_ok());
        assert!(fs::create_dir_all(dir.path().join("scripts")).is_ok());
        assert!(fs::write(dir.path().join("scripts/build.py"), "print(1)\n").is_ok());
        // Ignored entries (.git, result) must not affect hash.
        assert!(fs::create_dir_all(dir.path().join(".git")).is_ok());
        assert!(fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main\n").is_ok());
        assert!(fs::write(dir.path().join("result"), "ignored").is_ok());

        let h1 = hash_flake_inputs(dir.path(), "default");
        let h2 = hash_flake_inputs(dir.path(), "default");
        assert!(h1.is_ok());
        assert_eq!(h1.ok(), h2.ok());

        let h_fast = hash_flake_inputs(dir.path(), "nixos-erofs-fast");
        assert_ne!(hash_flake_inputs(dir.path(), "default").ok(), h_fast.ok());

        let before = hash_flake_inputs(dir.path(), "default").ok();
        assert!(fs::write(dir.path().join("flake.lock"), "{\"version\":8}").is_ok());
        let after = hash_flake_inputs(dir.path(), "default").ok();
        assert_ne!(before, after);
    }

    #[test]
    fn snapshot_hash_reflects_vm_and_user_parameters() {
        let mut opts_a = PrepareOptions::from_distro_file("/tmp/a.erofs");
        let mut opts_b = PrepareOptions::from_distro_file("/tmp/a.erofs");
        assert_eq!(
            hash_snapshot_key("deadbeef", &opts_a),
            hash_snapshot_key("deadbeef", &opts_b)
        );
        opts_b.memory_mib = 256;
        assert_ne!(
            hash_snapshot_key("deadbeef", &opts_a),
            hash_snapshot_key("deadbeef", &opts_b)
        );
        opts_a.default_user = "tester".to_string();
        assert_ne!(
            hash_snapshot_key("deadbeef", &opts_a),
            hash_snapshot_key(
                "deadbeef",
                &PrepareOptions::from_distro_file("/tmp/a.erofs")
            )
        );
    }

    #[test]
    fn command_validation_rejects_empty_executable_nul_and_bad_env() {
        assert!(Command::default().validate().is_err());
        assert!(Command::new([""]).validate().is_err());
        assert!(Command::new(["echo", "a\0b"]).validate().is_err());

        let mut bad_env = Command::new(["true"]);
        bad_env.env = vec!["NO_EQUALS".to_string()];
        assert!(bad_env.validate().is_err());

        let mut empty_key = Command::new(["true"]);
        empty_key.env = vec!["=val".to_string()];
        assert!(empty_key.validate().is_err());

        let mut empty_wd = Command::new(["true"]);
        empty_wd.working_dir = Some(String::new());
        assert!(empty_wd.validate().is_err());

        let mut valid = Command::new(["sh", "-c", "true", "arg0", ""]);
        valid.working_dir = Some("/home/user".to_string());
        valid.env = vec!["A=1=2".to_string(), "EMPTY=".to_string()];
        assert!(valid.validate().is_ok());
    }

    #[test]
    fn protocol_roundtrips_exec_request_and_response() {
        let json = r#"{"id":7,"op":"exec","vmId":"vm-1","args":["echo","hi"],"cwd":"/home/user","env":{"K":"V"}}"#;
        let parsed: Result<protocol::HostRequest, _> = serde_json::from_str(json);
        assert!(parsed.is_ok());
        let resp = protocol::HostResponse::ok_empty(7);
        let serialized = serde_json::to_string(&resp);
        assert!(serialized.is_ok());
    }
}
