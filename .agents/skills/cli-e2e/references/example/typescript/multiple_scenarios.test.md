# TypeScript example CLI scenarios

Source: [multiple-scenarios.test.ts](./multiple-scenarios.test.ts)

## `prints greeting`

### Scope

Verify successful execution with an exact greeting, including its final newline.

### Commands under test

| Command path | Purpose             |
| ------------ | ------------------- |
| `echo`       | Print the greeting. |

### Arguments and options

| Argument or option | Purpose                                                  |
| ------------------ | -------------------------------------------------------- |
| `hello from e2e`   | Pass the complete greeting as one positional argv entry. |

### Preconditions and fixtures

- Nix and `caseyard-host-driver-unkernel` are available, using the default pinned `totto2727-org/unkernel-nixos` `v0.2.1` (`nixos-kw-init-slim`) guest image.
- An ordinary Vitest `test.concurrent('prints greeting', ...)` calls public `withEnvironment` from `@totto2727/caseyard` inside its callback, forwarding `{ signal }` and receiving its own freshly cloned guest VM.
- The published `@totto2727/caseyard` dependency supplies its public JavaScript and declaration exports through npm, without checkout paths or aliases.

### Execution flow

1. Inside the standard Vitest test callback, await `withEnvironment` with a command callback and `{ signal }`.
2. Return `environment.run` with literal argv `['echo', 'hello from e2e']`, no working-directory override, and no environment overrides.
3. Use the test context's `expect(result).toStrictEqual(...)` to compare all actual fields with `{ exitCode: 0, stderr: '', stdout: 'hello from e2e\n' }`.

### Expected results

| Observation                    | Expected result                                            |
| ------------------------------ | ---------------------------------------------------------- |
| Exit status                    | Exactly `0`                                                |
| Standard output                | Exactly `hello from e2e\n`, including the trailing newline |
| Standard error                 | Exactly empty                                              |
| Persisted state and filesystem | No file operations or state assertions are made.           |

### Notes

- Expected strings are assertion values, never replacements for `unkernel-rs` guest execution.
- Vitest controls concurrent scheduling, so source order is not a timing dependency.
- Set the consumer's E2E test timeout to allow setup and cleanup. A 125-second timeout covers the helper's 60-second operation budget and 30-second cleanup budget.
- Run the consumer project's E2E Vitest suite after integrating this source.
- This sample has no Vitest project selection or root task registration.

## `returns expected failure`

### Scope

Verify that an expected nonzero application status does not become a harness failure.

### Commands under test

| Command path | Purpose                                         |
| ------------ | ----------------------------------------------- |
| `false`      | Return the expected application failure status. |

### Arguments and options

| Argument or option | Purpose                                             |
| ------------------ | --------------------------------------------------- |
| None               | The executable receives no additional argv entries. |

### Preconditions and fixtures

- The default `nixos-kw-init-slim` guest provides `false`.
- `returns expected failure` receives a different freshly cloned guest VM from `prints greeting`.

### Execution flow

1. Inside the separate standard Vitest test callback, await `withEnvironment` with a command callback and `{ signal }`.
2. Return `environment.run` with literal argv `['false']`, retaining the default `/home/user` working directory and environment.
3. Use the test context's `expect(result).toStrictEqual(...)` to compare all actual fields with `{ exitCode: 1, stderr: '', stdout: '' }`.

### Expected results

| Observation                    | Expected result                                  |
| ------------------------------ | ------------------------------------------------ |
| Exit status                    | Exactly `1`                                      |
| Standard output                | Exactly empty                                    |
| Standard error                 | Exactly empty                                    |
| Persisted state and filesystem | No file operations or state assertions are made. |

### Notes

- Host, transport, and cancellation errors propagate rather than being treated as the expected exit code.
- The library owns VM cleanup and preserves cached artifacts. This sample makes no separate identity or cleanup assertions.
- These are executable expectations, not a record of completed `unkernel-rs` acceptance.
