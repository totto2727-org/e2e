# Caseyard for TypeScript

`@totto2727/caseyard` provides scoped NixOS EROFS + `unkernel-rs` guest environments for TypeScript CLI tests.
It implements the [shared contract](../README.md) without a test-framework dependency and defaults to pinned [`totto2727-org/unkernel-nixos`](https://github.com/totto2727-org/unkernel-nixos) `v0.2.1` (`nixos-kw-init-slim`), running as non-root `user` in `/home/user` with passwordless `sudo` and `nix`.

## Setup

| Requirement    | Consumer setup                                                                   |
| -------------- | -------------------------------------------------------------------------------- |
| Runtime        | Node.js 24 or newer.                                                             |
| Backend        | Nix and `caseyard-host-driver-unkernel` on `PATH` (or via `options.hostBinary`). |
| Test framework | Vitest (or any framework that awaits promises).                                  |

```json
{
  "devDependencies": {
    "@totto2727/caseyard": "^0.1.1"
  }
}
```

## Usage

```ts
import { closeHosts, withEnvironment } from '@totto2727/caseyard'
import { afterAll, expect, test } from 'vitest'

afterAll(async () => {
  await closeHosts()
})

test('greeting', async ({ signal }) => {
  await withEnvironment(
    async (env) => {
      const result = await env.run({ args: ['id', '-un'] })
      expect(result).toStrictEqual({ exitCode: 0, stderr: '', stdout: 'user\n' })
    },
    { signal },
  )
})
```

## Values and operations

| Export                                                              | Purpose                                                                                |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `withEnvironment(action, options?)`                                 | Clone a fresh guest VM from the cached `.ukram` snapshot and run `action`.             |
| `prepareImage(options?)`                                            | Build or reuse the hash-cached EROFS image and `.ukram` RAM snapshot.                  |
| `closeHosts()`                                                      | Shut down pooled `caseyard-host-driver-unkernel` host daemons started by this process. |
| `installDriver(env, bytes)`                                         | Stage the static Linux driver inside the guest for `env.snapshot` and `withTerminal`.  |
| `withTerminal(env, cmd, options, action)`                           | Run an interactive PTY terminal session via the installed static driver.               |
| `UnkernelError`, `DeadlineError`, `ExecutionError`, `TerminalError` | Typed infrastructure, deadline, execution, and terminal errors.                        |

`Environment` provides `signal`, `run(command)`, `writeFile(path, bytes)`, `readFile(path)`, `pathKind(path)`, `readSymlink(path)`, and `snapshot(paths)`.

## Development

See [TypeScript maintenance](../AGENTS.md#typescript).
