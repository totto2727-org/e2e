# Caseyard

Libraries for CLI end-to-end tests in disposable Linux containers.
Write tests with your language's standard test framework and use Caseyard for container, command, file, snapshot, and terminal operations.

## Choose an implementation

| Language   | Guide                                                                                           | Test framework |
| ---------- | ----------------------------------------------------------------------------------------------- | -------------- |
| Go         | [Usage](./go/README.md#usage) · [API](./go/README.md#api)                                       | `testing`      |
| Haskell    | [Usage](./haskell/README.md#use-the-library) · [API](./haskell/README.md#values-and-operations) | Hspec          |
| TypeScript | [Usage](./typescript/README.md#usage) · [API](./typescript/README.md#values-and-operations)     | Vitest         |
| Rust       | [Usage and API](./rust/README.md#public-api)                                                    | Tokio tests    |

## Prerequisites and setup

- A Linux-container Docker Engine and a local application image built before tests run.
- Caseyard never builds, pulls, or removes your application image and never mounts the host workspace.
- The Go, Haskell, and Rust libraries do not require Node.js or JavaScript tools.

| Image requirement                                                   | Needed for    |
| ------------------------------------------------------------------- | ------------- |
| Entrypoint that keeps the container running (e.g. `sleep infinity`) | All tests     |
| `test` with `-e`, `-L`, `-f`, `-d`                                  | `pathKind`    |
| `readlink --`                                                       | `readSymlink` |
| Existing parent directory                                           | `writeFile`   |

### Static driver for snapshots and terminals

Snapshots and terminal sessions require a caller-supplied static Linux driver built for the **container** architecture and installed once per environment scope.
Command and file APIs do not require the driver. See [docs/driver.md](./docs/driver.md).

## Shared values

| Value   | Contract                                                                                                                                                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Command | Nonempty `argv` and executable, optional working directory and `KEY=value` env entries; no implicit shell. Rejects NUL bytes before execution.                     |
| Result  | Application exit code and separate `stdout`/`stderr` byte streams (order preserved within each stream, not across streams). Nonzero exits are results, not errors. |
| Error   | Infrastructure failure, cancellation, or deadline expiry returns an error without a valid exit code.                                                               |

## Shared operations

| Operation          | Contract                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| With environment   | Resolve local image, start a fresh container, and attempt cleanup on scope exit.                                                    |
| Run command        | Execute `argv` and return exit code plus separate output streams.                                                                   |
| Write / Read file  | Transfer exact bytes (`writeFile` sets mode `0644`; parent directory must exist).                                                   |
| Path kind          | Return `missing`, `file`, `directory`, `symlink`, or `other` without following links. Probe exits other than `0` or `1` are errors. |
| Read symbolic link | Return literal link target without resolution (dangling links are valid).                                                           |

Use your test framework's equality and snapshot matchers for assertions; Caseyard returns observations and errors, not verdicts.

### File-state snapshots

Capture explicit paths in deterministic sorted order as `missing`, `file` (exact bytes), `directory`, or `symlink` (literal target bytes).

- No implicit recursion or metadata comparison; list every descendant path that matters.
- Permission errors, read failures, and unsupported special files fail capture rather than reporting `missing`.
- Capture is not atomic across paths or concurrent writes; synchronize the application before snapshotting.
- Caseyard does not store or update snapshot baselines; use native equality or framework snapshots (e.g. Vitest).

Formal contract: [specs/driver-protocol.fsl](./specs/driver-protocol.fsl).

### Terminal sessions

Run interactive or piped-stdin CLI sessions against a PTY with sequential operations and bounded waits (avoid fixed sleeps for readiness).

- **Startup**: inherits command `argv`, working directory, and env. Default geometry `40×120` (valid `1..65535`); default timeout `50s` (valid `(0, 60]`, does not extend the environment budget).
- **Channels**: `stdin`/`stderr` use a PTY; `stdout` is a separate pipe. No cross-channel ordering guarantee.
- **Pipe input**: optional finite `stdin` bytes + EOF; rejects `send` in this mode and reports `unreadInput` after exit.
- **Operations**: `observe`, `expect` (nonempty literal bytes, per-channel cursor), `send` (raw bytes; Ctrl-C/Ctrl-D are literal), `resize` (`SIGWINCH`), `signal` (`SIGINT|SIGTERM|SIGHUP|SIGQUIT|SIGKILL|SIGUSR1|SIGUSR2`), `wait`, and idempotent `close`.
- **Observations**: cumulative raw bytes, `running`/`exited`/`signaled` status, and normalized termios (ignoring kernel `PENDIN` and equal standard `CIBAUD`). Screen/cursor restoration assertions remain caller-owned.
- **Cleanup**: scope exit stops the process group, reaps the child, and removes session resources; container teardown is the final boundary.

Formal contract: [specs/pty-session.fsl](./specs/pty-session.fsl).

## Lifecycle, deadlines, and cancellation

- **Operation budget**: 1 minute starting before local image inspection, shared across all operations in a scope (does not preempt arbitrary caller code).
- **Scheduling**: owned by the test framework; Caseyard adds no suite-wide concurrency limit.
- **Cleanup**: attempts container removal on completion or failure and preserves the caller's image. Cancellation recovery and Docker endpoint support (Unix socket baseline, plus backend-specific TCP/TLS) are documented in each language guide.

## Development

See [AGENTS.md](./AGENTS.md) for maintainer setup, toolchains, and validation.

## License

[MIT](./LICENSE).
