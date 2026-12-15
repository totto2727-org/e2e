import { Cause, Predicate } from 'effect'

import { invokeDriver, DriverError, driverRecord as record, driverBytes as bytes } from './driver.ts'
import type { DriverInvocation } from './driver.ts'
import { minimumApplicationExitCode, parseEnvironmentEntry, validateCommand } from './environment.ts'
import type { Command, Environment } from './environment.ts'
import { scopeResult } from './errors.ts'
import type { ScopeOutcome } from './errors.ts'
import { createTerminalSession, duration, geometry } from './terminal-session.ts'

const defaultRows = 40
const defaultColumns = 120
const defaultTimeoutSeconds = 50
const firstSignalNumber = 1
const cleanupTimeoutMs = 30_000

export type TerminalChannel = 'stdout' | 'terminal'
export type TerminalSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGQUIT' | 'SIGKILL' | 'SIGUSR1' | 'SIGUSR2'
export type TerminalStatus =
  | Readonly<{ kind: 'running' }>
  | Readonly<{ kind: 'exited'; code: number }>
  | Readonly<{ kind: 'signaled'; signal: number }>

export type TerminalOutput = Readonly<{
  stdout: Buffer
  terminal: Buffer
}>

export type TerminalObservation = TerminalOutput &
  Readonly<{
    unreadInput: Buffer
    status: TerminalStatus
    termiosRestored: boolean
    initialTermios: Readonly<(number | Readonly<number[]>)[]>
    currentTermios: Readonly<(number | Readonly<number[]>)[]>
  }>

export type TerminalOptions = Readonly<{
  rows?: number
  columns?: number
  /** Finite pipe input plus EOF. Omit to attach stdin to the terminal. */
  input?: Uint8Array
  /** Seconds, positive and at most 60. Defaults to 50. */
  timeout?: number
}>

export interface TerminalSession {
  observe: () => Promise<TerminalObservation>
  expect: (channel: TerminalChannel, bytes: Uint8Array, timeout?: number) => Promise<TerminalObservation>
  send: (bytes: Uint8Array) => Promise<TerminalObservation>
  resize: (rows: number, columns: number) => Promise<TerminalObservation>
  signal: (name: TerminalSignal) => Promise<TerminalObservation>
  wait: (timeout?: number) => Promise<TerminalObservation>
}

// oxlint-disable-next-line rules/require-tagged-error -- The public terminal error accepts a message and optional observation as positional arguments.
export class TerminalError extends Error {
  // oxlint-disable-next-line rules/no-readonly -- Preserve the public readonly error observation field.
  public readonly observation: TerminalOutput | TerminalObservation | undefined

  public constructor(message: string, observation?: TerminalOutput | TerminalObservation) {
    super(message)
    this.name = 'TerminalError'
    this.observation = observation
  }
}

const termios = (value: unknown): TerminalObservation['initialTermios'] => {
  if (!Array.isArray(value)) {
    throw new TerminalError('Invalid terminal settings')
  }
  return Object.freeze(
    value.map((item: unknown) => {
      if (Predicate.isNumber(item) && Number.isInteger(item)) {
        return item
      }
      if (Array.isArray(item)) {
        return Object.freeze(
          item.map((part: unknown) => {
            if (!Predicate.isNumber(part) || !Number.isInteger(part)) {
              throw new TerminalError('Invalid terminal settings')
            }
            return part
          }),
        )
      }
      throw new TerminalError('Invalid terminal settings')
    }),
  )
}

const terminalStatus = (status: Record<string, unknown>): TerminalStatus => {
  if (status['kind'] === 'running' && !('code' in status) && !('signal' in status)) {
    return { kind: 'running' }
  }
  if (
    status['kind'] === 'exited' &&
    !('signal' in status) &&
    Predicate.isNumber(status['code']) &&
    Number.isInteger(status['code']) &&
    status['code'] >= minimumApplicationExitCode
  ) {
    return { code: status['code'], kind: 'exited' }
  }
  if (
    status['kind'] === 'signaled' &&
    !('code' in status) &&
    Predicate.isNumber(status['signal']) &&
    Number.isInteger(status['signal']) &&
    status['signal'] >= firstSignalNumber
  ) {
    return { kind: 'signaled', signal: status['signal'] }
  }
  throw new TerminalError('Invalid terminal process status')
}

const observation = (value: unknown): TerminalObservation => {
  const data = record(value)
  const state = terminalStatus(record(data['status']))
  if (!Predicate.isBoolean(data['termiosRestored'])) {
    throw new TerminalError('Invalid terminal restoration flag')
  }
  return Object.freeze({
    currentTermios: termios(data['currentTermios']),
    initialTermios: termios(data['initialTermios']),
    status: Object.freeze(state),
    stdout: bytes(data['stdout']),
    terminal: bytes(data['terminal']),
    termiosRestored: data['termiosRestored'],
    unreadInput: bytes(data['unreadInput']),
  })
}

const terminalErrorFromDriver = (failure: DriverError): TerminalError => {
  const raw = Predicate.isNullish(failure.observation) ? undefined : record(failure.observation)
  const captured =
    raw && ('status' in raw ? observation(raw) : { stdout: bytes(raw['stdout']), terminal: bytes(raw['terminal']) })
  return new TerminalError(failure.message, captured)
}

const invoke = async (
  environment: Environment,
  mode: 'start' | 'request',
  invocation: DriverInvocation,
): Promise<unknown> => {
  try {
    return await invokeDriver(environment, mode, invocation)
  } catch (error) {
    if (!(error instanceof DriverError)) {
      throw error
    }
    throw terminalErrorFromDriver(error)
  }
}

const openTerminal = async (environment: Environment, command: Command, request: object): Promise<string> => {
  const started = record(await invoke(environment, 'start', { command, request }))
  const { path } = started
  if (
    !Predicate.isString(path) ||
    !path.startsWith('/tmp/caseyard-pty-') ||
    !path.endsWith('/socket') ||
    path.includes('\0')
  ) {
    throw new TerminalError('Invalid terminal session path')
  }
  return path
}

const closeTerminal = async (environment: Environment, path: string): Promise<void> => {
  const cleanup = new AbortController()
  const timer = setTimeout(() => {
    cleanup.abort(new Cause.TimeoutError('Terminal cleanup deadline exceeded'))
  }, cleanupTimeoutMs)
  try {
    const result = await invoke(environment, 'request', {
      request: { operation: 'close', path },
      cleanupSignal: cleanup.signal,
    })
    // oxlint-disable-next-line rules/prefer-is-nullish -- Only an explicit JSON null acknowledges a successful driver close.
    if (Predicate.isNotNull(result)) {
      throw new TerminalError('Invalid terminal close response')
    }
  } finally {
    clearTimeout(timer)
  }
}

const closeTerminalScope = async (environment: Environment, path: string, errors: unknown[]): Promise<void> => {
  try {
    await closeTerminal(environment, path)
  } catch (error) {
    errors.push(error)
  }
}

const createTerminalRequest =
  (
    environment: Environment,
    path: string,
    lifecycle: { closed: boolean },
  ): ((operation: string, fields?: object) => Promise<TerminalObservation>) =>
  async (operation, fields) => {
    if (lifecycle.closed) {
      throw new TerminalError('Terminal session is closed')
    }
    return observation(await invoke(environment, 'request', { request: { operation, path, ...fields } }))
  }

const validateTerminalCommand = (command: Command): void => {
  validateCommand(command)
  // Validate environment entries before a session can be created.
  Iterator.from(command.env ?? []).forEach((entry) => {
    parseEnvironmentEntry(entry)
  })
}

const prepareTerminal = (
  command: Command,
  options: TerminalOptions | undefined,
): { pipeInput: boolean; request: object; timeout: number } => {
  validateTerminalCommand(command)
  const rows = options?.rows ?? defaultRows
  const columns = options?.columns ?? defaultColumns
  geometry(rows, columns)
  const timeout = duration(options?.timeout ?? defaultTimeoutSeconds)
  // oxlint-disable-next-line rules/prefer-is-nullish -- Null is malformed public input. Only an omitted option requests interactive input.
  if (Predicate.isNotUndefined(options?.input) && !(options.input instanceof Uint8Array)) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public terminal API rejects invalid input with TypeError before sending bytes.
    throw new TypeError('Terminal input must be bytes')
  }
  const pipeInput = Predicate.isNotNullish(options?.input)
  const request = {
    argv: command.args,
    columns,
    // oxlint-disable-next-line unicorn/no-null -- The driver wire protocol encodes interactive input as JSON null and finite pipe input as an array.
    input: Predicate.isNotNullish(options?.input) ? [...options.input] : null,
    rows,
    timeout,
  }
  return { pipeInput, request, timeout }
}

const runWithTerminal = async <T>(
  environment: Environment,
  { path, pipeInput, timeout }: { path: string; pipeInput: boolean; timeout: number },
  action: (terminal: TerminalSession) => Promise<T>,
): Promise<T> => {
  const lifecycle: ScopeOutcome<T> & { closed: boolean } = { closed: false, errors: [] }
  const session = createTerminalSession(createTerminalRequest(environment, path, lifecycle), pipeInput, timeout)
  try {
    lifecycle.result = { value: await action(session) }
    environment.signal.throwIfAborted()
  } catch (error) {
    lifecycle.errors.push(error)
  }
  lifecycle.closed = true
  // Once the environment is cancelled, its guest VM teardown is the final boundary.
  if (!environment.signal.aborted) {
    await closeTerminalScope(environment, path, lifecycle.errors)
  }
  return scopeResult(lifecycle, 'Terminal callback and cleanup failed', 'Terminal completed without a callback result')
}

/**
 * Own one Linux terminal session for the callback, then close and invalidate its handle.
 *
 * @param {Environment} environment Guest environment scope with a driver installed.
 * @param {Command} command Command to run in the terminal.
 * @param {TerminalOptions} options Terminal size, input, and timeout.
 * @param {(terminal: TerminalSession) => Promise<T>} action Callback that uses the session.
 * @returns {Promise<T>} Callback result after terminal cleanup.
 */
// oxlint-disable-next-line eslint/max-params -- Keep the published positional API for the environment, command, options, and lifetime callback.
export const withTerminal = async <T>(
  environment: Environment,
  command: Command,
  options: TerminalOptions | undefined,
  action: (terminal: TerminalSession) => Promise<T>,
): Promise<T> => {
  const { pipeInput, request, timeout } = prepareTerminal(command, options)
  const path = await openTerminal(environment, command, request)
  return runWithTerminal(environment, { path, pipeInput, timeout }, action)
}
