# Caseyard for Go

Write CLI E2E tests with Go's `testing` package and a freshly cloned NixOS EROFS + `unkernel-rs` guest per test.
See the [shared contract](../README.md) for command, file, path, snapshot, and terminal semantics.

## Setup

| Requirement | Value                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| Go          | 1.25 or newer                                                                           |
| Backend     | Nix and `caseyard-host-driver-unkernel` on `PATH` (or via `UnkernelOptions.HostBinary`) |

## Usage

```go
package cli_test

import (
	"testing"

	"github.com/totto2727-org/e2e/go/cli"
)

func TestUser(t *testing.T) {
	t.Parallel()
	env := cli.NewEnvironment(t, cli.UnkernelOptions{})
	result, err := env.Run(cli.Command{Args: []string{"id", "-un"}})
	if err != nil {
		t.Fatal(err)
	}
	want := cli.Result{ExitCode: 0, Stdout: "user\n", Stderr: ""}
	if result != want {
		t.Fatalf("result=%#v want=%#v", result, want)
	}
}
```

## API

| API                                                             | Behavior                                                                                                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.NewEnvironment(t, cli.UnkernelOptions{}) *cli.Environment` | Clones a fresh guest from the cached `.ukram` snapshot (defaulting to pinned `totto2727-org/unkernel-nixos` `v0.2.1` `nixos-kw-init-slim`) and registers `t.Cleanup`. |
| `cli.PrepareImage(ctx, cli.UnkernelOptions{})`                  | Builds or reuses the hash-cached EROFS image and `.ukram` RAM snapshot.                                                                                               |
| `*cli.Environment`                                              | Provides `Run`, `WriteFile`, `ReadFile`, `PathKind`, `ReadSymlink`, `InstallDriver`, `Snapshot`, and `WithTerminal`.                                                  |

## Development

See [Go maintenance](../AGENTS.md#go).

## License

See the [MIT license](../README.md#license).
