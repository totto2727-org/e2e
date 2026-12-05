# Caseyard for TypeScript

`@totto2727/caseyard` provides scoped container environments for TypeScript users writing CLI tests.
It uses [Testcontainers for Node.js](https://node.testcontainers.org/) and implements the [shared contract](../README.md) without a test-framework dependency.

## Setup

| Requirement                    | Consumer setup                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------- |
| Runtime                        | Node.js 24 or newer.                                                                                |
| Container image and Engine     | [Shared prerequisites](../README.md#prerequisites-and-setup) and [Docker support](#docker-support). |
| Test framework for the example | Vitest in your test dependencies.                                                                   |

Add the dependency to your `package.json` and install it with your package manager:

```json
{
  "devDependencies": {
    "@totto2727/caseyard": "^0.1.0"
  }
}
```

The package exports ESM JavaScript and TypeScript declarations.
Consumers do not build this repository.

## Usage

```ts
import { withEnvironment } from '@totto2727/caseyard'
import { test } from 'vitest'

test.concurrent('greeting', async (context) => {
  await withEnvironment(
    'my-application:local',
    async (environment) => {
      context
        .expect(
          await environment.run({ args: ['my-application', 'hello'], workingDir: '/workspace', env: ['MODE=test'] }),
        )
        .toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '' })
    },
    context.signal,
  )
}, 125_000)
```

Use ordinary Vitest test names and assertions.
Vitest controls scheduling, concurrency, and timeouts.
There is no `/vitest` adapter.

> [!IMPORTANT]
> Await all environment operations before the callback returns.
> Forward `context.signal` to stop waiting for library operations when Vitest cancels the test.
> The library cannot terminate caller code that ignores cancellation or blocks the JavaScript event loop.

## Experimental unkernel backend

Use [unkernel](https://github.com/pithings/unkernel) to run an arm64 Linux guest without Docker or a browser.
Install the optional SDK in the test project:

```sh
npm install --save-dev unkernel@0.3.0-261202-b033dc7
```

```ts
import { withUnkernelEnvironment } from '@totto2727/caseyard/unkernel'
import { expect, test } from 'vitest'

test('greeting without Docker', async ({ signal }) => {
  await withUnkernelEnvironment(
    async (environment) => {
      const result = await environment.run({ args: ['printf', '%s\n', 'hello'] })
      expect(result).toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '' })
    },
    { signal },
  )
})
```

Each scope gets a fresh worker and a disposable filesystem. Commands run as root inside the guest.
The default guest uses bundled BusyBox. To use an unkernel-compatible local distro image, pass `{ distro: '/path/to/alpine.erofs' }` as the second argument.
Caseyard does not fetch images, mount host files, or connect the guest to the host network.
This backend does not accept Docker or OCI images, and it does not provide a hardened sandbox for untrusted programs.
To test your own static Linux arm64 executable, copy it with `writeFile` and set its executable bit with `run({ args: ['chmod', '+x', path] })`.

Use the same `Environment` methods and assertions as with Docker. For snapshots and terminals, install the Linux **arm64** driver, regardless of the host architecture.
The guest needs `tar` for file transfers. The SDK buffers up to 64 MiB per output stream, including the tar archive for file reads.
The scope has a 60-second execution budget and a fresh 30-second cleanup budget. A signal that terminates a guest command without an exit code produces `ExecutionError`.

## Experimental Timmy backend

Use [Timmy v0.1.3](https://github.com/adrianliechti/timmy/releases/tag/v0.1.3) to test Linux OCI images without a Docker daemon or socket. Install the Timmy CLI separately and put it on `PATH`. Use `timmy build` or `timmy image load` to prepare your image in Timmy's local store. Caseyard uses that store, not Docker's. Pass `pull: 'missing'` to let Timmy fetch an image that is not local.

Build the [Caseyard driver](../docs/driver.md) from the same Caseyard revision as the TypeScript package. Use the driver for the image architecture and supply its executable path. The following example assumes you have built a `linux/arm64` image named `my-application:local` with Timmy.

```ts
import { withTimmyEnvironment } from '@totto2727/caseyard/timmy'
import { test } from 'vitest'

test('greeting with Timmy', async ({ expect, signal }) => {
  await withTimmyEnvironment(
    'my-application:local',
    async (environment) => {
      expect(await environment.run({ args: ['my-application', 'hello'] })).toEqual({
        exitCode: 0,
        stdout: 'hello\n',
        stderr: '',
      })
    },
    { platform: 'linux/arm64', driverPath: './target/driver-linux-arm64', signal },
  )
})
```

Pass `platform: 'linux/amd64'` and an amd64 driver for amd64 images. Use `executable` if Timmy is not on `PATH`.
Each scope starts one Timmy process and one guest. The driver replaces the image's entrypoint and command, but runs with the image's user, environment, and working directory. Start applications explicitly from your test. The driver is already available for snapshots and terminals. Do not call `installDriver` for this backend.

No host service remains after the scope. The only host file mounted by Caseyard is the read-only driver. The 60-second execution budget includes startup, and cleanup has a fresh 30-second budget. Cancellation ends the entire guest and may lose buffered output. Use the Docker backend if your test requires the original image entrypoint, Docker networks, or a Docker-compatible API. Use trusted images and binaries. This backend is not a hardened sandbox.

Each file transfer and each command output stream is limited to 16 MiB.

To run the acceptance suite from the repository, use `vp run @totto2727/caseyard#e2e:timmy`. Set `CASEYARD_TIMMY` to use a CLI outside `PATH`. Set `CASEYARD_TIMMY_ARCH=amd64` or `arm64` to test a guest architecture different from the host.

## Values and operations

See the [shared values](../README.md#shared-values) for command validation and output rules.
The [shared operations](../README.md#shared-operations) define comparisons, file modes, parent-directory requirements, and symbolic-link behavior.

```ts
declare function withEnvironment<T>(
  image: string,
  action: (environment: Environment) => Promise<T>,
  signal?: AbortSignal,
): Promise<T>
```

The promise returns the callback value after cleanup succeeds.

| Exported type   | Fields                                                                      |
| --------------- | --------------------------------------------------------------------------- |
| `Command`       | `args: readonly string[]`, `workingDir?: string`, `env?: readonly string[]` |
| `Result`        | `exitCode: number`, `stdout: string`, `stderr: string`                      |
| `PartialResult` | `stdout: string`, `stderr: string`, `exitCode?: never`                      |

| `Environment` member                         | Type                |
| -------------------------------------------- | ------------------- |
| `readonly signal`                            | `AbortSignal`       |
| `run(command: Command)`                      | `Promise<Result>`   |
| `writeFile(path: string, bytes: Uint8Array)` | `Promise<void>`     |
| `readFile(path: string)`                     | `Promise<Buffer>`   |
| `pathKind(path: string)`                     | `Promise<PathKind>` |
| `readSymlink(path: string)`                  | `Promise<string>`   |

`PathKind` is `'missing' | 'file' | 'directory' | 'symlink' | 'other'` and never follows a link to classify its target.
`readSymlink` returns the literal decoded target without the command's final newline.
It preserves newlines in the target, but exact arbitrary target bytes require a snapshot.
Use your framework's matchers on returned observations, for example `context.expect(await environment.readFile(path)).toEqual(bytes)`.

Environment entries must use `NAME=value` with a nonempty name.
Empty values and values that contain `=` are preserved, and the last entry for a duplicate name wins.

Testcontainers supplies separately decoded stdout and stderr, including trailing newlines.
Its string decoding does not guarantee strict UTF-8 validation or preservation across split multibyte sequences.
`Environment` exposes no Docker client.

## Filesystem snapshots

See the [shared snapshot contract](../README.md#file-state-snapshots), [driver setup](../README.md#static-driver-for-snapshots-and-terminals), and the [snapshot example](./test/docker.test.ts#L173).
Functions and types below are exported from `@totto2727/caseyard`.

| API or value                                                                     | TypeScript contract                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installDriver(environment: Environment, executable: Uint8Array): Promise<void>` | Installs once per environment. Rejects empty bytes and concurrent or replacement installations. Failed installations can be retried. Required for nonempty snapshots and terminals, not command or file operations. |
| `environment.snapshot(paths: readonly string[]): Promise<FilesystemSnapshot>`    | Sorts paths and captures duplicates once. Empty input returns an empty snapshot.                                                                                                                                    |
| `FilesystemSnapshot`                                                             | Plain `{ entries: readonly SnapshotEntry[] }` observation. File and link-target buffers are defensive copies on every read.                                                                                         |
| `SnapshotEntry`                                                                  | `{ path: string, state: FileState }`.                                                                                                                                                                               |
| `FileState`                                                                      | `{ kind: 'missing' }`, `{ kind: 'file', bytes: Buffer }`, `{ kind: 'directory' }`, or `{ kind: 'symlink', target: Buffer }`.                                                                                        |

Compare observations with `context.expect(await environment.snapshot(paths)).toEqual(before)`.
Use `context.expect(await environment.snapshot(paths)).toMatchSnapshot()` for a reviewed, saved Vitest baseline, including exact bytes and literal link targets.
Vitest owns baseline creation, comparison, and explicit updates with `vitest -u`.
The library never stores or updates baselines.

## Terminal sessions

See the [shared terminal contract](../README.md#terminal-sessions) and the [terminal example](./test/docker.test.ts#L284).
`withTerminal` and the types below are exported from `@totto2727/caseyard`.
Session methods belong to `TerminalSession`.

| API or value                                                                                                                                           | TypeScript contract                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withTerminal<T>(environment: Environment, command: Command, options: TerminalOptions, action: (terminal: TerminalSession) => Promise<T>): Promise<T>` | Returns the callback value after cleanup. Await all session operations before the callback returns.                                                                                                                                                                               |
| `TerminalOptions`                                                                                                                                      | `rows?: number`, `columns?: number`, `timeout?: number` (seconds), `input?: Uint8Array`. Omitted fields select shared defaults.                                                                                                                                                   |
| `observe()`                                                                                                                                            | `Promise<TerminalObservation>`, as for all session methods below.                                                                                                                                                                                                                 |
| `expect(channel: TerminalChannel, bytes: Uint8Array, timeout?: number)`                                                                                | Matches output. Timeout in seconds.                                                                                                                                                                                                                                               |
| `send(bytes: Uint8Array)`                                                                                                                              | Sends terminal input.                                                                                                                                                                                                                                                             |
| `resize(rows: number, columns: number)`                                                                                                                | Sets terminal geometry.                                                                                                                                                                                                                                                           |
| `signal(name: TerminalSignal)`                                                                                                                         | Sends a supported signal.                                                                                                                                                                                                                                                         |
| `wait(timeout?: number)`                                                                                                                               | Waits for exit and drained output. Timeout in seconds.                                                                                                                                                                                                                            |
| `TerminalChannel`                                                                                                                                      | `'stdout'` or `'terminal'`.                                                                                                                                                                                                                                                       |
| `TerminalSignal`                                                                                                                                       | `'SIGINT'`, `'SIGTERM'`, `'SIGHUP'`, `'SIGQUIT'`, `'SIGKILL'`, `'SIGUSR1'`, or `'SIGUSR2'`.                                                                                                                                                                                       |
| `TerminalObservation`                                                                                                                                  | `stdout`, `terminal`, `unreadInput`: `Buffer`. `status`: `TerminalStatus`. `initialTermios`, `currentTermios`: terminal settings. `termiosRestored`: `boolean`.                                                                                                                   |
| `TerminalStatus`                                                                                                                                       | `{ kind: 'running' }`, `{ kind: 'exited', code: number }`, or `{ kind: 'signaled', signal: number }`.                                                                                                                                                                             |
| `TerminalError.observation`                                                                                                                            | Captured output on expected-byte timeout or premature exit, when supplied by the driver.                                                                                                                                                                                          |
| Scope cleanup                                                                                                                                          | Invalidates the handle on success or failure. Uses a fresh 30-second waiting budget independent of the environment operation budget. Callback and cleanup failures produce an `AggregateError`. After environment cancellation, container teardown is the final process boundary. |

## Errors, deadlines and cleanup

| Condition                                                                                                         | Rejection or cause                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Invalid command strings, empty argv or executable, invalid image, empty file path, or malformed environment entry | `TypeError`. NUL is invalid in command strings, image names, and file paths.             |
| Command execution failure                                                                                         | `ExecutionError` with empty `partialResult` streams and a `cause`, but no exit code.     |
| Docker failure                                                                                                    | `DockerError`, with optional `statusCode`. Daemon diagnostics do not enter child stderr. |
| Operation deadline                                                                                                | `DeadlineError`.                                                                         |
| Callback rejection                                                                                                | The original value, including a non-Error value, unless cleanup also fails.              |
| Callback returns after cancellation                                                                               | The cancellation reason.                                                                 |
| Multiple operation or cleanup failures                                                                            | `AggregateError` containing the failures.                                                |
| Cleanup failure alone                                                                                             | The cleanup error.                                                                       |

An `ExecutionError` cause can be a `DockerError`, `DeadlineError`, or cancellation reason.
A `DockerError` retains the underlying Testcontainers error as its `cause`.
Testcontainers does not expose partial output when exec fails.
The library rejects missing or negative exit codes, but Testcontainers does not verify `Running: false` after output closes.

| Budget or boundary  | TypeScript behavior                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operation           | Fixed 60-second budget from helper invocation, including startup. Vitest scheduling is outside this budget.                                       |
| Cleanup             | Fresh 30-second waiting budget for `stop({ timeout: 0, remove: true, removeVolumes: true })`. Underlying requests can continue after this budget. |
| Vitest timeout      | Allow for operation and cleanup, for example `125_000` milliseconds as above.                                                                     |
| Cancellation        | Rejects pending operation waits and signals caller code. Testcontainers does not expose cancellation of startup, exec, or copy requests.          |
| Callback completion | Closes `environment.signal`, then attempts to stop and remove the case container.                                                                 |

See [shared lifecycle and cleanup limits](../README.md#lifecycle-deadlines-and-cancellation) for the common lifecycle.
Containers that finish startup after cancellation receive a cleanup attempt when startup resolves.
Cleanup failure at that point is logged through Testcontainers because the caller's promise has already settled.
Partial startup failures rely on Testcontainers' resource reaper, not immediate scope cleanup.
Do not disable the resource reaper when you need this recovery.
Application images are not removed, but there is no image lease against external pruning.

## Docker support

| Setting or capability | Support                                                                                                                                                                                                                                                           |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime configuration | Testcontainers handles runtime discovery, `DOCKER_HOST`, and TLS settings. See its [configuration](https://node.testcontainers.org/configuration/) and [supported runtimes](https://node.testcontainers.org/supported-container-runtimes/). Use Linux containers. |
| Application image     | Must exist locally. `PullPolicy.neverPull()` prevents application-image downloads.                                                                                                                                                                                |
| Resource reaper       | Testcontainers manages Ryuk and its helper image, which can require a download and access to the Docker socket.                                                                                                                                                   |
| File transfer         | `copyContentToContainer` writes mode `0644`. `copyArchiveFromContainer` supplies the archive for byte-preserving reads.                                                                                                                                           |
| Data size             | Output and file contents are buffered in memory. Use small CLI test fixtures.                                                                                                                                                                                     |

## Development

See [TypeScript maintenance](../AGENTS.md#typescript) for repository maintenance.
