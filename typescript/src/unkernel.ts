import type { NodeServices } from '@effect/platform-node'
import { Effect, Layer, Predicate } from 'effect'
import type { Duration, Scope } from 'effect'

import { Environment, makeGuestEnvironment, parseFileLocation, prepareCommand } from './environment.ts'
import type { Command, EnvironmentService, GuestBackend, Result } from './environment.ts'
import { ExecutionError } from './errors/execution-error.ts'
import { UnkernelError } from './errors/unkernel-error.ts'
import type { ValidationError } from './errors/validation-error.ts'
import { decodeSingleFileTar, encodeSingleFileTar } from './tar.ts'
import { UnkernelHost, UnkernelHostLive } from './unkernel-host.ts'
import type { HostVmSession, PreparedUnkernelImage, UnkernelOptions } from './unkernel-host.ts'

export { UnkernelHost, UnkernelHostLayer, UnkernelHostLive } from './unkernel-host.ts'
export type {
  HostExecParams,
  HostExecResult,
  HostVmSession,
  PreparedUnkernelImage,
  UnkernelHostService,
  UnkernelOptions,
} from './unkernel-host.ts'

const commandTimeout = '60 seconds'
const commandTimeoutMs = 60_000
const cleanupTimeout = '30 seconds'
const cleanupTimeoutMs = 30_000
const successfulExitCode = 0
const textDecoder = new TextDecoder()

const makeVmBackend = (session: HostVmSession): GuestBackend => {
  const executeWithTimeout = (
    command: Command,
    timeout: Duration.Input,
    timeoutMs: number,
  ): Effect.Effect<Result, ExecutionError | ValidationError> =>
    Effect.gen(function* () {
      const prepared = yield* prepareCommand(command)
      const result = yield* session
        .exec({
          args: prepared.args,
          ...(Predicate.isString(prepared.workingDir) ? { cwd: prepared.workingDir } : undefined),
          env: prepared.env,
          timeoutMs,
        })
        .pipe(
          Effect.timeout(timeout),
          Effect.mapError((cause) => new ExecutionError({ cause, stderr: '', stdout: '' })),
        )
      const stdout = textDecoder.decode(result.stdout)
      const stderr = textDecoder.decode(result.stderr)
      if (Predicate.isNullish(result.exitCode)) {
        return yield* new ExecutionError({
          cause: new UnkernelError({ message: `Guest process ended by signal ${String(result.signal)}` }),
          stderr,
          stdout,
        })
      }
      return { exitCode: result.exitCode, stderr, stdout }
    })

  return {
    execute: (command) => executeWithTimeout(command, commandTimeout, commandTimeoutMs),
    executeCleanup: (command) => executeWithTimeout(command, cleanupTimeout, cleanupTimeoutMs),
    readRaw: (filePath) =>
      Effect.gen(function* () {
        const { directory, name } = yield* parseFileLocation(filePath)
        const result = yield* session
          .exec({
            args: ['tar', '-c', '--no-recursion', '-f', '-', '-C', directory, '--', name],
            timeoutMs: commandTimeoutMs,
          })
          .pipe(
            Effect.timeout(commandTimeout),
            Effect.mapError((cause) =>
              cause instanceof UnkernelError ? cause : new UnkernelError({ message: 'Guest file read timed out' }),
            ),
          )
        if (result.exitCode !== successfulExitCode) {
          return yield* new UnkernelError({
            message: `Guest file read failed: ${textDecoder.decode(result.stderr)}`,
          })
        }
        return yield* decodeSingleFileTar(result.stdout)
      }),
    writeRaw: (filePath, bytes, mode) =>
      Effect.gen(function* () {
        const { directory, name } = yield* parseFileLocation(filePath)
        const archive = encodeSingleFileTar(name, bytes, mode)
        const result = yield* session
          .exec({
            args: ['tar', '-x', '-p', '--no-same-owner', '-f', '-', '-C', directory],
            stdin: archive,
            timeoutMs: commandTimeoutMs,
          })
          .pipe(
            Effect.timeout(commandTimeout),
            Effect.mapError((cause) =>
              cause instanceof UnkernelError ? cause : new UnkernelError({ message: 'Guest file write timed out' }),
            ),
          )
        if (result.exitCode !== successfulExitCode) {
          yield* new UnkernelError({
            message: `Guest file write failed: ${textDecoder.decode(result.stderr)}`,
          })
        }
      }),
  }
}

export const prepareImage = (
  options?: UnkernelOptions,
): Effect.Effect<PreparedUnkernelImage, UnkernelError | ValidationError, UnkernelHost> =>
  Effect.gen(function* () {
    const host = yield* UnkernelHost
    return yield* host.prepare(options)
  })

export const closeHosts: Effect.Effect<void, never, UnkernelHost> = Effect.gen(function* () {
  const host = yield* UnkernelHost
  yield* host.closeAll()
})

export const makeEnvironment = (
  options?: UnkernelOptions,
): Effect.Effect<EnvironmentService, UnkernelError | ValidationError, Scope.Scope | UnkernelHost> =>
  Effect.gen(function* () {
    const host = yield* UnkernelHost
    const session = yield* host.open(options)
    return yield* makeGuestEnvironment(makeVmBackend(session))
  })

export const withEnvironment = <A, E, R>(
  action: (environment: EnvironmentService) => Effect.Effect<A, E, R>,
  options?: UnkernelOptions,
): Effect.Effect<A, E | UnkernelError | ValidationError, Exclude<R, Scope.Scope> | UnkernelHost> =>
  Effect.scoped(makeEnvironment(options).pipe(Effect.flatMap(action)))

export const environmentLayer = (
  options?: UnkernelOptions,
): Layer.Layer<Environment, UnkernelError | ValidationError, UnkernelHost> =>
  Layer.effect(Environment, makeEnvironment(options))

export const environmentLayerLive = (
  options?: UnkernelOptions,
): Layer.Layer<Environment | UnkernelHost | NodeServices.NodeServices, UnkernelError | ValidationError> =>
  environmentLayer(options).pipe(
    // oxlint-disable-next-line rules/no-effect-provide -- Live composition root wiring UnkernelHostLive into environmentLayer.
    Layer.provideMerge(UnkernelHostLive),
  )
