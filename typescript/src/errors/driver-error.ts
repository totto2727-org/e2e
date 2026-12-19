import { Data } from 'effect'

export class DriverError extends Data.TaggedError('DriverError')<{
  message: string
  observation: unknown
}> {}
