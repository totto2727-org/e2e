use caseyard_unkernel::{Command, PathKind, PrepareOptions, UnkernelRuntime, prepare_image};
use std::path::PathBuf;
use tempfile::tempdir;

fn nixos_fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/nixos")
}

#[test]
#[ignore = "requires Nix and unkernel-rs runtime"]
fn nix_erofs_hash_cache_snapshot_cloning_and_user_contract() {
    let cache = tempdir().ok();
    let Some(cache) = cache else {
        panic!("tempdir");
    };

    let mut opts = PrepareOptions::from_flake(nixos_fixture_dir(), "nixos-erofs-fast");
    opts.cache_dir = cache.path().to_path_buf();

    // First prepare: cache miss for both EROFS and .ukram snapshot.
    let first = prepare_image(&opts);
    let Ok(first) = first else {
        panic!("first prepare failed: {:?}", first.err());
    };
    assert!(!first.erofs_cache_hit);
    assert!(!first.snapshot_cache_hit);
    assert!(first.erofs_path.is_file());
    assert!(first.snapshot_path.is_file());

    // Second prepare: cache hit for both EROFS and .ukram snapshot.
    let second = prepare_image(&opts);
    let Ok(second) = second else {
        panic!("second prepare failed: {:?}", second.err());
    };
    assert!(second.erofs_cache_hit);
    assert!(second.snapshot_cache_hit);
    assert_eq!(first.erofs_hash, second.erofs_hash);
    assert_eq!(first.snapshot_hash, second.snapshot_hash);

    // Runtime loads cached .ukram and clones isolated user-based VMs.
    let runtime = UnkernelRuntime::prepare(&opts);
    let Ok(runtime) = runtime else {
        panic!("runtime prepare failed: {:?}", runtime.err());
    };

    let first_case = runtime.with_environment(|env| -> Result<(), caseyard_unkernel::Error> {
        let who = env.run(&Command::new(["id", "-un"]))?;
        assert_eq!(who.exit_code, 0);
        assert_eq!(who.stdout, b"user\n");

        let pwd = env.run(&Command::new(["pwd", "-P"]))?;
        assert_eq!(pwd.exit_code, 0);
        assert_eq!(pwd.stdout, b"/home/user\n");

        let sudo = env.run(&Command::new(["sudo", "-n", "id", "-u"]))?;
        assert_eq!(sudo.exit_code, 0);
        assert_eq!(sudo.stdout, b"0\n");

        let bytes = vec![0_u8, 255, 10, 13, 1];
        env.write_file("/home/user/binary.dat", &bytes)?;
        assert_eq!(env.read_file("/home/user/binary.dat")?, bytes);
        assert_eq!(
            env.path_kind("/home/user/binary.dat")?,
            PathKind::RegularFile
        );

        let ln = env.run(&Command::new(["ln", "-s", "binary.dat", "/home/user/link"]))?;
        assert_eq!(ln.exit_code, 0);
        assert_eq!(env.path_kind("/home/user/link")?, PathKind::Symlink);
        assert_eq!(env.read_symlink("/home/user/link")?, b"binary.dat");
        assert!(env.read_file("/home/user/link").is_err());
        Ok(())
    });
    assert!(first_case.is_ok(), "first case failed: {first_case:?}");

    // Second clone must be clean (file written in first clone must not exist).
    let second_case = runtime.with_environment(|env| -> Result<(), caseyard_unkernel::Error> {
        assert_eq!(env.path_kind("/home/user/binary.dat")?, PathKind::Missing);
        Ok(())
    });
    assert!(second_case.is_ok(), "second case failed: {second_case:?}");
}
