import { Data } from 'effect'

export class DriverProtocolError extends Data.TaggedError('DriverProtocolError')<{ message: string }> {}
