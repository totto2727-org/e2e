import { describe, expect, it } from '@effect/vitest'
import {
  ExecutionError,
  UnkernelError,
  UnkernelHost,
  ValidationError,
  makeEnvironment,
  withEnvironment,
} from '@totto2727/caseyard'
import type { HostExecParams, HostExecResult, UnkernelHostService } from '@totto2727/caseyard'
import { Effect, Exit, Fiber, Layer, Predicate } from 'effect'

const textEncoder = new TextEncoder()

const makeMockHostLayer = (
  onExec: (params: HostExecParams) => Effect.Effect<HostExecResult, UnkernelError>,
): Layer.Layer<UnkernelHost> => {
  const service: UnkernelHostService = {
    closeAll: () => Effect.void,
    open: () =>
      Effect.succeed({
        exec: onExec,
        restoreMs: 1,
        vmId: 'mock-vm-1',
      }),
    prepare: () =>
      Effect.succeed({
        erofsCacheHit: true,
        erofsHash: 'a'.repeat(64),
        erofsPath: '/tmp/mock.erofs',
        snapshotCacheHit: true,
        snapshotHash: 'b'.repeat(64),
        snapshotPath: '/tmp/mock.ukram',
      }),
  }
  return Layer.succeed(UnkernelHost, service)
}

describe('command execution contract', () => {
  it.effect('preserves argv boundaries, empty arguments, workingDir, and last-entry-wins env', () =>
    Effect.gen(function* () {
      const seen: HostExecParams[] = []
      const hostLayer = makeMockHostLayer((params) => {
        seen.push(params)
        return Effect.succeed({
          exitCode: 7,
          signal: undefined,
          stderr: textEncoder.encode('diag\n'),
          stdout: textEncoder.encode('out\n'),
        })
      })
      const result = yield* withEnvironment((env) =>
        env.run({
          args: ['sh', '-c', 'echo "$1"', 'caseyard', '', '$HOME; literal'],
          env: ['MODE=first', 'MODE=second=value', 'EMPTY='],
          workingDir: '/home/user/work dir',
        }),
      ).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(result).toStrictEqual({ exitCode: 7, stderr: 'diag\n', stdout: 'out\n' })
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({
        args: ['sh', '-c', 'echo "$1"', 'caseyard', '', '$HOME; literal'],
        cwd: '/home/user/work dir',
        env: { EMPTY: '', MODE: 'second=value' },
      })
    }),
  )

  it.effect('rejects invalid commands with ValidationError before invoking host', () =>
    Effect.gen(function* () {
      const invoked: HostExecParams[] = []
      const hostLayer = makeMockHostLayer((params) => {
        invoked.push(params)
        return Effect.succeed({ exitCode: 0, signal: undefined, stderr: new Uint8Array(), stdout: new Uint8Array() })
      })
      const invalidCommands = [
        { args: [] },
        { args: [''] },
        { args: ['echo\0bad'] },
        { args: ['echo', 'arg\0bad'] },
        { args: ['echo'], workingDir: '' },
        { args: ['echo'], workingDir: '/tmp/\0bad' },
        { args: ['echo'], env: ['NO_EQUALS'] },
        { args: ['echo'], env: ['=missing-name'] },
        { args: ['echo'], env: ['A=bad\0val'] },
      ]
      const failures = yield* withEnvironment((env) =>
        Effect.forEach(invalidCommands, (cmd) => Effect.flip(env.run(cmd))),
      ).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(invoked).toHaveLength(0)
      failures.forEach((error) => {
        expect(error).toBeInstanceOf(ValidationError)
      })
    }),
  )
})

describe('command signals and interruption', () => {
  it.effect('preserves partial stdout and stderr in ExecutionError on guest signal termination', () =>
    Effect.gen(function* () {
      const hostLayer = makeMockHostLayer(() =>
        Effect.succeed({
          exitCode: undefined,
          signal: 9,
          stderr: textEncoder.encode('partial err'),
          stdout: textEncoder.encode('partial out'),
        }),
      )
      const failure = yield* withEnvironment((env) => Effect.flip(env.run({ args: ['killed'] }))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(failure).toBeInstanceOf(ExecutionError)
      if (failure instanceof ExecutionError) {
        expect(failure.stdout).toBe('partial out')
        expect(failure.stderr).toBe('partial err')
        expect(failure.cause).toBeInstanceOf(UnkernelError)
      }
    }),
  )

  it.effect('interrupts running guest commands cleanly via Fiber interruption', () =>
    Effect.gen(function* () {
      const closed: string[] = []
      const service: UnkernelHostService = {
        closeAll: () => Effect.void,
        open: () =>
          Effect.acquireRelease(
            Effect.succeed({
              exec: () => Effect.never,
              restoreMs: 1,
              vmId: 'interrupt-vm',
            }),
            ({ vmId }) =>
              Effect.sync(() => {
                closed.push(vmId)
              }),
          ),
        prepare: () => Effect.fail(new UnkernelError({ message: 'unused' })),
      }
      const hostLayer = Layer.succeed(UnkernelHost, service)
      const program = Effect.scoped(
        Effect.gen(function* () {
          const env = yield* makeEnvironment()
          return yield* env.run({ args: ['sleep', '60'] })
        }),
      ).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      const fiber = yield* Effect.forkChild(program)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(Predicate.isNotNullish(closed[0])).toBe(true)
    }),
  )
})
