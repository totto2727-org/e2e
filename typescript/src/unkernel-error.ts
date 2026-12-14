import { Data } from 'effect'

export class UnkernelError extends Data.TaggedError('UnkernelError')<{
  message: string
}> {}
