use caseyard::{
    Command, PathKind, PathState, TerminalChannel, TerminalOptions, TerminalStatus,
    UnkernelOptions, with_environment,
};
use std::path::PathBuf;
use std::time::Duration;

fn unkernel_options() -> UnkernelOptions {
    let host_binary = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../unkernel/target/release/caseyard-host-driver-unkernel");
    UnkernelOptions {
        host_binary,
        ..UnkernelOptions::default()
    }
}

fn driver_bytes() -> Vec<u8> {
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        _ => "amd64",
    };
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join(format!("../go/target/caseyard-guest-driver-linux-{arch}"));
    std::fs::read(&path).unwrap_or_else(|err| panic!("read driver {}: {err}", path.display()))
}

#[tokio::test]
#[ignore = "requires Nix and built caseyard-host-driver-unkernel binary"]
async fn unkernel_user_based_commands_files_and_isolation() {
    let opts = unkernel_options();
    let driver = driver_bytes();
    let res = with_environment(&opts, |env| async move {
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

        // Static driver: snapshot + interactive terminal session
        env.install_driver(&driver).await?;
        let snap = env
            .snapshot(["/home/user/rust-binary.dat", "/home/user/rust-link"])
            .await?;
        assert_eq!(
            snap.entries.get("/home/user/rust-binary.dat"),
            Some(&PathState::RegularFile { content: bytes })
        );
        assert_eq!(
            snap.entries.get("/home/user/rust-link"),
            Some(&PathState::Symlink {
                target: b"rust-binary.dat".to_vec(),
            })
        );

        env.with_terminal(
            Command::new([
                "sh",
                "-c",
                r#"stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>' "$line""#,
            ]),
            TerminalOptions::default(),
            |term| async move {
                let _ = term
                    .expect(TerminalChannel::Terminal, b"ready", Duration::from_secs(10))
                    .await?;
                term.send(b"rust-term\n").await?;
                let done = term.wait(Duration::from_secs(10)).await?;
                assert_eq!(done.status, TerminalStatus::Exited { code: 0 });
                assert_eq!(done.stdout, b"<rust-term>");
                Ok::<(), caseyard::Error>(())
            },
        )
        .await
        .map_err(|err| caseyard::Error::Unsupported(err.to_string()))?;

        Ok::<(), caseyard::Error>(())
    })
    .await;
    assert!(res.is_ok(), "first scope failed: {res:?}");

    let second = with_environment(&opts, |env| async move {
        assert_eq!(
            env.path_kind("/home/user/rust-binary.dat").await?,
            PathKind::Missing
        );
        Ok::<(), caseyard::Error>(())
    })
    .await;
    assert!(second.is_ok(), "second scope failed: {second:?}");
}
