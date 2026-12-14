use caseyard::{Command, PathKind, UnkernelOptions, with_unkernel_environment};
use std::path::PathBuf;

fn unkernel_options() -> UnkernelOptions {
    let host_binary = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../unkernel/target/release/caseyard-unkernel");
    UnkernelOptions {
        host_binary,
        ..UnkernelOptions::default()
    }
}

#[tokio::test]
#[ignore = "requires Nix and built caseyard-unkernel binary"]
async fn unkernel_user_based_commands_files_and_isolation() {
    let opts = unkernel_options();
    let res = with_unkernel_environment(&opts, |env| async move {
        let who = env.run(Command::new(["id", "-un"])).await?;
        assert_eq!(who.exit_code, 0);
        assert_eq!(who.stdout, b"user\n");

        let pwd = env.run(Command::new(["pwd", "-P"])).await?;
        assert_eq!(pwd.exit_code, 0);
        assert_eq!(pwd.stdout, b"/home/user\n");

        let sudo = env.run(Command::new(["sudo", "-n", "id", "-u"])).await?;
        assert_eq!(sudo.exit_code, 0);
        assert_eq!(sudo.stdout, b"0\n");

        let nix_ver = env.run(Command::new(["nix", "--version"])).await?;
        assert_eq!(nix_ver.exit_code, 0);
        assert!(String::from_utf8_lossy(&nix_ver.stdout).starts_with("nix (Nix)"));

        let bytes = vec![0_u8, 255, 10, 13, 1];
        env.write_file("/home/user/rust-binary.dat", &bytes).await?;
        assert_eq!(env.read_file("/home/user/rust-binary.dat").await?, bytes);
        assert_eq!(
            env.path_kind("/home/user/rust-binary.dat").await?,
            PathKind::RegularFile
        );

        let ln = env
            .run(Command::new([
                "ln",
                "-s",
                "rust-binary.dat",
                "/home/user/rust-link",
            ]))
            .await?;
        assert_eq!(ln.exit_code, 0);
        assert_eq!(
            env.path_kind("/home/user/rust-link").await?,
            PathKind::Symlink
        );
        assert_eq!(
            env.read_symlink("/home/user/rust-link").await?,
            b"rust-binary.dat"
        );
        assert!(env.read_file("/home/user/rust-link").await.is_err());
        Ok::<(), caseyard::Error>(())
    })
    .await;
    assert!(res.is_ok(), "first scope failed: {res:?}");

    let second = with_unkernel_environment(&opts, |env| async move {
        assert_eq!(
            env.path_kind("/home/user/rust-binary.dat").await?,
            PathKind::Missing
        );
        Ok::<(), caseyard::Error>(())
    })
    .await;
    assert!(second.is_ok(), "second scope failed: {second:?}");
}
