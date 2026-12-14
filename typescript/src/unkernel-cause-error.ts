import { Data } from 'effect'

export class UnkernelCauseError extends Data.TaggedError('UnkernelCauseError')<{
  message: string
  cause: unknown
}> {}
