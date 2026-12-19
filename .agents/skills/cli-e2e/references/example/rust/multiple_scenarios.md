# Rust example CLI scenarios

Source: [multiple_scenarios.rs](./multiple_scenarios.rs)

## `prints_greeting_scenario`

### Scope

Verify exact greeting bytes and successful application completion.

### Commands under test

| Command path | Purpose             |
| ------------ | ------------------- |
| `echo`       | Print the greeting. |

### Arguments and options

| Argument or option | Purpose                                                 |
| ------------------ | ------------------------------------------------------- |
| `hello from e2e`   | Pass the greeting as one literal positional argv entry. |

### Preconditions and fixtures

- Nix and `caseyard-host-driver-unkernel` are available, using the default pinned `totto2727-org/unkernel-nixos` `v0.2.1` (`nixos-kw-init-slim`) guest image.
- The native `prints_greeting_scenario` test invokes `with_environment(&UnkernelOptions::default(), ...)` with a freshly cloned guest VM.
- The consumer crate depends on the published `caseyard` package from crates.io, without a checkout path.
- Place the source in the consumer's `tests/` directory so Cargo discovers it without a `[[test]]` declaration.

### Execution flow

1. The ignored native `prints_greeting_scenario` Tokio test awaits `with_environment(&UnkernelOptions::default(), callback)`.
2. Await `environment.run` with `Command::new(["echo", "hello from e2e"])`, no working-directory override, and no environment overrides.
3. Use native `assert_eq!` to compare the complete result with `CommandResult { exit_code: 0, stdout: b"hello from e2e\n".to_vec(), stderr: Vec::new() }`.
4. Return `Ok(())` from the callback and propagate `Result<(), ScopeError<Error>>` so lifecycle failures fail the native test.

### Expected results

| Observation                    | Expected result                                                   |
| ------------------------------ | ----------------------------------------------------------------- |
| Exit status                    | Exactly `0`                                                       |
| Standard output                | Exactly the bytes `hello from e2e\n`, including the final newline |
| Standard error                 | Exactly empty                                                     |
| Persisted state and filesystem | No file operations or state assertions are made.                  |

### Notes

- Expected byte vectors are assertions against real `unkernel-rs` guest execution, not fake results.
- The entrypoint is marked `#[ignore]`, so ordinary `cargo test` compiles but does not launch guest VMs.
- Native tests can run concurrently or be selected by name. Source order is not an execution dependency.

## `returns_expected_failure_scenario`

### Scope

Verify that the expected nonzero application result remains available for exact comparison.

### Commands under test

| Command path | Purpose                                          |
| ------------ | ------------------------------------------------ |
| `false`      | Produce the expected application failure status. |

### Arguments and options

| Argument or option | Purpose                                             |
| ------------------ | --------------------------------------------------- |
| None               | The executable receives no additional argv entries. |

### Preconditions and fixtures

- The default `nixos-kw-init-slim` guest provides `false`.
- The independent `returns_expected_failure_scenario` native test invokes `with_environment(&UnkernelOptions::default(), ...)` and gets its own freshly cloned guest VM.

### Execution flow

1. The ignored native `returns_expected_failure_scenario` Tokio test awaits `with_environment(&UnkernelOptions::default(), callback)`.
2. Await `environment.run` with `Command::new(["false"])`, using the default `/home/user` working directory and default environment.
3. Use native `assert_eq!` to compare the complete result with `CommandResult { exit_code: 1, stdout: Vec::new(), stderr: Vec::new() }`.
4. Return errors rather than converting them to successful outcomes.

### Expected results

| Observation                    | Expected result                                  |
| ------------------------------ | ------------------------------------------------ |
| Exit status                    | Exactly `1`                                      |
| Standard output                | Exactly empty                                    |
| Standard error                 | Exactly empty                                    |
| Persisted state and filesystem | No file operations or state assertions are made. |

### Notes

- Exit code `1` is an application result. Host, transport, framing, and cancellation errors remain errors.
- `with_environment` closes the cloned VM and shuts down its host process. This sample does not independently inspect cleanup or identity.
- The documented expectations are not a claim of completed `unkernel-rs` acceptance.
