import type { PartialResult } from './environment.ts'

// oxlint-disable-next-line rules/require-tagged-error -- Consumers rely on the public positional constructor and native Error cause.
export class ExecutionError extends Error {
  // oxlint-disable-next-line rules/no-readonly -- Preserve the public readonly partialResult field on ExecutionError.
  public readonly partialResult: PartialResult

  public constructor(partialResult: PartialResult, cause: unknown) {
    super('Command execution failed', { cause })
    this.partialResult = partialResult
    this.name = 'ExecutionError'
  }
}
