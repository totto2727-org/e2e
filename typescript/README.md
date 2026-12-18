# Caseyard for TypeScript

`@totto2727/caseyard` provides Effect v4 scoped NixOS EROFS + `unkernel-rs` guest environments designed for [`@effect/vitest`](https://effect.website/).
It implements the [shared contract](../README.md) and defaults to pinned [`totto2727-org/unkernel-nixos`](https://github.com/totto2727-org/unkernel-nixos) `v0.2.1` (`nixos-kw-init-slim`), running as non-root `user` in `/home/user` with passwordless `sudo` and `nix`.

## Setup

| Requirement    | Consumer setup                                                                   |
| -------------- | -------------------------------------------------------------------------------- |
| Runtime        | Node.js 24 or newer.                                                             |
| Backend        | Nix and `caseyard-host-driver-unkernel` on `PATH` (or via `options.hostBinary`). |
| Test framework | `@effect/vitest` (`effect ^4.1.5`).                                              |

```json
{
  "devDependencies": {
    "@effect/vitest": "^4.1.5",
    "@totto2727/caseyard": "^0.1.1",
    "effect": "^4.1.5"
  }
}
```

## Usage

```ts
import { expect, layer } from '@effect/vitest'
import { UnkernelHostLive, makeEnvironment } from '@totto2727/caseyard'
import { Effect } from 'effect'

layer(UnkernelHostLive, { excludeTestServices: true })('greeting', (it) => {
  it.effect('runs as non-root user', () =>
    Effect.gen(function* () {
      const env = yield* makeEnvironment()
      const result = yield* env.run({ args: ['id', '-un'] })
      expect(result).toStrictEqual({ exitCode: 0, stderr: '', stdout: 'user\n' })
    }),
  )
})
```

You can also provide a fresh `Environment` per test via `layer(environmentLayerLive(), { buildPerTest: true, excludeTestServices: true })` and `yield* Environment`.

## Values and operations

| Export                                                                                                                                     | Purpose                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `UnkernelHost`, `UnkernelHostLayer`, `UnkernelHostLive`                                                                                    | Effect `Context.Service` and Layers managing pooled `caseyard-host-driver-unkernel` host daemons.    |
| `Environment`, `environmentLayer(options?)`, `environmentLayerLive(options?)`                                                              | Effect `Context.Service` and scoped Layers providing a cloned guest VM.                              |
| `makeEnvironment(options?)`                                                                                                                | Acquire a fresh cloned guest VM bound to the enclosing `Scope` (e.g. `@effect/vitest` `it.effect`).  |
| `withEnvironment(action, options?)`                                                                                                        | Run an Effect callback inside an explicit sub-scope with a fresh cloned guest VM.                    |
| `prepareImage(options?)`                                                                                                                   | Build or reuse the hash-cached EROFS image and `.ukram` RAM snapshot.                                |
| `closeHosts`                                                                                                                               | Shut down pooled `caseyard-host-driver-unkernel` host daemons managed by the current `UnkernelHost`. |
| `installDriver(env, bytes)`                                                                                                                | Stage the static Linux guest driver inside the guest for `env.snapshot` and terminals.               |
| `makeTerminal(env, cmd, options?)`, `withTerminal(env, { command, options }, action)`                                                      | Run a scoped interactive PTY terminal session via the installed static guest driver.                 |
| `UnkernelError`, `ExecutionError`, `ValidationError`, `TerminalError`, `DriverInstallationError`, `DriverJsonError`, `DriverProtocolError` | Tagged Effect errors (`Data.TaggedError`).                                                           |

`EnvironmentService` provides `run(command)`, `writeFile(path, bytes)`, `readFile(path)`, `pathKind(path)`, `readSymlink(path)`, `installDriver(bytes)`, `snapshot(paths)`, `makeTerminal(command, options?)`, and `withTerminal(command, options, action)`.

## Development

See [TypeScript maintenance](../AGENTS.md#typescript).
