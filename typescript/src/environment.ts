import { Array, Context, Effect, Predicate, String } from 'effect'
import type { Scope } from 'effect'

import { makeDriverState, stageAndInstallDriver } from './driver.ts'
import type { DriverHost } from './driver.ts'
import type { DriverError } from './errors/driver-error.ts'
import type { DriverInstallationError } from './errors/driver-installation-error.ts'
import type { DriverJsonError } from './errors/driver-json-error.ts'
import type { DriverProtocolError } from './errors/driver-protocol-error.ts'
import type { ExecutionError } from './errors/execution-error.ts'
import type { TerminalError } from './errors/terminal-error.ts'
import { UnkernelError } from './errors/unkernel-error.ts'
import { ValidationError } from './errors/validation-error.ts'
import { decodeNonEmptyNulFreeString, decodeNulFreeString, parseEnvironmentEntry } from './schema.ts'
import { captureSnapshot } from './snapshot.ts'
import type { FilesystemSnapshot } from './snapshot.ts'
import { openTerminalSession } from './terminal.ts'
import type { TerminalOperationError, TerminalOptions, TerminalSession } from './terminal.ts'

export type PathKind = 'missing' | 'file' | 'directory' | 'symlink' | 'other'

export interface Command {
  args: Readonly<string[]>
  workingDir?: string
  env?: Readonly<string[]>
}

export interface Result {
  exitCode: number
  stdout: string
  stderr: string
}

export interface PreparedCommand {
  args: Readonly<string[]>
  workingDir?: string
  env: Record<string, string>
}

export interface EnvironmentService {
  run: (command: Command) => Effect.Effect<Result, ExecutionError | ValidationError>
  writeFile: (path: string, bytes: Uint8Array) => Effect.Effect<void, UnkernelError | ExecutionError | ValidationError>
  readFile: (path: string) => Effect.Effect<Uint8Array, UnkernelError | ValidationError>
  pathKind: (path: string) => Effect.Effect<PathKind, UnkernelError | ExecutionError | ValidationError>
  readSymlink: (path: string) => Effect.Effect<string, UnkernelError | ExecutionError | ValidationError>
  installDriver: (
    executable: Uint8Array,
  ) => Effect.Effect<void, DriverInstallationError | ExecutionError | UnkernelError | ValidationError>
  snapshot: (
    paths: Readonly<string[]>,
  ) => Effect.Effect<
    FilesystemSnapshot,
    DriverError | DriverInstallationError | DriverJsonError | DriverProtocolError | ExecutionError | ValidationError
  >
  makeTerminal: (
    command: Command,
    options?: TerminalOptions,
  ) => Effect.Effect<TerminalSession, TerminalOperationError, Scope.Scope>
  withTerminal: <A, E, R>(
    command: Command,
    options: TerminalOptions | undefined,
    action: (terminal: TerminalSession) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | TerminalOperationError, R>
}

export class Environment extends Context.Service<Environment, EnvironmentService>()(
  '@totto2727/caseyard/Environment',
) {}

export interface GuestBackend {
  execute: (command: Command) => Effect.Effect<Result, ExecutionError | ValidationError>
  executeCleanup: (command: Command) => Effect.Effect<Result, ExecutionError | ValidationError>
  writeRaw: (path: string, bytes: Uint8Array, mode: number) => Effect.Effect<void, UnkernelError | ValidationError>
  readRaw: (path: string) => Effect.Effect<Uint8Array, UnkernelError | ValidationError>
}

const regularFileMode = 0o644
const driverFileMode = 0o755
const successfulExitCode = 0
const falsePredicateExitCode = 1
const rootSlashIndex = 0
const startIndex = 0
const slashStep = 1
const trailingNewlineLength = 1

export const posixDirname = (input: string): string => {
  const trimmed = input.replace(/\/+$/u, '')
  if (String.isEmpty(trimmed)) {
    return input.startsWith('/') ? '/' : '.'
  }
  const slash = trimmed.lastIndexOf('/')
  if (slash < rootSlashIndex) {
    return '.'
  }
  if (slash === rootSlashIndex) {
    return '/'
  }
  return trimmed.slice(startIndex, slash)
}

export const posixBasename = (input: string): string => {
  const trimmed = input.replace(/\/+$/u, '')
  if (String.isEmpty(trimmed)) {
    return ''
  }
  const slash = trimmed.lastIndexOf('/')
  return slash < rootSlashIndex ? trimmed : trimmed.slice(slash + slashStep)
}

export const validatePath = (path: string): Effect.Effect<string, ValidationError> =>
  decodeNonEmptyNulFreeString(path, 'Path must be a nonempty NUL-free string')

export const parseFileLocation = (path: string): Effect.Effect<{ directory: string; name: string }, ValidationError> =>
  Effect.gen(function* () {
    const valid = yield* validatePath(path)
    const name = posixBasename(valid)
    if (!name || name === '.' || name === '..' || valid.endsWith('/')) {
      return yield* new ValidationError({ message: 'Expected a file path' })
    }
    return { directory: posixDirname(valid), name }
  })

export const prepareCommand = (command: Command): Effect.Effect<PreparedCommand, ValidationError> =>
  Effect.gen(function* () {
    const rawArgs: unknown = command.args
    if (!globalThis.Array.isArray(rawArgs) || Array.isReadonlyArrayEmpty(rawArgs)) {
      return yield* new ValidationError({ message: 'Command requires a nonempty executable' })
    }
    const items: Readonly<unknown[]> = rawArgs
    const [executable, ...rest] = items
    const validExecutable = yield* decodeNonEmptyNulFreeString(executable, 'Command requires a nonempty executable')
    const validRest = yield* Effect.forEach(rest, (arg) =>
      decodeNulFreeString(arg, 'Argument must be a NUL-free string'),
    )
    const workingDir = Predicate.isNullish(command.workingDir)
      ? undefined
      : yield* decodeNonEmptyNulFreeString(command.workingDir, 'Working directory must be a nonempty NUL-free string')
    const envPairs = yield* Effect.forEach(command.env ?? [], (entry) => parseEnvironmentEntry(entry))
    return {
      args: [validExecutable, ...validRest],
      env: Object.fromEntries(envPairs),
      ...(Predicate.isNullish(workingDir) ? undefined : { workingDir }),
    }
  })

export const makeGuestEnvironment = (backend: GuestBackend): Effect.Effect<EnvironmentService> =>
  Effect.gen(function* () {
    const driverState = yield* makeDriverState()

    const probe = (
      flag: string,
      path: string,
    ): Effect.Effect<boolean, UnkernelError | ExecutionError | ValidationError> =>
      Effect.gen(function* () {
        yield* validatePath(path)
        const result = yield* backend.execute({ args: ['test', flag, path] })
        if (result.exitCode !== successfulExitCode && result.exitCode !== falsePredicateExitCode) {
          return yield* new UnkernelError({ message: `Path probe failed: ${JSON.stringify(result)}` })
        }
        return result.exitCode === successfulExitCode
      })

    const assertWritablePath = (
      filePath: string,
    ): Effect.Effect<void, UnkernelError | ExecutionError | ValidationError> =>
      Effect.gen(function* () {
        yield* validatePath(filePath)
        const exists = yield* probe('-d', posixDirname(filePath))
        if (!exists) {
          yield* new UnkernelError({ message: `Parent directory does not exist: ${filePath}` })
        }
      })

    const driverHost: DriverHost = {
      run: backend.execute,
      runCleanup: backend.executeCleanup,
      state: driverState,
      writeExecutable: (filePath, bytes) => backend.writeRaw(filePath, bytes, driverFileMode),
    }

    const service: EnvironmentService = {
      installDriver: (executable) => stageAndInstallDriver(driverHost, executable),
      makeTerminal: (command, options) =>
        prepareCommand(command).pipe(Effect.andThen(openTerminalSession(driverHost, command, options))),
      pathKind: (path) =>
        Effect.gen(function* () {
          if (yield* probe('-L', path)) {
            return 'symlink'
          }
          if (yield* probe('-f', path)) {
            return 'file'
          }
          if (yield* probe('-d', path)) {
            return 'directory'
          }
          if (!(yield* probe('-e', path))) {
            return 'missing'
          }
          return 'other'
        }),
      readFile: (path) => backend.readRaw(path),
      readSymlink: (path) =>
        Effect.gen(function* () {
          yield* validatePath(path)
          const result = yield* backend.execute({ args: ['readlink', '--', path] })
          if (
            result.exitCode !== successfulExitCode ||
            String.isNonEmpty(result.stderr) ||
            !result.stdout.endsWith('\n')
          ) {
            return yield* new UnkernelError({ message: `Symbolic link read failed: ${JSON.stringify(result)}` })
          }
          return result.stdout.slice(startIndex, -trailingNewlineLength)
        }),
      run: (command) => backend.execute(command),
      snapshot: (paths) => captureSnapshot(driverHost, paths),
      withTerminal: (command, options, action) =>
        Effect.scoped(service.makeTerminal(command, options).pipe(Effect.flatMap(action))),
      writeFile: (path, bytes) =>
        assertWritablePath(path).pipe(Effect.andThen(backend.writeRaw(path, bytes, regularFileMode))),
    }

    return service
  })

export const installDriver = (
  environment: EnvironmentService,
  executable: Uint8Array,
): Effect.Effect<void, DriverInstallationError | ExecutionError | UnkernelError | ValidationError> =>
  environment.installDriver(executable)

export const makeTerminal = (
  environment: EnvironmentService,
  command: Command,
  options?: TerminalOptions,
): Effect.Effect<TerminalSession, TerminalOperationError, Scope.Scope> => environment.makeTerminal(command, options)

export const withTerminal = <A, E, R>(
  environment: EnvironmentService,
  spec: { command: Command; options?: TerminalOptions },
  action: (terminal: TerminalSession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | TerminalOperationError | TerminalError, R> =>
  environment.withTerminal(spec.command, spec.options, action)
