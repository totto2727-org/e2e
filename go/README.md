# Caseyard for Go

Write CLI E2E tests with Go's `testing` package and a container per test.
See [README.md](../README.md) for shared prerequisites, values, snapshots, and terminal contracts.

## Setup

Requires Go 1.25+, a Docker daemon accessible via Testcontainers configuration, and a prebuilt local application image.

```sh
go get github.com/totto2727-org/e2e/go@e35bebf3c83f8a2a7df1fbc626a337543eda80d1
```

Testcontainers may pull its resource-reaper image; Caseyard never builds, pulls, or removes your application image.

## Usage

```go
package cli_test

import (
	"testing"

	"github.com/totto2727-org/e2e/go/cli"
)

func TestVersion(t *testing.T) {
	t.Parallel()
	environment := cli.NewEnvironment(t, "my-cli-e2e:local")
	result, err := environment.Run(cli.Command{Args: []string{"my-cli", "--version"}})
	if err != nil {
		t.Fatal(err)
	}
	want := cli.Result{ExitCode: 0, Stdout: "my-cli version 1.0.0\n", Stderr: ""}
	if result != want {
		t.Fatalf("result=%#v want=%#v", result, want)
	}
}
```

More examples: [multiple_scenarios_test.go](../.agents/skills/cli-e2e/references/example/multiple_scenarios_test.go).

## API

### Environment, commands, and files

Call `cli.NewEnvironment(t, image)` after `t.Parallel()` (when parallel). Setup failures fail `t`; `t.Cleanup` removes the container and image lease (each with a fresh 30s budget) and reports cleanup errors via `t.Error`.

| API                        | Signature / Notes                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.NewEnvironment`       | `(t *testing.T, image string) *cli.Environment`                                                                                                                   |
| `Command` / `Result`       | `Command{Args []string, WorkingDir string, Env []string}`; `Result{ExitCode int, Stdout, Stderr string}` (raw bytes without UTF-8 validation; compare with `==`). |
| `Run`                      | `(cli.Command) (cli.Result, error)` — nonzero exit is not an error; ignore `ExitCode` when `err != nil`.                                                          |
| `WriteFile` / `ReadFile`   | `WriteFile(path string, content []byte) error`; `ReadFile(path string) ([]byte, error)`                                                                           |
| `PathKind` / `ReadSymlink` | `PathKind(path string) (cli.PathKind, error)`; `ReadSymlink(path string) (string, error)` (no driver required).                                                   |

## State and terminal driver setup

See [docs/driver.md](../docs/driver.md) and [shared driver setup](../README.md#static-driver-for-snapshots-and-terminals).

- `environment.InstallDriver(binary []byte) error`: installs once per environment, rejecting empty bytes and replacement after success (failed installs can be retried).

## Filesystem snapshots

See [shared snapshots](../README.md#file-state-snapshots) and [snapshot_test.go](./e2e/snapshot_test.go) ([details](./e2e/snapshot_test.md)).

- `environment.Snapshot(paths []string) (cli.FilesystemSnapshot, error)`: requires a nonempty list of unique, nonempty, NUL-free paths; rejects `other` path kinds.
- `snapshot.Entries() []cli.SnapshotEntry`: fresh sorted slice of comparable `{Path, Kind, Content, Target}` values (`slices.Equal`).

## Terminal sessions

See [shared terminal sessions](../README.md#terminal-sessions) and [terminal_test.go](./e2e/terminal_test.go) ([details](./e2e/terminal_test.md)).

| API                        | Go contract                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment.WithTerminal` | `(cmd cli.Command, opts cli.TerminalOptions, use func(*cli.Terminal) error) error` — closes on return, error, or panic.                                                                                 |
| `cli.TerminalOptions`      | `Rows, Columns int`, `Timeout time.Duration` (zero values use shared defaults), `Input []byte` (`nil` = PTY stdin, non-nil = pipe).                                                                     |
| `*cli.Terminal` methods    | `Observe()`, `Expect(ch, data, timeout)`, `SendInput(data)`, `Resize(rows, cols)`, `Signal(name)`, `Wait(timeout)` → `(cli.TerminalObservation, error)`; idempotent `Close() error` (fresh 30s budget). |
| Channels / Status / Errors | `cli.TerminalStdout`, `cli.TerminalOutput`; `TerminalStatus{Kind, ExitCode, Signal}`; `*cli.TerminalError` retains `Observation`.                                                                       |

## Go-specific limits

- Transport or cancellation errors retain partial `Stdout`/`Stderr` (`errors.Is` matches `context.Canceled` / `context.DeadlineExceeded`); return promptly on deadline errors so container cleanup stops lingering processes.
- Remote TLS dialing follows Testcontainers' configured dialer; the Moby stream decoder may accept EOF inside an incomplete frame.

## Development

See [AGENTS.md](../AGENTS.md).

## License

See [MIT](../README.md#license).
