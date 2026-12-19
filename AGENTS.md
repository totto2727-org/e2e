# Caseyard

Maintainer guidance for the four Caseyard CLI E2E libraries (Go, Haskell, TypeScript, Rust) and the static Linux driver (`go/cmd/caseyard-driver`, `go/internal/driver`).
Consumer setup and public contracts live in [README.md](./README.md) and each language's `README.md`.

## Setup and commands

Enter `nix develop` (or `nix develop .#go|.haskell|.typescript|.rust`) from the repository root, then install locked JS dependencies once with `vp install --frozen-lockfile`.

| Command                                      | Scope | Purpose                                                                                                                                       |
| -------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `vp run -r ci`                               | Root  | Format, lint, type-check, build, and native tests across all 4 languages (no Docker).                                                         |
| `vp run -r fix`                              | Root  | Apply formatter and linter autofixes.                                                                                                         |
| `vp run @totto2727/caseyard-go#build:driver` | Root  | Build static Linux `amd64` and `arm64` drivers into `go/target/`.                                                                             |
| `vp run e2e`                                 | Root  | Build drivers + `fixtures/cli` images (`e2e-example:local`, `e2e-example-nonroot:local`) and run all 4 Docker suites sequentially (uncached). |

Per-language selection (standalone Docker runs require prebuilt fixture images and `go/target/driver-linux-{amd64,arm64}`):

| Directory     | Native tests                                                        | Docker tests                                                             |
| ------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `go/`         | `go test -race ./...`                                               | `go test -race -tags=e2e ./e2e`                                          |
| `haskell/`    | `just test`                                                         | `just e2e`                                                               |
| `typescript/` | `vp test run --project native` (built exports: `--project package`) | `vp test run --project docker`                                           |
| `rust/`       | `cargo test --locked --all-features`                                | `cargo test --locked --all-features --test e2e -- --ignored --nocapture` |

## Validation

- Keep `fixtures/cli/Dockerfile` free of Python and Go so acceptance tests verify post-start static driver transfer.
- Keep `check`/`fix`/`build`/`test` cached via Vite+ automatic input tracking; exclude `rust/target/` and `haskell/dist-newstyle/` from inputs and disable caching for Docker tasks.
- Keep `pnpm-workspace.yaml`'s `minimumReleaseAge: 1440` and `minimumReleaseAgeStrict: true` intact.
- Keep documentation examples under `.agents/skills/cli-e2e/references/example/` limited to test source and sibling Markdown files (no extra manifests or lockfiles).

## Architecture and protocol constraints

- Follow the shared public contract without adding a library-specific runner, case registry, fixed concurrency gate, or mutable Docker-client escape hatch.
- Register ownership and cleanup immediately (including partial creation failures), verify ownership before removing an immutable container ID, and give each resource a fresh 30-second cleanup budget.
- Never infer application exit status from host `docker exec` status or mix infrastructure diagnostics into child stderr.
- Static driver (`CGO_ENABLED=0` Linux `amd64`/`arm64`): never embed binaries, auto-download executables, or require an interpreter in the target image. Keep generated binaries out of commits and packages.
- Formal wire and terminal session contracts live in [specs/driver-protocol.fsl](./specs/driver-protocol.fsl) and [specs/pty-session.fsl](./specs/pty-session.fsl) (prose wire details in [fixtures/pty/protocol.md](./fixtures/pty/protocol.md)).

## Language-specific notes

- **Go** (`github.com/totto2727-org/e2e/go`): run with `-race`, wrap errors with `%w`, and use `just ci` / `just e2e` in `go/`.
- **Haskell**: edit `haskell/hpack.yaml` (named `hpack.yaml` so pnpm ignores it) and run `just generate` in `haskell/` to update `caseyard.cabal`; commit both manifests. Do not weaken dependency bounds or add `allow-newer`.
- **TypeScript**: keep `vitest` as a devDependency only; keep static `native`, `package`, and `docker` Vitest projects (`native` default).
- **Rust**: keep Rust 1.88 MSRV, locked dependencies, forbidden `unsafe`, denied `unwrap`/`expect`, and Docker tests `#[ignore]` by default.

## Publishing

`.github/workflows/publish.yml` publishes `@totto2727/caseyard` (npm trusted publishing) and `caseyard` (crates.io via `CARGO_REGISTRY_TOKEN`) on pushes to `main`. Do not run it during local validation.
