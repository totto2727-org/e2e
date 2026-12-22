# Caseyard for Rust

Async CLI end-to-end test library backed by NixOS EROFS + `unkernel-rs` live RAM snapshots (`.ukram`).
See the [shared contract](../README.md) for command, file, path, snapshot, and terminal semantics.

## Setup

Requirements: Rust 1.88 or newer, Nix, and `caseyard-host-driver-unkernel` on `PATH` (or via `UnkernelOptions.host_binary`).

```toml
[dev-dependencies]
caseyard = "0.1"
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
```

## Public API

```rust,no_run
use caseyard::{Command, CommandResult, Error, ScopeError, UnkernelOptions, with_environment};

#[tokio::test]
async fn greeting() -> Result<(), ScopeError<Error>> {
    with_environment(&UnkernelOptions::default(), |env| async move {
        let result = env.run(Command::new(["id", "-un"])).await?;
        assert_eq!(result, CommandResult {
            exit_code: 0,
            stdout: b"user\n".to_vec(),
            stderr: Vec::new(),
        });
        Ok(())
    }).await
}
```

| Export                                 | Purpose                                                                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `with_environment(&options, callback)` | Clone a fresh guest VM from the cached `.ukram` snapshot and run `callback`.                                                                                                                           |
| `prepare_image(&options)`              | Build or reuse the hash-cached EROFS image and `.ukram` RAM snapshot.                                                                                                                                  |
| `UnkernelOptions`                      | Image source (`flake_ref` / `flake_dir` / `distro_file`), cache directory, memory/CPUs, user/home, and host binary. Defaults to pinned `totto2727-org/unkernel-nixos` `v0.2.1` (`nixos-kw-init-slim`). |
| `Environment`                          | `vm_id`, `run`, `write_file`, `read_file`, `path_kind`, `read_symlink`, `install_driver`, `snapshot`, `with_terminal`.                                                                                 |

## Development

See [Rust maintenance](../AGENTS.md#rust).
