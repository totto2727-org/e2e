# Install the snapshot and terminal driver

For test authors who need [snapshots or terminal sessions](../README.md#file-state-snapshots).
Command and file APIs do not need this driver.

## Requirements

| Location          | Requirement                                                                  |
| ----------------- | ---------------------------------------------------------------------------- |
| Build host        | Go and a trusted Caseyard checkout at the SDK revision                       |
| Guest image       | Linux amd64 or arm64, `mktemp`, and a writable `/tmp` that permits execution |
| Terminal sessions | `/dev/ptmx` and `/dev/pts` in the guest                                      |

The guest image needs neither Go nor Python.
The SDK does not embed or download an executable.

## Build

From the Caseyard checkout, build both Linux architectures:

```sh
cd go
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o "target/caseyard-guest-driver-linux-amd64" ./cmd/caseyard-guest-driver
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags='-s -w' -o "target/caseyard-guest-driver-linux-aarch64" ./cmd/caseyard-guest-driver
```

> [!IMPORTANT]
> Select the **guest** architecture, matching the NixOS EROFS image architecture.
> Use only trusted driver bytes from the matching SDK revision.
> An incompatible driver fails without an automatic fallback.

## Install in each test scope

Read the matching executable on the host, then pass its bytes to the language's install operation after environment creation.

| Language   | Installation API                                                                     |
| ---------- | ------------------------------------------------------------------------------------ |
| Go         | [`environment.InstallDriver(bytes)`](../go/README.md#api)                            |
| Haskell    | [`installDriver environment bytes`](../haskell/README.md#values-and-operations)      |
| TypeScript | [`installDriver(environment, bytes)`](../typescript/README.md#values-and-operations) |
| Rust       | [`env.install_driver(&bytes).await`](../rust/README.md#public-api)                   |

Installation places an executable in a private directory, including in non-root guests.
The guest VM owns its lifetime.
Do not keep driver or terminal handles beyond their scope.
