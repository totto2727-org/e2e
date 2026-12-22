import { Data } from 'effect'

import type { TerminalObservation, TerminalOutput } from './terminal-types.ts'

export class TerminalError extends Data.TaggedError('TerminalError')<{
  message: string
  observation?: TerminalOutput | TerminalObservation
}> {}
