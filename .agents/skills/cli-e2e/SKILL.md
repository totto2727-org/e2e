---
name: cli-e2e
description: Design, implement, and document CLI E2E scenarios with the shared environment helpers and the consumer's native test framework. Use when adding, changing, reviewing, or documenting observable CLI workflows. Do not use for library API implementation, unit tests, or general QA plans.
metadata:
  author: totto2727
  version: 1.2.0
---

# CLI E2E

Design tests around observable CLI behavior and keep a sibling Markdown specification beside each scenario source file.
Use [README.md](../../../README.md) and its language guides for setup and public APIs.

## Scenario rules

- Start from observable consumer behavior, not SDK method coverage.
- Run the real CLI via Caseyard and assert outcomes with the native test framework's matchers or snapshots.
- Keep actions that share state in one scenario; scenarios must not depend on each other's execution order.
- Distinguish expected nonzero application exits (results) from infrastructure failures (errors).
- Document only guarantees proven by assertions, and note unverified side effects or cleanup boundaries.

## Sibling Markdown specification

Create one sibling `.md` file per scenario source file by replacing the final source extension with `.md`, linking to the exact source.
Write in English and preserve exact commands, arguments, options, paths, and outputs.

Use one `## \`<exact scenario name>\``section per scenario in source order, with these`###` subsections in order (omit unused optional rows):

1. `### Scope`
2. `### Commands under test`
3. `### Arguments and options`
4. `### Preconditions and fixtures`
5. `### Execution flow` (numbered list of complete invocations in literal argument order)
6. `### Expected results` (separate exit status, stdout, stderr, persisted/filesystem state, non-mutation)
7. `### Notes`

Copy [assets/scenario-test.template.md](assets/scenario-test.template.md) as a starting point.

## Reference examples

- [Go](references/example/multiple_scenarios_test.md)
- [Haskell](references/example/haskell/MultipleScenariosSpec.md)
- [TypeScript](references/example/typescript/multiple_scenarios.test.md)
- [Rust](references/example/rust/multiple_scenarios.md)

## Validation

- Verify scenario names, order, source links, invocations, and expected results against the source, and ensure no template placeholders remain.
- Report documentation review separately from compilation and real `unkernel-rs` VM E2E execution.
- Keep reference examples limited to source/document pairs without standalone manifests or extra CI dependencies.
