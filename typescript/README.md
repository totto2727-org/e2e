# Caseyard for TypeScript

`@totto2727/caseyard` provides framework-independent scoped container environments on [Testcontainers for Node.js](https://node.testcontainers.org/).
See [README.md](../README.md) for shared prerequisites, values, operations, snapshots, and terminal contracts.

## Setup

Requires Node.js 24+, a Linux-container Docker Engine ([Docker support](#docker-support)), and your test framework (e.g. Vitest).

```json
{
  "devDependencies": {
    "@totto2727/caseyard": "^0.1.0"
  }
}
```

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

Await all environment operations before the callback returns and forward `context.signal` for cancellation. Allow ≥125s test timeout (60s operation budget + 30s cleanup budget + headroom).

## Values and operations

`withEnvironment<T>(image: string, action: (env: Environment) => Promise<T>, signal?: AbortSignal): Promise<T>`

| API                  | TypeScript contract                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Command` / `Result` | `Command { args, workingDir?, env? }`; `Result { exitCode, stdout, stderr }`; `PartialResult { stdout, stderr, exitCode?: never }`.                       |
| `Environment`        | `readonly signal: AbortSignal`, `run(cmd)`, `writeFile(path, bytes)`, `readFile(path)`, `pathKind(path)`, `readSymlink(path)` (no Docker client exposed). |
| `PathKind`           | `'missing' \| 'file' \| 'directory' \| 'symlink' \| 'other'`.                                                                                             |
| Decoding notes       | `env` entries require `NAME=value` (last duplicate wins). `stdout`/`stderr`/`readSymlink` are decoded strings (use snapshots for exact arbitrary bytes).  |

## Filesystem snapshots

See [shared snapshots](../README.md#file-state-snapshots), [driver setup](../README.md#static-driver-for-snapshots-and-terminals), and [docker.test.ts](./test/docker.test.ts#L173).

- `installDriver(environment: Environment, executable: Uint8Array): Promise<void>`: installs once per environment; rejects empty bytes and concurrent/duplicate installs (failed installs can be retried).
- `environment.snapshot(paths: readonly string[]): Promise<FilesystemSnapshot>`: sorts and deduplicates paths (empty input returns empty snapshot). Returns `{ entries: readonly { path, state }[] }` with `FileState` variants `{ kind: 'missing' } | { kind: 'file', bytes: Buffer } | { kind: 'directory' } | { kind: 'symlink', target: Buffer }` (defensive copies).
- Compare with `expect(...).toEqual(...)` or Vitest's `toMatchSnapshot()`.

## Terminal sessions

See [shared terminal sessions](../README.md#terminal-sessions) and [docker.test.ts](./test/docker.test.ts#L284).

| API               | TypeScript contract                                                                                                                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `withTerminal<T>` | `(env, cmd, options: TerminalOptions, action: (t: TerminalSession) => Promise<T>) => Promise<T>` — closes with a fresh 30s budget and invalidates handle on exit.                                        |
| `TerminalOptions` | `rows?`, `columns?`, `timeout?` (seconds), `input?: Uint8Array` (omitted fields use shared defaults).                                                                                                    |
| `TerminalSession` | `observe()`, `expect(ch, bytes, timeout?)`, `send(bytes)`, `resize(rows, cols)`, `signal(name)`, `wait(timeout?)` → `Promise<TerminalObservation>`.                                                      |
| Supporting types  | `TerminalChannel` (`'stdout' \| 'terminal'`), `TerminalSignal` (`'SIGINT' \| 'SIGTERM' \| 'SIGHUP' \| 'SIGQUIT' \| 'SIGKILL' \| 'SIGUSR1' \| 'SIGUSR2'`), `TerminalStatus`, `TerminalError.observation`. |

## Errors, deadlines, and cleanup

- Invalid inputs throw `TypeError`. Command failures throw `ExecutionError` (with `cause` and empty `partialResult`; Testcontainers does not expose partial exec output). Docker failures throw `DockerError`; timeouts throw `DeadlineError`. Combined callback + cleanup failures throw `AggregateError`.
- Fixed 60s operation budget + fresh 30s cleanup waiting budget (`stop({ timeout: 0, remove: true, removeVolumes: true })`). Testcontainers does not cancel in-flight startup/exec/copy calls; partial startup failures rely on Ryuk (do not disable the resource reaper).

## Docker support

- Runtime discovery, `DOCKER_HOST`, and TLS follow [Testcontainers Node.js configuration](https://node.testcontainers.org/configuration/).
- Uses `PullPolicy.neverPull()` so application images are never pulled (Ryuk may still be pulled). Outputs and files are buffered in memory.

## Development

See [AGENTS.md](../AGENTS.md).
