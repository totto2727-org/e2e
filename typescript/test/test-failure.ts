import { Data } from 'effect'

export class TestFailure extends Data.TaggedError('TestFailure')<{ message: string; statusCode?: number }> {}
