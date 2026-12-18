import { Effect, Predicate, Ref, Schema } from 'effect'
import type { Scope } from 'effect'

import { decodeDriverBytes, decodeDriverRecord, invokeDriver } from './driver.ts'
import type { DriverCommand, DriverHost, DriverInvocation } from './driver.ts'
import type { DriverError } from './errors/driver-error.ts'
import type { DriverInstallationError } from './errors/driver-installation-error.ts'
import type { DriverJsonError } from './errors/driver-json-error.ts'
import type { DriverProtocolError } from './errors/driver-protocol-error.ts'
import type { ExecutionError } from './errors/execution-error.ts'
import { TerminalError } from './errors/terminal-error.ts'
import type { TerminalObservation, TerminalStatus } from './errors/terminal-types.ts'
import { ValidationError } from './errors/validation-error.ts'
import {
  TerminalSocketPathSchema,
  decodeTerminalChannel,
  decodeTerminalDimension,
  decodeTerminalSignal,
  decodeTerminalTimeout,
  isTermios,
  validateNonEmptyUint8Array,
  validateUint8Array,
} from './schema.ts'
import type { TerminalChannelSchema, TerminalSignalSchema } from './schema.ts'

export type { TerminalObservation, TerminalOutput, TerminalStatus } from './errors/terminal-types.ts'

const defaultRows = 40
const defaultColumns = 120
const defaultTimeoutSeconds = 50
const cleanupTimeout = '30 seconds'
const minExitCode = 0
const minSignalNumber = 1

export type TerminalChannel = Schema.Schema.Type<typeof TerminalChannelSchema>
export type TerminalSignal = Schema.Schema.Type<typeof TerminalSignalSchema>

export type TerminalOptions = Readonly<{
  rows?: number
  columns?: number
  /** Finite pipe input plus EOF. Omit to attach stdin to the terminal. */
  input?: Uint8Array
  /** Seconds, positive and at most 60. Defaults to 50. */
  timeout?: number
}>

export type TerminalOperationError =
  | DriverInstallationError
  | DriverJsonError
  | DriverProtocolError
  | ExecutionError
  | TerminalError
  | ValidationError

export interface TerminalSession {
  observe: () => Effect.Effect<TerminalObservation, TerminalOperationError>
  expect: (
    channel: TerminalChannel,
    bytes: Uint8Array,
    timeout?: number,
  ) => Effect.Effect<TerminalObservation, TerminalOperationError>
  send: (bytes: Uint8Array) => Effect.Effect<TerminalObservation, TerminalOperationError>
  resize: (rows: number, columns: number) => Effect.Effect<TerminalObservation, TerminalOperationError>
  signal: (name: TerminalSignal) => Effect.Effect<TerminalObservation, TerminalOperationError>
  wait: (timeout?: number) => Effect.Effect<TerminalObservation, TerminalOperationError>
}

const isTerminalSocketPath = Schema.is(TerminalSocketPathSchema)

const freezeTermiosItem = (item: number | Readonly<number[]>): number | Readonly<number[]> =>
  Predicate.isNumber(item) ? item : Object.freeze([...item])

const decodeTermios = (value: unknown): Effect.Effect<TerminalObservation['initialTermios'], TerminalError> =>
  isTermios(value)
    ? Effect.succeed(Object.freeze(value.map((item) => freezeTermiosItem(item))))
    : Effect.fail(new TerminalError({ message: 'Invalid terminal settings' }))

const decodeTerminalStatus = (status: Record<string, unknown>): Effect.Effect<TerminalStatus, TerminalError> => {
  if (status['kind'] === 'running' && !('code' in status) && !('signal' in status)) {
    return Effect.succeed({ kind: 'running' })
  }
  if (
    status['kind'] === 'exited' &&
    !('signal' in status) &&
    Predicate.isNumber(status['code']) &&
    Number.isInteger(status['code']) &&
    status['code'] >= minExitCode
  ) {
    return Effect.succeed({ code: status['code'], kind: 'exited' })
  }
  if (
    status['kind'] === 'signaled' &&
    !('code' in status) &&
    Predicate.isNumber(status['signal']) &&
    Number.isInteger(status['signal']) &&
    status['signal'] >= minSignalNumber
  ) {
    return Effect.succeed({ kind: 'signaled', signal: status['signal'] })
  }
  return Effect.fail(new TerminalError({ message: 'Invalid terminal process status' }))
}

const decodeObservation = (value: unknown): Effect.Effect<TerminalObservation, DriverProtocolError | TerminalError> =>
  Effect.gen(function* () {
    const data = yield* decodeDriverRecord(value)
    const statusRecord = yield* decodeDriverRecord(data['status'])
    const status = yield* decodeTerminalStatus(statusRecord)
    if (!Predicate.isBoolean(data['termiosRestored'])) {
      return yield* new TerminalError({ message: 'Invalid terminal restoration flag' })
    }
    const [currentTermios, initialTermios, stdout, terminal, unreadInput] = yield* Effect.all([
      decodeTermios(data['currentTermios']),
      decodeTermios(data['initialTermios']),
      decodeDriverBytes(data['stdout']),
      decodeDriverBytes(data['terminal']),
      decodeDriverBytes(data['unreadInput']),
    ])
    return Object.freeze({
      currentTermios,
      initialTermios,
      status: Object.freeze(status),
      stdout,
      terminal,
      termiosRestored: data['termiosRestored'],
      unreadInput,
    })
  })

const decodeDriverErrorObservation = (failure: DriverError): Effect.Effect<TerminalError, DriverProtocolError> =>
  Effect.gen(function* () {
    if (Predicate.isNullish(failure.observation)) {
      return new TerminalError({ message: failure.message })
    }
    const raw = yield* decodeDriverRecord(failure.observation)
    if ('status' in raw) {
      const captured = yield* decodeObservation(raw).pipe(
        Effect.catchTag('TerminalError', () => Effect.succeed(undefined)),
      )
      return new TerminalError({
        message: failure.message,
        ...(Predicate.isNullish(captured) ? undefined : { observation: captured }),
      })
    }
    const [stdout, terminal] = yield* Effect.all([decodeDriverBytes(raw['stdout']), decodeDriverBytes(raw['terminal'])])
    return new TerminalError({ message: failure.message, observation: { stdout, terminal } })
  })

const invokeTerminalDriver = (
  host: DriverHost,
  mode: 'start' | 'request',
  invocation: DriverInvocation,
): Effect.Effect<unknown, TerminalOperationError> =>
  invokeDriver(host, mode, invocation).pipe(
    Effect.catchTag('DriverError', (failure) =>
      decodeDriverErrorObservation(failure).pipe(Effect.flatMap(Effect.fail)),
    ),
  )

const validateGeometry = (rows: number, columns: number): Effect.Effect<void, ValidationError> =>
  Effect.all([
    decodeTerminalDimension(rows, 'Terminal rows and columns must be integers in 1..65535'),
    decodeTerminalDimension(columns, 'Terminal rows and columns must be integers in 1..65535'),
  ]).pipe(Effect.asVoid)

const validateTimeout = (seconds: number): Effect.Effect<number, ValidationError> =>
  decodeTerminalTimeout(seconds, 'Terminal timeout must be in (0, 60] seconds')

const makeSession = (
  request: (operation: string, fields?: object) => Effect.Effect<TerminalObservation, TerminalOperationError>,
  pipeInput: boolean,
  defaultSeconds: number,
): TerminalSession => {
  const session: TerminalSession = {
    expect: (channel, data, seconds = defaultSeconds) =>
      Effect.gen(function* () {
        const validChannel = yield* decodeTerminalChannel(channel, 'Invalid terminal channel')
        const validBytes = yield* validateNonEmptyUint8Array(data, 'Expected nonempty bytes')
        const validTimeout = yield* validateTimeout(seconds)
        return yield* request('expect', { channel: validChannel, data: [...validBytes], timeout: validTimeout })
      }),
    observe: () => request('observe'),
    resize: (rows, columns) =>
      validateGeometry(rows, columns).pipe(Effect.andThen(request('resize', { columns, rows }))),
    send: (data) =>
      Effect.gen(function* () {
        const validBytes = yield* validateUint8Array(data, 'Terminal input must be bytes')
        if (pipeInput) {
          return yield* new ValidationError({ message: 'Cannot send terminal input when stdin is a pipe' })
        }
        return yield* request('send', { data: [...validBytes] })
      }),
    signal: (name) =>
      decodeTerminalSignal(name, 'Unsupported terminal signal').pipe(
        Effect.flatMap((validSignal) => request('signal', { name: validSignal })),
      ),
    wait: (seconds = defaultSeconds) =>
      validateTimeout(seconds).pipe(Effect.flatMap((validTimeout) => request('wait', { timeout: validTimeout }))),
  }
  return Object.freeze(session)
}

const closeTerminal = (host: DriverHost, path: string): Effect.Effect<void> =>
  invokeTerminalDriver(host, 'request', { cleanup: true, request: { operation: 'close', path } }).pipe(
    Effect.timeout(cleanupTimeout),
    Effect.ignore,
  )

export const openTerminalSession = (
  host: DriverHost,
  command: DriverCommand,
  options?: TerminalOptions,
): Effect.Effect<TerminalSession, TerminalOperationError, Scope.Scope> =>
  Effect.gen(function* () {
    const rows = options?.rows ?? defaultRows
    const columns = options?.columns ?? defaultColumns
    yield* validateGeometry(rows, columns)
    const timeout = yield* validateTimeout(options?.timeout ?? defaultTimeoutSeconds)
    const hasInput = Predicate.isNotNullish(options?.input)
    const validatedInput = hasInput
      ? yield* validateUint8Array(options.input, 'Terminal input must be bytes')
      : undefined
    const requestPayload = {
      argv: [...command.args],
      columns,
      ...(Predicate.isNullish(validatedInput) ? undefined : { input: [...validatedInput] }),
      rows,
      timeout,
    }
    const closedRef = yield* Ref.make(false)
    const path = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const started = yield* invokeTerminalDriver(host, 'start', { command, request: requestPayload })
        const startedRecord = yield* decodeDriverRecord(started)
        const { path: socketPath } = startedRecord
        if (!Predicate.isString(socketPath) || !isTerminalSocketPath(socketPath)) {
          return yield* new TerminalError({ message: 'Invalid terminal session path' })
        }
        return socketPath
      }),
      (socketPath) => Ref.set(closedRef, true).pipe(Effect.andThen(closeTerminal(host, socketPath))),
    )
    const sendRequest = (
      operation: string,
      fields?: object,
    ): Effect.Effect<TerminalObservation, TerminalOperationError> =>
      Effect.gen(function* () {
        if (yield* Ref.get(closedRef)) {
          return yield* new TerminalError({ message: 'Terminal session is closed' })
        }
        const response = yield* invokeTerminalDriver(host, 'request', { request: { operation, path, ...fields } })
        return yield* decodeObservation(response)
      })
    return makeSession(sendRequest, hasInput, timeout)
  })
