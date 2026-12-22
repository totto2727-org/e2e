import { describe, expect, it } from '@effect/vitest'
import {
  ExecutionError,
  UnkernelError,
  UnkernelHostLayer,
  ValidationError,
  makeEnvironment,
  prepareImage,
  withEnvironment,
} from '@totto2727/caseyard'
import type { UnkernelHost } from '@totto2727/caseyard'
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Path,
  Predicate,
  Queue,
  Schema,
  Sink,
  Stream,
} from 'effect'
import type { Cause } from 'effect'
import { Base64 } from 'effect/encoding'
import { ChildProcessSpawner } from 'effect/process'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

interface FakeDaemonConfig {
  mode: 'corrupt-json' | 'crash-exec' | 'signal-exec' | 'bad-archive' | 'slow-ready'
  onSpawn?: () => void
}

interface FakeDaemonChannels {
  config: FakeDaemonConfig
  exitDeferred: Deferred.Deferred<ChildProcessSpawner.ExitCode>
  nextVmRef: { current: number }
  pushStdout: (line: string) => Effect.Effect<void>
  stderrQueue: Queue.Queue<Uint8Array, Cause.Done>
  stdoutQueue: Queue.Queue<Uint8Array, Cause.Done>
}

const handleExecOp = (channels: FakeDaemonChannels, id: number): Effect.Effect<void> => {
  if (channels.config.mode === 'corrupt-json') {
    return channels.pushStdout('NOT_JSON_LINE')
  }
  if (channels.config.mode === 'crash-exec') {
    return Effect.gen(function* () {
      yield* Queue.offer(channels.stderrQueue, textEncoder.encode('simulated daemon crash\n'))
      yield* Queue.end(channels.stderrQueue).pipe(Effect.ignore)
      yield* Deferred.succeed(channels.exitDeferred, ChildProcessSpawner.ExitCode(42)).pipe(Effect.ignore)
      yield* Queue.end(channels.stdoutQueue).pipe(Effect.ignore)
    })
  }
  if (channels.config.mode === 'signal-exec') {
    return channels.pushStdout(
      JSON.stringify({
        id,
        ok: true,
        signal: 9,
        stderrBase64: Base64.encode('partial err'),
        stdoutBase64: Base64.encode('partial out'),
      }),
    )
  }
  const stdoutText = channels.config.mode === 'bad-archive' ? 'not a valid tar archive' : 'ok\n'
  return channels.pushStdout(
    JSON.stringify({ exitCode: 0, id, ok: true, stderrBase64: '', stdoutBase64: Base64.encode(stdoutText) }),
  )
}

const dispatchDaemonOp = (channels: FakeDaemonChannels, id: number, op: string): Effect.Effect<void> => {
  if (op === 'shutdown') {
    return Effect.gen(function* () {
      yield* channels.pushStdout(JSON.stringify({ id, ok: true }))
      yield* Deferred.succeed(channels.exitDeferred, ChildProcessSpawner.ExitCode(0)).pipe(Effect.ignore)
      yield* Queue.end(channels.stdoutQueue).pipe(Effect.ignore)
    })
  }
  if (op === 'open') {
    const vmId = `vm-${String(channels.nextVmRef.current)}`
    channels.nextVmRef.current += 1
    return channels.pushStdout(JSON.stringify({ id, ok: true, restoreMs: 1, vmId }))
  }
  if (op === 'close') {
    return channels.pushStdout(JSON.stringify({ id, ok: true }))
  }
  return op === 'exec' ? handleExecOp(channels, id) : Effect.void
}

const handleRequestLine = (channels: FakeDaemonChannels, line: string): Effect.Effect<void> => {
  const trimmed = line.trim()
  if (!trimmed) {
    return Effect.void
  }
  return Effect.option(decodeJson(trimmed)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (parsed) => {
          if (!Predicate.isObject(parsed)) {
            return Effect.void
          }
          const { id, op } = parsed
          return Predicate.isNumber(id) && Predicate.isString(op) ? dispatchDaemonOp(channels, id, op) : Effect.void
        },
      }),
    ),
  )
}

const makeFakeSpawnerLayer = (config: FakeDaemonConfig): Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        config.onSpawn?.()
        const stdoutQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        const stderrQueue = yield* Queue.unbounded<Uint8Array, Cause.Done>()
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>()
        const pushStdout = (line: string): Effect.Effect<void> =>
          Queue.offer(stdoutQueue, textEncoder.encode(`${line}\n`)).pipe(Effect.asVoid)
        const channels: FakeDaemonChannels = {
          config,
          exitDeferred,
          nextVmRef: { current: 1 },
          pushStdout,
          stderrQueue,
          stdoutQueue,
        }
        const sendReady = pushStdout(JSON.stringify({ ready: true }))
        yield* config.mode === 'slow-ready'
          ? Effect.sleep(Duration.millis(120)).pipe(Effect.andThen(sendReady), Effect.forkScoped)
          : sendReady

        const stdinSink = Sink.forEach<Uint8Array, undefined, never, never>((chunk) =>
          Effect.forEach(textDecoder.decode(chunk).split('\n'), (line) => handleRequestLine(channels, line), {
            discard: true,
          }).pipe(Effect.as(undefined)),
        )

        return ChildProcessSpawner.makeHandle({
          all: Stream.empty,
          exitCode: Deferred.await(exitDeferred),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          isRunning: Deferred.isDone(exitDeferred).pipe(Effect.map((done) => !done)),
          kill: () =>
            Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(137)).pipe(
              Effect.andThen(Queue.end(stdoutQueue)),
              Effect.asVoid,
            ),
          pid: ChildProcessSpawner.ProcessId(1234),
          stderr: Stream.fromQueue(stderrQueue),
          stdin: stdinSink,
          stdout: Stream.fromQueue(stdoutQueue),
          unref: Effect.succeed(Effect.void),
        })
      }),
    ),
  )

const makeTestHostLayer = (
  config: FakeDaemonConfig,
): Layer.Layer<UnkernelHost | ChildProcessSpawner.ChildProcessSpawner | Path.Path> =>
  UnkernelHostLayer.pipe(
    // oxlint-disable-next-line rules/no-effect-provide -- Test harness wires fake ChildProcessSpawner into UnkernelHostLayer.
    Layer.provideMerge(makeFakeSpawnerLayer(config)),
    // oxlint-disable-next-line rules/no-effect-provide -- Test harness wires Path.layer into UnkernelHostLayer.
    Layer.provideMerge(Path.layer),
  )

describe('unkernel host protocol and option validation', () => {
  it.effect('rejects conflicting image sources and negative integer options with ValidationError', () =>
    Effect.gen(function* () {
      const hostLayer = makeTestHostLayer({ mode: 'slow-ready' })
      const conflicting = yield* Effect.flip(prepareImage({ distroFile: '/tmp/a.erofs', flakeDir: '/tmp/flake' })).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      const badMem = yield* Effect.flip(prepareImage({ memoryMiB: -1 })).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect([conflicting instanceof ValidationError, badMem instanceof ValidationError]).toStrictEqual([true, true])
    }),
  )

  it.live('fails fast on corrupt NDJSON and surfaces stderr on unexpected daemon exit', () =>
    Effect.gen(function* () {
      const corruptErr = yield* withEnvironment((env) => Effect.flip(env.run({ args: ['echo', 'hi'] }))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(makeTestHostLayer({ mode: 'corrupt-json' })),
      )
      const crashErr = yield* withEnvironment((env) => Effect.flip(env.run({ args: ['echo', 'hi'] }))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(makeTestHostLayer({ mode: 'crash-exec' })),
      )
      expect(corruptErr).toBeInstanceOf(ExecutionError)
      expect(crashErr).toBeInstanceOf(ExecutionError)
      if (crashErr instanceof ExecutionError && crashErr.cause instanceof UnkernelError) {
        expect(crashErr.cause.message).toContain('simulated daemon crash')
      }
    }),
  )

  it.live('preserves partial stdout/stderr on signal termination and rejects invalid readFile archives', () =>
    Effect.gen(function* () {
      const sigErr = yield* withEnvironment((env) => Effect.flip(env.run({ args: ['killed'] }))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(makeTestHostLayer({ mode: 'signal-exec' })),
      )
      const archiveErr = yield* withEnvironment((env) => Effect.flip(env.readFile('/home/user/bad.bin'))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides fake UnkernelHost layer.
        Effect.provide(makeTestHostLayer({ mode: 'bad-archive' })),
      )
      expect(sigErr).toBeInstanceOf(ExecutionError)
      if (sigErr instanceof ExecutionError) {
        expect({ stderr: sigErr.stderr, stdout: sigErr.stdout }).toStrictEqual({
          stderr: 'partial err',
          stdout: 'partial out',
        })
      }
      expect(archiveErr).toBeInstanceOf(UnkernelError)
      expect(archiveErr.message).toContain('Expected one regular file')
    }),
  )

  it.live('interrupting one caller during shared daemon startup does not kill the daemon for a sibling caller', () =>
    Effect.gen(function* () {
      const spawns = { count: 0 }
      const sharedLayer = makeTestHostLayer({
        mode: 'slow-ready',
        onSpawn: () => {
          spawns.count += 1
        },
      })
      const runEcho = Effect.scoped(
        makeEnvironment({ flakeAttr: 'slow-ready' }).pipe(Effect.flatMap((env) => env.run({ args: ['ok'] }))),
      )
      const siblingResult = yield* Effect.gen(function* () {
        const firstFiber = yield* Effect.forkChild(runEcho)
        const secondFiber = yield* Effect.forkChild(runEcho)
        yield* Effect.sleep(Duration.millis(30))
        yield* Fiber.interrupt(firstFiber)
        const interrupted = yield* Fiber.await(firstFiber)
        expect(Exit.isFailure(interrupted)).toBe(true)
        return yield* Fiber.join(secondFiber)
      }).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a shared fake UnkernelHost layer.
        Effect.provide(sharedLayer),
      )
      expect(siblingResult).toStrictEqual({ exitCode: 0, stderr: '', stdout: 'ok\n' })
      expect(spawns.count).toBe(1)
    }),
  )
})
