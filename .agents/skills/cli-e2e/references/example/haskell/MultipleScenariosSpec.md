# Haskell example CLI scenarios

Source: [MultipleScenariosSpec.hs](./MultipleScenariosSpec.hs)

## `prints greeting`

### Scope

Verify that the local CLI image prints the exact caller-visible greeting successfully.

### Commands under test

| Command path | Purpose             |
| ------------ | ------------------- |
| `echo`       | Print the greeting. |

### Arguments and options

| Argument or option | Purpose                                                 |
| ------------------ | ------------------------------------------------------- |
| `hello from e2e`   | Supply the greeting as one literal positional argument. |

### Preconditions and fixtures

- Nix and `caseyard-host-driver-unkernel` are available, using the default pinned `totto2727-org/unkernel-nixos` `v0.2.1` (`nixos-kw-init-slim`) guest image.
- The consumer test suite depends on the `caseyard` package and imports `Test.CLI.E2E`.
- The Hspec `it "prints greeting"` body calls `withEnvironment defaultUnkernelOptions`, cloning a fresh guest VM from the cached `.ukram` snapshot only when that example executes.

### Execution flow

1. Inside Hspec `it "prints greeting"`, call `withEnvironment defaultUnkernelOptions` with an inline callback containing the command and assertion.
2. Execute argv `["echo", "hello from e2e"]` through `run`, using the default `/home/user` working directory and no environment overrides.
3. Compare the actual result with Hspec `shouldReturn` and `Result 0 "hello from e2e\n" ""`.
4. `withEnvironment` closes this invocation's cloned VM and reaps the host process before returning or rethrowing the original example exception.

### Expected results

| Observation                    | Expected result                                                         |
| ------------------------------ | ----------------------------------------------------------------------- |
| Exit status                    | Exactly `0`                                                             |
| Standard output                | Exactly the ASCII bytes `hello from e2e\n`, including the final newline |
| Standard error                 | Exactly empty                                                           |
| Persisted state and filesystem | No file operations or state assertions are made.                        |

### Notes

- `OverloadedStrings` supplies the ASCII `ByteString` expectations, not synthetic command output.
- Hspec compares every result field exactly. The library propagates infrastructure failures.
- Hspec owns scheduling. This sample is sequential by default, and a consumer can use Hspec `parallel` and `--jobs N` for independent examples.
- Hspec `--match` selects actual execution and `--dry-run` performs no VM operations. There is no pre-run outcome aggregation.

## `returns expected failure`

### Scope

Verify that a nonzero application result is observable and can be asserted as the expected outcome.

### Commands under test

| Command path | Purpose                                          |
| ------------ | ------------------------------------------------ |
| `false`      | Produce the expected application failure status. |

### Arguments and options

| Argument or option | Purpose                                      |
| ------------------ | -------------------------------------------- |
| None               | `false` receives no additional argv entries. |

### Preconditions and fixtures

- Nix and `caseyard-host-driver-unkernel` are available, providing `false` in the default `nixos-kw-init-slim` guest image.
- The standard Hspec `it "returns expected failure"` calls `withEnvironment defaultUnkernelOptions` to clone its own fresh guest VM, isolated from the greeting test.

### Execution flow

1. Inside Hspec `it "returns expected failure"`, call `withEnvironment defaultUnkernelOptions` with an inline callback containing the command and assertion.
2. Execute argv `["false"]` through `run` with the default `/home/user` working directory and no environment overrides.
3. Compare the actual result with Hspec `shouldReturn` and `Result 1 "" ""`.
4. Finish cleanup before returning to Hspec, preserving the original callback exception if the example failed.

### Expected results

| Observation                    | Expected result                                  |
| ------------------------------ | ------------------------------------------------ |
| Exit status                    | Exactly `1`                                      |
| Standard output                | Exactly empty                                    |
| Standard error                 | Exactly empty                                    |
| Persisted state and filesystem | No file operations or state assertions are made. |

### Notes

- Application exit code `1` is a normal `Result`, not an infrastructure or transport error.
- The scoped helper owns cleanup for its cloned VM and host process. The sample does not independently inspect cleanup or VM identity.
- These expectations describe executable assertions, not a claim that `unkernel-rs` acceptance has already passed.
