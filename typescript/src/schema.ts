import { Effect, Predicate, Schema } from 'effect'

import { TerminalStatusSchema, TermiosSchema } from './errors/terminal-types.ts'
import { ValidationError } from './errors/validation-error.ts'

const maxByteValue = 255
const maxDimension = 65_535
const maxTimeoutSeconds = 60

export const NonEmptyNulFreeString = Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[^\0]+$/u))

export const NulFreeString = Schema.String.check(Schema.isPattern(/^[^\0]*$/u))

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const TerminalDimension = Schema.Int.check(Schema.isBetween({ maximum: maxDimension, minimum: 1 }))

export const TerminalTimeoutSeconds = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(maxTimeoutSeconds),
)

export const TerminalChannelSchema = Schema.Literals(['stdout', 'terminal'])

export const TerminalSignalSchema = Schema.Literals([
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'SIGQUIT',
  'SIGKILL',
  'SIGUSR1',
  'SIGUSR2',
])

export const ByteSchema = Schema.Int.check(Schema.isBetween({ maximum: maxByteValue, minimum: 0 }))

export const ByteArraySchema = Schema.Array(ByteSchema)

export const StagingDirectorySchema = Schema.String.check(
  Schema.isPattern(/^\/tmp\/caseyard-guest-driver-[A-Za-z0-9]+$/u),
)

export const TerminalSocketPathSchema = Schema.String.check(Schema.isPattern(/^\/tmp\/caseyard-pty-[^\0]+\/socket$/u))

export const PreparedUnkernelImageSchema = Schema.Struct({
  erofsCacheHit: Schema.Boolean,
  erofsHash: Schema.String,
  erofsPath: Schema.String,
  snapshotCacheHit: Schema.Boolean,
  snapshotHash: Schema.String,
  snapshotPath: Schema.String,
})

const decodeNonEmptyNulFreeStringRaw = Schema.decodeEffect(NonEmptyNulFreeString)
const decodeNulFreeStringRaw = Schema.decodeEffect(NulFreeString)
const decodeNonNegativeIntRaw = Schema.decodeEffect(NonNegativeInt)
const decodeTerminalDimensionRaw = Schema.decodeEffect(TerminalDimension)
const decodeTerminalTimeoutRaw = Schema.decodeEffect(TerminalTimeoutSeconds)
const decodeTerminalChannelRaw = Schema.decodeEffect(TerminalChannelSchema)
const decodeTerminalSignalRaw = Schema.decodeEffect(TerminalSignalSchema)

export const isByteArray = Schema.is(ByteArraySchema)
export const isTermios = Schema.is(TermiosSchema)
export const isTerminalStatus = Schema.is(TerminalStatusSchema)
export const decodeJsonUnknown = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))
export const decodePreparedUnkernelImageJson = Schema.decodeEffect(Schema.fromJsonString(PreparedUnkernelImageSchema))

const toValidation =
  (message: string) =>
  <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, ValidationError> =>
    effect.pipe(Effect.mapError(() => new ValidationError({ message })))

export const decodeNonEmptyNulFreeString = (input: unknown, message: string): Effect.Effect<string, ValidationError> =>
  Predicate.isString(input)
    ? decodeNonEmptyNulFreeStringRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeNulFreeString = (input: unknown, message: string): Effect.Effect<string, ValidationError> =>
  Predicate.isString(input)
    ? decodeNulFreeStringRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeNonNegativeInt = (input: unknown, message: string): Effect.Effect<number, ValidationError> =>
  Predicate.isNumber(input)
    ? decodeNonNegativeIntRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeTerminalDimension = (input: unknown, message: string): Effect.Effect<number, ValidationError> =>
  Predicate.isNumber(input)
    ? decodeTerminalDimensionRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeTerminalTimeout = (input: unknown, message: string): Effect.Effect<number, ValidationError> =>
  Predicate.isNumber(input)
    ? decodeTerminalTimeoutRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeTerminalChannel = (
  input: unknown,
  message: string,
): Effect.Effect<Schema.Schema.Type<typeof TerminalChannelSchema>, ValidationError> =>
  input === 'stdout' || input === 'terminal'
    ? decodeTerminalChannelRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const decodeTerminalSignal = (
  input: unknown,
  message: string,
): Effect.Effect<Schema.Schema.Type<typeof TerminalSignalSchema>, ValidationError> =>
  Schema.is(TerminalSignalSchema)(input)
    ? decodeTerminalSignalRaw(input).pipe(toValidation(message))
    : Effect.fail(new ValidationError({ message }))

export const parseEnvironmentEntry = (entry: string): Effect.Effect<[string, string], ValidationError> =>
  Effect.gen(function* () {
    yield* decodeNulFreeString(entry, 'Environment entry must be a NUL-free string')
    const separator = entry.indexOf('=')
    if (separator <= 0) {
      return yield* new ValidationError({ message: 'Environment entries must use NAME=value' })
    }
    return [entry.slice(0, separator), entry.slice(separator + 1)]
  })

export const validateUint8Array = (value: unknown, message: string): Effect.Effect<Uint8Array, ValidationError> =>
  value instanceof Uint8Array ? Effect.succeed(value) : Effect.fail(new ValidationError({ message }))

export const validateNonEmptyUint8Array = (
  value: unknown,
  message: string,
): Effect.Effect<Uint8Array, ValidationError> =>
  value instanceof Uint8Array && value.byteLength > 0
    ? Effect.succeed(value)
    : Effect.fail(new ValidationError({ message }))
