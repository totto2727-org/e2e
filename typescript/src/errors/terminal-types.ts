import { Schema } from 'effect'

export const TermiosEntrySchema = Schema.Union([Schema.Int, Schema.Array(Schema.Int)])

export const TermiosSchema = Schema.Array(TermiosEntrySchema)

const ExitCodeSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const SignalNumberSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const TerminalStatusSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('running') }),
  Schema.Struct({ code: ExitCodeSchema, kind: Schema.Literal('exited') }),
  Schema.Struct({ kind: Schema.Literal('signaled'), signal: SignalNumberSchema }),
])

export const TerminalOutputSchema = Schema.Struct({
  stdout: Schema.Uint8Array,
  terminal: Schema.Uint8Array,
})

export const TerminalObservationSchema = Schema.Struct({
  currentTermios: TermiosSchema,
  initialTermios: TermiosSchema,
  status: TerminalStatusSchema,
  stdout: Schema.Uint8Array,
  terminal: Schema.Uint8Array,
  termiosRestored: Schema.Boolean,
  unreadInput: Schema.Uint8Array,
})

export type TermiosEntry = Schema.Schema.Type<typeof TermiosEntrySchema>
export type Termios = Schema.Schema.Type<typeof TermiosSchema>
export type TerminalStatus = Schema.Schema.Type<typeof TerminalStatusSchema>
export type TerminalOutput = Schema.Schema.Type<typeof TerminalOutputSchema>
export type TerminalObservation = Schema.Schema.Type<typeof TerminalObservationSchema>
