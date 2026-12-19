# Caseyard

Libraries for CLI end-to-end tests in disposable Linux guests powered by NixOS EROFS and `unkernel-rs`.
Write tests with your language's standard framework; use Caseyard for VM cloning, command execution, file transfer, snapshots, and PTY sessions.

## Language guides

| Language   | Usage and API                                                                                   | Test framework   |
| ---------- | ----------------------------------------------------------------------------------------------- | ---------------- |
| Go         | [Usage](./go/README.md#usage) · [API](./go/README.md#api)                                       | `testing`        |
| Haskell    | [Usage](./haskell/README.md#use-the-library) · [API](./haskell/README.md#values-and-operations) | Hspec            |
| TypeScript | [Usage](./typescript/README.md#usage) · [API](./typescript/README.md#values-and-operations)     | `@effect/vitest` |
| Rust       | [Usage and API](./rust/README.md#public-api)                                                    | Tokio tests      |

## Prerequisites

- Nix (to build or fetch NixOS EROFS images) and `caseyard-host-driver-unkernel` (`unkernel/`).
- Defaults to pinned [`totto2727-org/unkernel-nixos`](https://github.com/totto2727-org/unkernel-nixos) `v0.2.1` (`nixos-kw-init-slim`), booting as non-root `user` in `/home/user` with passwordless `sudo` and `nix`.
- Built EROFS images and warmed-up `.ukram` snapshots are cached by deterministic SHA-256 input hash; each test clones a clean VM (~60 ms).
- Guest tools required by file/path APIs: `test` (`-e`, `-L`, `-f`, `-d`), `readlink --`, `tar --no-same-owner`, and an existing parent directory for writes.
- Optional snapshots and terminal sessions require a caller-supplied static Linux guest driver; see [docs/driver.md](./docs/driver.md).
- Go, Haskell, and Rust libraries do not require JavaScript tools.

## Shared contract

Caseyard provides disposable cloned VMs, argv execution, file/path/snapshot/PTY observations, and scoped cleanup.
Callers and test frameworks own test discovery, scheduling, assertions, shell syntax, and application readiness checks.
Caseyard does not mount the host workspace or mutate cached EROFS/snapshot artifacts.

### Values and operations

| Operation          | Contract                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| With environment   | Prepare or reuse the cached NixOS EROFS + `.ukram` snapshot, clone a fresh guest VM, and close it at scope exit. |
| Run command        | Nonempty argv (no implicit shell, reject NUL), optional cwd/env. Returns exit code and separate stdout/stderr.   |
| Write / Read file  | Exact bytes; writes use mode `0644` and require an existing parent directory.                                    |
| Path kind          | `missing`, physical `file`, physical `directory`, `symlink`, or `other` (inspect links before targets).          |
| Read symbolic link | Literal link target without resolution or normalization (dangling targets are valid).                            |

A nonzero application exit is a normal result; infrastructure failure, cancellation, or deadline expiry is an error without an exit code.
Path-probe exit codes other than `0` or `1` are errors, not evidence of absence.

### File-state snapshots

Capture selected paths before/after a CLI operation for native equality or framework snapshots (e.g. Vitest).

- Distinguishes `missing`, physical `file`, physical `directory`, and `symlink` with exact file bytes and literal link targets in deterministic path order.
- No recursion or metadata comparison; add every descendant path that matters.
- Permission errors, read failures, and unsupported path kinds fail capture rather than reporting `missing`.
- Capture is not atomic across paths or concurrent writes; synchronize the application before snapshotting.

Formal contract: [specs/driver-protocol.fsl](./specs/driver-protocol.fsl).

### Terminal sessions

Run interactive or piped-stdin CLI sessions against a PTY with sequential operations and bounded waits (avoid fixed sleeps for readiness).

- **Startup**: inherits command `argv`, working directory, and env. Default geometry `40×120` (valid `1..65535`); default timeout `50s` (valid `(0, 60]`, does not extend the environment budget).
- **Channels**: `stdin`/`stderr` use a PTY; `stdout` is a separate pipe. No cross-channel ordering guarantee.
- **Pipe input**: optional finite `stdin` bytes + EOF; rejects `send` in this mode and reports `unreadInput` after exit.
- **Operations**: `observe`, `expect` (nonempty literal bytes, per-channel cursor), `send` (raw bytes; Ctrl-C/Ctrl-D are literal), `resize` (`SIGWINCH`), `signal` (`SIGINT|SIGTERM|SIGHUP|SIGQUIT|SIGKILL|SIGUSR1|SIGUSR2`), `wait`, and idempotent `close`.
- **Observations**: cumulative raw bytes, `running`/`exited`/`signaled` status, and normalized termios (ignoring kernel `PENDIN` and equal standard `CIBAUD`). Screen/cursor restoration assertions remain caller-owned.
- **Cleanup**: scope exit stops the process group, reaps the child, and removes session resources; guest VM teardown is the final boundary.

Formal contract: [specs/pty-session.fsl](./specs/pty-session.fsl).

## Lifecycle, deadlines, and host daemon

- **Operation budget**: 1 minute starting before guest open, shared across all operations in a scope (does not preempt arbitrary caller code).
- **Scheduling**: owned by the test framework; Caseyard adds no suite-wide concurrency limit.
- **Cleanup**: closes the cloned VM under a fresh 30-second budget on completion, failure, or cancellation, preserving cached artifacts.
- **Host daemon**: all four libraries talk to `caseyard-host-driver-unkernel` (`unkernel/`) over NDJSON stdio; see [docs/specs/unkernel-backend.fsl](./docs/specs/unkernel-backend.fsl) for cache locking, snapshot cloning, concurrent `exec`, and cancellation.

## Development

See [AGENTS.md](./AGENTS.md) for maintainer setup, toolchains, and validation.

## License

[MIT](./LICENSE).
