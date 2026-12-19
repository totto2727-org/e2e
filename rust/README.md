# Caseyard for Rust

Write CLI E2E tests with Tokio and [Testcontainers 0.28](https://docs.rs/testcontainers/0.28.0/testcontainers/).
See [README.md](../README.md) for shared prerequisites, values, operations, snapshots, and terminal contracts.

## Setup

Requires Rust 1.88+ and a native C toolchain for Testcontainers' `ring` TLS provider (no OpenSSL/pkg-config needed).
Target Linux images need `sh` when `Command.working_dir` is set.

```toml
[dev-dependencies]
caseyard = "0.1"
tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
```

## Public API

```rust,no_run
use caseyard::{with_environment, Command, CommandResult, Error, ScopeError};

#[tokio::test]
#[ignore = "requires caller-built e2e-example:local and Docker"]
async fn greeting() -> Result<(), ScopeError<Error>> {
    with_environment("e2e-example:local", |env| async move {
        let result = env.run(Command::new(["echo", "hello"])).await?;
        assert_eq!(result, CommandResult {
            exit_code: 0,
            stdout: b"hello\n".to_vec(),
            stderr: Vec::new(),
        });
        Ok(())
    }).await
}
```

More examples: [multiple_scenarios.rs](../.agents/skills/cli-e2e/references/example/rust/multiple_scenarios.rs) ([details](../.agents/skills/cli-e2e/references/example/rust/multiple_scenarios.md)).

`with_environment(image, callback)` returns `Result<T, ScopeError<E>>` and accepts non-`Send` futures (await directly in `#[tokio::test]`, not `tokio::spawn`).

| API                         | Signature / Notes                                                                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Command` / `CommandResult` | `Command::new(args)` (`args`, `working_dir`, `env`, `validate()`); `CommandResult { exit_code: i64, stdout: Vec<u8>, stderr: Vec<u8> }`; `PartialOutput { stdout, stderr }`.                    |
| `Environment` methods       | Async `run(Command)`, `write_file(path, bytes)`, `read_file(path)`, `path_kind(path)`, `read_symlink(path)`; sync `container_id(&self) -> &str`.                                                |
| `PathKind`                  | `Missing`, `RegularFile`, `Directory`, `Symlink`, `Other` (uses image `test` / `readlink`, no driver needed).                                                                                   |
| Rust-specific notes         | `working_dir` runs via a fixed `sh` script with positional parameters; `write_file` uploads a `0644` tar via Testcontainers' Bollard client; `read_file` reads the first regular archive entry. |

### Static driver installation

See [docs/driver.md](../docs/driver.md) and [shared driver setup](../README.md#static-driver-for-snapshots-and-terminals).

- `env.install_driver(bytes: &[u8]).await -> Result<(), Error>`: installs once per environment (shared across cloned handles); rejects empty bytes and duplicate installs.

### Filesystem snapshots

See [shared snapshots](../README.md#file-state-snapshots) and [e2e.rs](tests/e2e.rs) ([details](tests/e2e.md#filesystem_snapshots)).

- `env.snapshot(paths).await -> Result<FilesystemSnapshot, Error>` where `FilesystemSnapshot { entries: BTreeMap<String, PathState> }` and `PathState` is `Missing | RegularFile { content } | Directory | Symlink { target }`.

### Scoped terminal sessions

See [shared terminal sessions](../README.md#terminal-sessions) and [e2e.rs](tests/e2e.rs) ([details](tests/e2e.md#terminal_raw_bytes_expect_resize_and_restoration)).

| API                                      | Rust contract                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `env.with_terminal(cmd, opts, cb).await` | `Result<T, ScopeError<E>>`; closes on return, error, or panic with a fresh 30s budget (dropped futures schedule best-effort close on Tokio's blocking pool).                                                                   |
| `TerminalOptions`                        | `rows, columns: u16`, `input: Option<Vec<u8>>`, `timeout: Duration` (`TerminalOptions::default()`).                                                                                                                            |
| `TerminalSession` methods                | Async `observe()`, `expect(ch, bytes, timeout)`, `send(bytes)`, `resize(rows, cols)`, `signal(sig)`, `wait(timeout)` → `Result<TerminalObservation, Error>`.                                                                   |
| Supporting types                         | `TerminalChannel` (`Stdout \| Terminal`), `TerminalSignal` (`Interrupt \| Terminate \| Hangup \| Quit \| Kill \| User1 \| User2`), `TerminalStatus` (`Running \| Exited { code } \| Signaled { signal }`), `TerminalSettings`. |

### Errors

- `Error::Execution { failure, output }` (`ExecutionFailure`: `Deadline | Cancelled | Testcontainers | Io | Protocol`; stdout drained before stderr), `Error::Driver { message, observation }`, `Error::Testcontainers`, `Error::Docker`, `Error::Archive`.
- `ScopeError<E>`: `Infrastructure(Error)`, `Callback(E)`, or `Cleanup { prior, errors }`. Callback panics resume after explicit cleanup.

## Lifecycle and cancellation

See [shared lifecycle](../README.md#lifecycle-deadlines-and-cancellation), with these Rust/Testcontainers limits:

- Inspects the local image and starts its immutable ID; Testcontainers has no `Never` pull policy, so a create-time 404 can still trigger a pull fallback.
- Cleanup waits up to 30s for active operations, then calls `ContainerAsync::rm` (removal/Drop use Testcontainers' timeouts). Leave `TESTCONTAINERS_COMMAND` unset so Drop cleanup stays active.
- Exec timeout/cancellation drops output readers; Testcontainers' background stream task may persist until container removal. `watchdog` handles `SIGINT`/`SIGTERM`/`SIGQUIT`, not `SIGKILL`.
- **Docker endpoints**: resolved by Testcontainers (Unix sockets, HTTP/TCP, HTTPS/TLS; properties files, Docker contexts, SSH, and Windows containers are unsupported).

## Development

See [AGENTS.md](../AGENTS.md).
