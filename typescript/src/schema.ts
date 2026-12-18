import { Effect, Predicate, Schema } from 'effect'

import { ValidationError } from './errors/validation-error.ts'

const minByteValue = 0
const maxByteValue = 255
const minDimension = 1
const maxDimension = 65_535
const minTimeoutSeconds = 0
const maxTimeoutSeconds = 60
const minNonNegative = 0
const minNonEmptyLength = 1
const separatorSkip = 1

export const NonEmptyNulFreeString = Schema.String.check(
  Schema.isMinLength(minNonEmptyLength),
  Schema.isPattern(/^[^\0]+$/u),
)

export const NulFreeString = Schema.String.check(Schema.isPattern(/^[^\0]*$/u))

export const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(minNonNegative))

export const TerminalDimension = Schema.Int.check(Schema.isBetween({ maximum: maxDimension, minimum: minDimension }))

export const TerminalTimeoutSeconds = Schema.Finite.check(
  Schema.isGreaterThan(minTimeoutSeconds),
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

export const ByteSchema = Schema.Int.check(Schema.isBetween({ maximum: maxByteValue, minimum: minByteValue }))

export const ByteArraySchema = Schema.Array(ByteSchema)

export const TermiosEntrySchema = Schema.Union([Schema.Int, Schema.Array(Schema.Int)])

export const TermiosSchema = Schema.Array(TermiosEntrySchema)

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
    if (separator <= minNonNegative) {
      return yield* new ValidationError({ message: 'Environment entries must use NAME=value' })
    }
    return [entry.slice(minNonNegative, separator), entry.slice(separator + separatorSkip)]
  })

export const validateUint8Array = (value: unknown, message: string): Effect.Effect<Uint8Array, ValidationError> =>
  value instanceof Uint8Array ? Effect.succeed(value) : Effect.fail(new ValidationError({ message }))

export const validateNonEmptyUint8Array = (
  value: unknown,
  message: string,
): Effect.Effect<Uint8Array, ValidationError> =>
  value instanceof Uint8Array && value.byteLength > minNonNegative
    ? Effect.succeed(value)
    : Effect.fail(new ValidationError({ message }))
