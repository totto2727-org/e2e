import { NodeServices } from '@effect/platform-node'
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Path,
  Predicate,
  Queue,
  Ref,
  Result,
  Scope,
  Stream,
} from 'effect'
import type { Cause } from 'effect'
import { Base64 } from 'effect/encoding'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

import { UnkernelError } from './errors/unkernel-error.ts'
import type { ValidationError } from './errors/validation-error.ts'
import { decodePreparedUnkernelImageJson } from './schema.ts'
import { buildCommonCliArgs, normalizeHostOptions } from './unkernel-options.ts'
import type { NormalizedHostOptions, PreparedUnkernelImage, UnkernelOptions } from './unkernel-options.ts'

export type { NormalizedHostOptions, PreparedUnkernelImage, UnkernelOptions } from './unkernel-options.ts'

type SpawnerService = Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
type PendingMap = Map<number, Deferred.Deferred<Record<string, unknown>, UnkernelError>>

const maxStderrChars = 16_384
const shutdownTimeout = '5 seconds'
const vmCloseTimeout = '30 seconds'
const forceKillGrace = '1 second'
const initialRequestId = 1
const requestIdStep = 1
const lastLineIndex = -1
const successfulExitCode = 0
const textEncoder = new TextEncoder()

export interface HostExecParams {
  args: Readonly<string[]>
  cwd?: string
  user?: string
  env?: Record<string, string>
  stdin?: Uint8Array
  timeoutMs?: number
}

export interface HostExecResult {
  exitCode: number | undefined
  signal: number | undefined
  stdout: Uint8Array
  stderr: Uint8Array
}

export interface HostVmSession {
  vmId: string
  restoreMs: number
  exec: (params: HostExecParams) => Effect.Effect<HostExecResult, UnkernelError>
}

export interface UnkernelHostService {
  prepare: (options?: UnkernelOptions) => Effect.Effect<PreparedUnkernelImage, UnkernelError | ValidationError>
  open: (options?: UnkernelOptions) => Effect.Effect<HostVmSession, UnkernelError | ValidationError, Scope.Scope>
  closeAll: () => Effect.Effect<void>
}

export class UnkernelHost extends Context.Service<UnkernelHost, UnkernelHostService>()(
  '@totto2727/caseyard/UnkernelHost',
) {}

const appendBoundedTail = (current: string, chunk: string): string => {
  const combined = `${current}${chunk}`
  return combined.length > maxStderrChars ? combined.slice(-maxStderrChars) : combined
}

const decodeBase64Bytes = (encoded: string): Effect.Effect<Uint8Array, UnkernelError> => {
  const decoded = Base64.decode(encoded)
  return Result.isSuccess(decoded)
    ? Effect.succeed(decoded.success)
    : Effect.fail(new UnkernelError({ message: 'Invalid base64 payload from host daemon' }))
}

interface DaemonHandle {
  isAlive: () => Effect.Effect<boolean>
  openVm: () => Effect.Effect<{ vmId: string; restoreMs: number }, UnkernelError>
  exec: (vmId: string, params: HostExecParams) => Effect.Effect<HostExecResult, UnkernelError>
  closeVm: (vmId: string) => Effect.Effect<void, UnkernelError>
  shutdown: () => Effect.Effect<void>
}

interface DaemonRuntime {
  closedRef: Ref.Ref<boolean>
  closeScope: Effect.Effect<void>
  failAll: (reason: UnkernelError) => Effect.Effect<void>
  killProcess: Effect.Effect<void>
  nextIdRef: Ref.Ref<number>
  pendingRef: Ref.Ref<PendingMap>
  ready: Deferred.Deferred<undefined, UnkernelError>
  stdinQueue: Queue.Queue<Uint8Array, Cause.Done>
}

const decodeExecResponse = (response: Record<string, unknown>): Effect.Effect<HostExecResult, UnkernelError> =>
  Effect.gen(function* () {
    const { stderrBase64, stdoutBase64 } = response
    if (!Predicate.isString(stdoutBase64) || !Predicate.isString(stderrBase64)) {
      return yield* new UnkernelError({ message: 'Invalid exec response from caseyard-host-driver-unkernel' })
    }
    const [stdout, stderr] = yield* Effect.all([decodeBase64Bytes(stdoutBase64), decodeBase64Bytes(stderrBase64)])
    return {
      exitCode: Predicate.isNumber(response['exitCode']) ? response['exitCode'] : undefined,
      signal: Predicate.isNumber(response['signal']) ? response['signal'] : undefined,
      stderr,
      stdout,
    }
  })

const dispatchDaemonPayload = (runtime: DaemonRuntime, payload: Record<string, unknown>): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!(yield* Deferred.isDone(runtime.ready)) && payload['ready'] === true) {
      yield* Deferred.succeed(runtime.ready, undefined).pipe(Effect.ignore)
      return
    }
    const { id } = payload
    if (!Predicate.isNumber(id)) {
      return
    }
    const entry = yield* Ref.modify(runtime.pendingRef, (current) => {
      const found = current.get(id)
      if (Predicate.isNullish(found)) {
        return [undefined, current] as const
      }
      const next = new Map(current)
      next.delete(id)
      return [found, next] as const
    })
    if (Predicate.isNotNullish(entry)) {
      yield* Deferred.succeed(entry, payload).pipe(Effect.ignore)
    }
  })

const handleDaemonLine = (runtime: DaemonRuntime, line: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const trimmed = line.trim()
    if (!trimmed) {
      return
    }
    const parsed = yield* Effect.try({
      catch: () => new UnkernelError({ message: `Invalid host JSON: ${trimmed}` }),
      try: () => JSON.parse(trimmed) as unknown,
    }).pipe(Effect.result)
    if (Result.isFailure(parsed)) {
      yield* runtime.failAll(parsed.failure)
      yield* runtime.killProcess
      return
    }
    if (!Predicate.isObject(parsed.success)) {
      yield* runtime.failAll(new UnkernelError({ message: `Invalid host message: ${trimmed}` }))
      yield* runtime.killProcess
      return
    }
    yield* dispatchDaemonPayload(runtime, parsed.success)
  })

const sendDaemonRequest = (
  runtime: DaemonRuntime,
  payload: Record<string, unknown>,
): Effect.Effect<Record<string, unknown>, UnkernelError> =>
  Effect.gen(function* () {
    if (yield* Ref.get(runtime.closedRef)) {
      return yield* new UnkernelError({ message: 'caseyard-host-driver-unkernel host is not running' })
    }
    const id = yield* Ref.getAndUpdate(runtime.nextIdRef, (current) => current + requestIdStep)
    const entry = yield* Deferred.make<Record<string, unknown>, UnkernelError>()
    yield* Ref.update(runtime.pendingRef, (current) => new Map([...current, [id, entry]]))
    const removePending = Ref.update(runtime.pendingRef, (current) => {
      const next = new Map(current)
      next.delete(id)
      return next
    })
    const offered = yield* Queue.offer(
      runtime.stdinQueue,
      textEncoder.encode(`${JSON.stringify({ ...payload, id })}\n`),
    )
    if (!offered) {
      yield* removePending
      return yield* new UnkernelError({ message: 'caseyard-host-driver-unkernel host is not running' })
    }
    const response = yield* Deferred.await(entry).pipe(Effect.onInterrupt(() => removePending))
    if (response['ok'] !== true) {
      const message = Predicate.isString(response['error']) ? response['error'] : 'Host request failed'
      return yield* new UnkernelError({ message })
    }
    return response
  })

const makeDaemonHandle = (runtime: DaemonRuntime): DaemonHandle => ({
  closeVm: (vmId) =>
    Ref.get(runtime.closedRef).pipe(
      Effect.flatMap((closed) =>
        closed ? Effect.void : sendDaemonRequest(runtime, { op: 'close', vmId }).pipe(Effect.asVoid),
      ),
    ),
  exec: (vmId, params) =>
    sendDaemonRequest(runtime, {
      args: [...params.args],
      ...(Predicate.isString(params.cwd) ? { cwd: params.cwd } : undefined),
      ...(Predicate.isNotNullish(params.env) ? { env: params.env } : undefined),
      op: 'exec',
      ...(Predicate.isNotNullish(params.stdin) ? { stdinBase64: Base64.encode(params.stdin) } : undefined),
      ...(Predicate.isNumber(params.timeoutMs) ? { timeoutMs: params.timeoutMs } : undefined),
      ...(Predicate.isString(params.user) ? { user: params.user } : undefined),
      vmId,
    }).pipe(Effect.flatMap(decodeExecResponse)),
  isAlive: () => Ref.get(runtime.closedRef).pipe(Effect.map((closed) => !closed)),
  openVm: () =>
    Effect.gen(function* () {
      const response = yield* sendDaemonRequest(runtime, { op: 'open' })
      const { restoreMs, vmId } = response
      if (!Predicate.isString(vmId) || !Predicate.isNumber(restoreMs)) {
        return yield* new UnkernelError({ message: 'Invalid open response from caseyard-host-driver-unkernel' })
      }
      return { restoreMs, vmId }
    }),
  shutdown: () =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(runtime.closedRef))) {
        yield* sendDaemonRequest(runtime, { op: 'shutdown' }).pipe(
          Effect.timeout(shutdownTimeout),
          Effect.catchCause(() => runtime.killProcess),
        )
        yield* Ref.set(runtime.closedRef, true)
        yield* Queue.end(runtime.stdinQueue).pipe(Effect.ignore)
      }
      yield* runtime.closeScope
    }),
})

interface StartDaemonParams {
  onDead: Effect.Effect<void>
  options: NormalizedHostOptions
  spawner: SpawnerService
}

const startDaemon = ({ onDead, options, spawner }: StartDaemonParams): Effect.Effect<DaemonHandle, UnkernelError> =>
  Effect.gen(function* () {
    const daemonScope = yield* Scope.make()
    const closeDaemonScope = Scope.close(daemonScope, Exit.void)
    const args = ['serve', ...buildCommonCliArgs(options), '--pool-size', String(options.poolSize)]
    const command = ChildProcess.make(options.hostBinary, args, {
      forceKillAfter: forceKillGrace,
      stderr: 'pipe',
      stdin: 'pipe',
      stdout: 'pipe',
    })
    // oxlint-disable-next-line rules/no-effect-provide -- Bind pooled daemon subprocess lifetime to its dedicated scope so graceful shutdown runs before fiber interruption.
    const handle = yield* Scope.provide(daemonScope)(spawner.spawn(command)).pipe(
      Effect.tapError(() => closeDaemonScope),
      Effect.mapError(
        (cause) => new UnkernelError({ message: `caseyard-host-driver-unkernel host error: ${cause.message}` }),
      ),
    )

    const ready = yield* Deferred.make<undefined, UnkernelError>()
    const closedRef = yield* Ref.make(false)
    const stderrRef = yield* Ref.make('')
    const nextIdRef = yield* Ref.make(initialRequestId)
    const pendingRef = yield* Ref.make<PendingMap>(new Map())
    const stdinQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>()

    const failAll = (reason: UnkernelError): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Ref.set(closedRef, true)
        yield* onDead
        yield* Deferred.fail(ready, reason).pipe(Effect.ignore)
        const pending = yield* Ref.getAndSet(pendingRef, new Map() as PendingMap)
        yield* Effect.forEach(pending.values(), (entry) => Deferred.fail(entry, reason).pipe(Effect.ignore), {
          discard: true,
        })
        yield* Queue.end(stdinQueue).pipe(Effect.ignore)
      })

    const runtime: DaemonRuntime = {
      closedRef,
      closeScope: closeDaemonScope,
      failAll,
      killProcess: handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore),
      nextIdRef,
      pendingRef,
      ready,
      stdinQueue,
    }

    yield* Stream.fromQueue(stdinQueue).pipe(
      Stream.run(handle.stdin),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(daemonScope),
    )
    const stderrFiber = yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => Ref.update(stderrRef, (current) => appendBoundedTail(current, chunk))),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(daemonScope),
    )
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => handleDaemonLine(runtime, line)),
      Effect.catchCause(() => Effect.void),
      Effect.forkIn(daemonScope),
    )
    yield* handle.exitCode.pipe(
      Effect.flatMap((exitCode) =>
        Fiber.await(stderrFiber).pipe(
          Effect.timeout('200 millis'),
          Effect.ignore,
          Effect.andThen(Ref.get(stderrRef)),
          Effect.flatMap((rawStderr) => {
            const stderr = rawStderr.trim()
            const detail = stderr ? `: ${stderr}` : ''
            return failAll(
              new UnkernelError({
                message: `caseyard-host-driver-unkernel host exited (code=${String(exitCode)})${detail}`,
              }),
            )
          }),
        ),
      ),
      Effect.catchCause(() =>
        failAll(new UnkernelError({ message: 'caseyard-host-driver-unkernel host exited unexpectedly' })),
      ),
      Effect.forkIn(daemonScope),
    )

    yield* Deferred.await(ready).pipe(Effect.tapError(() => closeDaemonScope))
    return makeDaemonHandle(runtime)
  })

const runPrepare = (
  spawner: SpawnerService,
  options: NormalizedHostOptions,
): Effect.Effect<PreparedUnkernelImage, UnkernelError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const command = ChildProcess.make(options.hostBinary, ['prepare', ...buildCommonCliArgs(options)], {
        forceKillAfter: forceKillGrace,
        stderr: 'pipe',
        stdin: 'ignore',
        stdout: 'pipe',
      })
      const handle = yield* spawner
        .spawn(command)
        .pipe(
          Effect.mapError(
            (cause) => new UnkernelError({ message: `caseyard-host-driver-unkernel prepare failed: ${cause.message}` }),
          ),
        )
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.mapError(
          (cause) => new UnkernelError({ message: `caseyard-host-driver-unkernel prepare failed: ${cause.message}` }),
        ),
      )
      if (exitCode !== successfulExitCode) {
        return yield* new UnkernelError({
          message: `caseyard-host-driver-unkernel prepare exited ${String(exitCode)}: ${stderr.trim()}`,
        })
      }
      const line = stdout.trim().split('\n').at(lastLineIndex) ?? ''
      return yield* decodePreparedUnkernelImageJson(line).pipe(
        Effect.mapError(
          () => new UnkernelError({ message: 'Malformed prepared image payload from caseyard-host-driver-unkernel' }),
        ),
      )
    }),
  )

export const makeUnkernelHost: Effect.Effect<
  UnkernelHostService,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path | Scope.Scope
> = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const pathService = yield* Path.Path
  const layerScope = yield* Scope.Scope
  const poolRef = yield* Ref.make<Map<string, Deferred.Deferred<DaemonHandle, UnkernelError>>>(new Map())

  const removeIfSame = (key: string, entry: Deferred.Deferred<DaemonHandle, UnkernelError>): Effect.Effect<void> =>
    Ref.update(poolRef, (current) => {
      if (current.get(key) !== entry) {
        return current
      }
      const next = new Map(current)
      next.delete(key)
      return next
    })

  const acquireDaemon = (options: NormalizedHostOptions): Effect.Effect<DaemonHandle, UnkernelError> =>
    Effect.gen(function* () {
      const key = JSON.stringify(options)
      const fresh = yield* Deferred.make<DaemonHandle, UnkernelError>()
      const claim = yield* Ref.modify<
        Map<string, Deferred.Deferred<DaemonHandle, UnkernelError>>,
        { entry: Deferred.Deferred<DaemonHandle, UnkernelError>; isOwner: boolean }
      >(poolRef, (current) => {
        const existing = current.get(key)
        if (Predicate.isNotNullish(existing)) {
          return [{ entry: existing, isOwner: false }, current]
        }
        return [{ entry: fresh, isOwner: true }, new Map([...current, [key, fresh]])]
      })
      if (claim.isOwner) {
        yield* startDaemon({ onDead: removeIfSame(key, fresh), options, spawner }).pipe(
          Effect.matchEffect({
            onFailure: (error) => removeIfSame(key, fresh).pipe(Effect.andThen(Deferred.fail(fresh, error))),
            onSuccess: (daemon) => Deferred.succeed(fresh, daemon),
          }),
          Effect.forkIn(layerScope),
        )
      }
      const daemon = yield* Deferred.await(claim.entry)
      if (!(yield* daemon.isAlive())) {
        yield* removeIfSame(key, claim.entry)
        return yield* acquireDaemon(options)
      }
      return daemon
    })

  const closeAll = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entries = yield* Ref.getAndSet(poolRef, new Map<string, Deferred.Deferred<DaemonHandle, UnkernelError>>())
      yield* Effect.forEach(
        entries.values(),
        (entry) =>
          Deferred.isDone(entry).pipe(
            Effect.flatMap((done) =>
              done
                ? Deferred.await(entry).pipe(
                    Effect.flatMap((daemon) => daemon.shutdown()),
                    Effect.ignore,
                  )
                : Effect.void,
            ),
          ),
        { concurrency: 'unbounded', discard: true },
      )
    })

  yield* Effect.addFinalizer(() => closeAll())

  return {
    closeAll,
    open: (options) =>
      Effect.gen(function* () {
        const normalized = yield* normalizeHostOptions(pathService, options)
        const daemon = yield* acquireDaemon(normalized)
        const opened = yield* Effect.acquireRelease(daemon.openVm(), ({ vmId }) =>
          daemon.closeVm(vmId).pipe(Effect.timeout(vmCloseTimeout), Effect.ignore),
        )
        return {
          exec: (params) => daemon.exec(opened.vmId, params),
          restoreMs: opened.restoreMs,
          vmId: opened.vmId,
        }
      }),
    prepare: (options) =>
      normalizeHostOptions(pathService, options).pipe(Effect.flatMap((normalized) => runPrepare(spawner, normalized))),
  }
})

export const UnkernelHostLayer: Layer.Layer<UnkernelHost, never, ChildProcessSpawner.ChildProcessSpawner | Path.Path> =
  Layer.effect(UnkernelHost, makeUnkernelHost)

export const UnkernelHostLive: Layer.Layer<UnkernelHost | NodeServices.NodeServices> = UnkernelHostLayer.pipe(
  // oxlint-disable-next-line rules/no-effect-provide -- Live composition root wiring NodeServices into UnkernelHostLayer.
  Layer.provideMerge(NodeServices.layer),
)
