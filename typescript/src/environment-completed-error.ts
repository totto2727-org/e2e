import { Data } from 'effect'

export class EnvironmentCompletedError extends Data.TaggedError('EnvironmentCompletedError')<{ message: string }> {}
