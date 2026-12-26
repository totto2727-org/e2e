# Caseyard

Maintainer guidance for the four Caseyard CLI E2E libraries (Go, Haskell, TypeScript, Rust), the `unkernel-rs` host daemon (`unkernel/`), and the static Linux guest driver (`go/cmd/caseyard-guest-driver`, `go/internal/driver`).
Consumer setup and public contracts live in [README.md](./README.md) and each language's `README.md`.

## Setup and commands

Enter `nix develop` (or `nix develop .#go|.haskell|.typescript|.rust`) from the repository root, then install locked JS dependencies once with `vp install --frozen-lockfile`.

| Command                                            | Scope | Purpose                                                                                                                           |
| -------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| `vp run -r ci`                                     | Root  | Format, lint, type-check, build, and native tests across all packages (no VMs).                                                   |
| `vp run -r fix`                                    | Root  | Apply formatter and linter autofixes.                                                                                             |
| `vp run @totto2727/caseyard-go#build:guest-driver` | Root  | Build static Linux `amd64` and `aarch64` guest drivers into `go/target/`.                                                         |
| `vp run e2e`                                       | Root  | Build guest drivers + `caseyard-host-driver-unkernel` and run `unkernel/` plus all 4 language E2E suites sequentially (uncached). |

Per-package selection (standalone E2E runs require Nix, `caseyard-host-driver-unkernel`, and `go/target/caseyard-guest-driver-linux-{amd64,aarch64}`):

| Directory     | Native tests                                                                              | E2E tests (`unkernel-rs`)                                                |
| ------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `go/`         | `go test -race ./...`                                                                     | `go test -race -tags=e2e ./e2e`                                          |
| `haskell/`    | `just test`                                                                               | `just e2e`                                                               |
| `typescript/` | `vp test run --project native --project native-host` (built exports: `--project package`) | `vp test run --project e2e`                                              |
| `rust/`       | `cargo test --locked --all-features`                                                      | `cargo test --locked --all-features --test e2e -- --ignored --nocapture` |
| `unkernel/`   | `cargo test --locked --all-features`                                                      | `just e2e`                                                               |

## Validation

- Keep `check`/`fix`/`build`/`test` cached via Vite+ automatic input tracking; exclude `rust/target/`, `unkernel/target/`, and `haskell/dist-newstyle/` from inputs and disable caching for `e2e` tasks.
- Keep `pnpm-workspace.yaml`'s `minimumReleaseAge: 1440` and `minimumReleaseAgeStrict: true` intact.
- Keep documentation examples under `.agents/skills/cli-e2e/references/example/` limited to test source and sibling Markdown files (no extra manifests or lockfiles).
- Each language's E2E suite must verify the public contract against the pinned `totto2727-org/unkernel-nixos` `v0.2.1` (`nixos-kw-init-slim`) guest: non-root `user`, file transfers, nonzero exits, separate streams, physical paths, snapshots, terminal sessions, clone isolation, cleanup, and cache reuse.

## Architecture and protocol constraints

- Follow the shared public contract without adding a library-specific runner, case registry, fixed concurrency gate, or mutable host-daemon escape hatch.
- Register ownership and cleanup immediately (including partial startup failures) and give each VM cleanup a fresh 30-second budget.
- Never mix host-daemon diagnostics into guest command stderr or fabricate an exit code on signal termination.
- Static guest driver (`CGO_ENABLED=0` Linux `amd64`/`arm64`): never embed binaries, auto-download executables, or require an interpreter in the target image. Keep generated binaries out of commits and packages.
- Formal contracts live in [docs/specs/unkernel-backend.fsl](./docs/specs/unkernel-backend.fsl), [specs/driver-protocol.fsl](./specs/driver-protocol.fsl), and [specs/pty-session.fsl](./specs/pty-session.fsl) (prose wire details in [fixtures/pty/protocol.md](./fixtures/pty/protocol.md)).

## Language-specific notes

### Go

Module `github.com/totto2727-org/e2e/go`; run with `-race`, wrap errors with `%w`, and use `just ci` / `just e2e` in `go/`.

### Haskell

Edit `haskell/hpack.yaml` (named `hpack.yaml` so pnpm ignores it) and run `just generate` in `haskell/` to update `caseyard.cabal`; commit both manifests. Do not weaken dependency bounds or add `allow-newer`.

### TypeScript

Effect v4 library with `@effect/vitest` as a devDependency only; keep static `native`, `native-host`, `package`, and `e2e` Vitest projects (`native` default). Root type-aware lint excludes consumer example snippets.

### Rust

`just ci` in `rust/` runs rustfmt, Clippy (`-D warnings`), tests, and rustdoc; keep `--locked`, MSRV 1.88, forbidden unsafe, denied `unwrap`/`expect`, and ignored `e2e` tests. `unkernel/` is a separate non-published crate (`rust-version = "1.95"`, required by `unkernel-rs 0.12.0`).

## Publishing

`.github/workflows/publish.yml` publishes `@totto2727/caseyard` (npm trusted publishing) and `caseyard` (crates.io via `CARGO_REGISTRY_TOKEN`) on pushes to `main`. Keep MIT license texts in published artifacts and do not run the publish workflow during validation.
