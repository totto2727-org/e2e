import { Effect, Option, Predicate, Ref, Schema } from 'effect'

import { DriverError } from './errors/driver-error.ts'
import { DriverInstallationError } from './errors/driver-installation-error.ts'
import { DriverJsonError } from './errors/driver-json-error.ts'
import { DriverProtocolError } from './errors/driver-protocol-error.ts'
import type { ExecutionError } from './errors/execution-error.ts'
import type { UnkernelError } from './errors/unkernel-error.ts'
import type { ValidationError } from './errors/validation-error.ts'
import { StagingDirectorySchema, isByteArray, validateNonEmptyUint8Array } from './schema.ts'

export interface DriverCommand {
  args: Readonly<string[]>
  workingDir?: string
  env?: Readonly<string[]>
}

export interface DriverExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface DriverState {
  phase: 'idle' | 'installing' | 'installed'
  executablePath: Option.Option<string>
}

export interface DriverHost {
  state: Ref.Ref<DriverState>
  run: (command: DriverCommand) => Effect.Effect<DriverExecResult, ExecutionError | ValidationError>
  runCleanup: (command: DriverCommand) => Effect.Effect<DriverExecResult, ExecutionError | ValidationError>
  writeExecutable: (path: string, bytes: Uint8Array) => Effect.Effect<void, UnkernelError | ValidationError>
}

export interface DriverInvocation {
  request: object
  command?: DriverCommand
  cleanup?: boolean
}

const successfulExitCode = 0
const isStagingDirectory = Schema.is(StagingDirectorySchema)

export const makeDriverState = (): Effect.Effect<Ref.Ref<DriverState>> =>
  Ref.make<DriverState>({ executablePath: Option.none(), phase: 'idle' })

export const stageAndInstallDriver = (
  host: DriverHost,
  executable: Uint8Array,
): Effect.Effect<void, DriverInstallationError | ExecutionError | UnkernelError | ValidationError> =>
  Effect.gen(function* () {
    const validated = yield* validateNonEmptyUint8Array(executable, 'Driver executable must be nonempty bytes')
    const claimed = yield* Ref.modify(host.state, (current) => {
      if (current.phase !== 'idle') {
        return [false, current] as const
      }
      return [true, { executablePath: Option.none(), phase: 'installing' as const }] as const
    })
    if (!claimed) {
      yield* new DriverInstallationError({ message: 'Driver already installed in this environment' })
    }
    const bytes = new Uint8Array(validated)
    const idleState: DriverState = { executablePath: Option.none(), phase: 'idle' }
    const resetIdle = Ref.set(host.state, idleState)
    const installedPath = yield* Effect.gen(function* () {
      const directory = yield* host.run({ args: ['mktemp', '-d', '/tmp/caseyard-guest-driver-XXXXXXXXXX'] })
      const path = directory.stdout.trimEnd()
      if (directory.exitCode !== successfulExitCode || !isStagingDirectory(path)) {
        return yield* new DriverInstallationError({ message: `Driver staging failed: ${directory.stderr}` })
      }
      const executablePath = `${path}/driver`
      yield* host.writeExecutable(executablePath, bytes)
      return executablePath
    }).pipe(
      Effect.tapError(() => resetIdle),
      Effect.onInterrupt(() => resetIdle),
    )
    const installedState: DriverState = { executablePath: Option.some(installedPath), phase: 'installed' }
    yield* Ref.set(host.state, installedState)
  })

export const decodeDriverRecord = (value: unknown): Effect.Effect<Record<string, unknown>, DriverProtocolError> =>
  Predicate.isObject(value)
    ? Effect.succeed(value)
    : Effect.fail(new DriverProtocolError({ message: 'Invalid driver response' }))

export const decodeDriverBytes = (value: unknown): Effect.Effect<Uint8Array, DriverProtocolError> =>
  isByteArray(value)
    ? Effect.succeed(Uint8Array.from(value))
    : Effect.fail(new DriverProtocolError({ message: 'Invalid driver byte array' }))

const decodeJson = (result: DriverExecResult): Effect.Effect<unknown, DriverJsonError> =>
  Effect.try({
    catch: (cause) => new DriverJsonError({ cause, message: `Invalid driver JSON: ${result.stderr}` }),
    try: () => JSON.parse(result.stdout) as unknown,
  })

const decodeDriverEnvelope = (
  result: DriverExecResult,
): Effect.Effect<unknown, DriverError | DriverJsonError | DriverProtocolError> =>
  Effect.gen(function* () {
    const raw = yield* decodeJson(result)
    const response = yield* decodeDriverRecord(raw)
    if (response['ok'] === false) {
      if (!Predicate.isString(response['error'])) {
        return yield* new DriverProtocolError({ message: 'Invalid driver error' })
      }
      return yield* new DriverError({ message: response['error'], observation: response['observation'] })
    }
    if (result.exitCode !== successfulExitCode || response['ok'] !== true || !('value' in response)) {
      return yield* new DriverProtocolError({ message: `Driver failed: ${result.stderr}` })
    }
    return response['value']
  })

export const invokeDriver = (
  host: DriverHost,
  mode: 'snapshot' | 'start' | 'request',
  invocation: DriverInvocation,
): Effect.Effect<
  unknown,
  DriverError | DriverInstallationError | DriverJsonError | DriverProtocolError | ExecutionError | ValidationError
> =>
  Effect.gen(function* () {
    const state = yield* Ref.get(host.state)
    const executable = yield* Option.match(state.executablePath, {
      onNone: () =>
        Effect.fail(new DriverInstallationError({ message: 'Call installDriver before using snapshots or terminals' })),
      onSome: (path) => Effect.succeed(path),
    })
    const command: DriverCommand = {
      args: [executable, mode, JSON.stringify(invocation.request)],
      ...(Predicate.isNullish(invocation.command?.workingDir)
        ? undefined
        : { workingDir: invocation.command.workingDir }),
      ...(Predicate.isNullish(invocation.command?.env) ? undefined : { env: invocation.command.env }),
    }
    const result = invocation.cleanup === true ? yield* host.runCleanup(command) : yield* host.run(command)
    return yield* decodeDriverEnvelope(result)
  })
