import { Data } from 'effect'

export class ExecutionError extends Data.TaggedError('ExecutionError')<{
  stdout: string
  stderr: string
  cause: unknown
}> {}
