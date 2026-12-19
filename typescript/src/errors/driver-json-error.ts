import { Data } from 'effect'

export class DriverJsonError extends Data.TaggedError('DriverJsonError')<{
  message: string
  cause: unknown
}> {}
