import { describe, expect, it } from '@effect/vitest'
import { UnkernelError, UnkernelHost, ValidationError, withEnvironment } from '@totto2727/caseyard'
import type { HostExecParams, HostExecResult, UnkernelHostService } from '@totto2727/caseyard'
import { Effect, Layer } from 'effect'

const textEncoder = new TextEncoder()

const makeHostLayer = (
  onExec: (params: HostExecParams) => Effect.Effect<HostExecResult, UnkernelError>,
): Layer.Layer<UnkernelHost> => {
  const service: UnkernelHostService = {
    closeAll: () => Effect.void,
    open: () => Effect.succeed({ exec: onExec, restoreMs: 1, vmId: 'files-vm' }),
    prepare: () => Effect.fail(new UnkernelError({ message: 'unused' })),
  }
  return Layer.succeed(UnkernelHost, service)
}

const makeTarHost =
  (stored: Map<string, Uint8Array>): ((params: HostExecParams) => Effect.Effect<HostExecResult, UnkernelError>) =>
  (params) => {
    const [cmd, ...rest] = params.args
    if (cmd === 'test') {
      const [flag, target] = rest
      const ok =
        (flag === '-d' && (target === '/home/user' || target === '/dir')) ||
        (flag === '-L' && target === '/link') ||
        (flag === '-f' && target === '/file') ||
        (flag === '-e' && target === '/fifo')
      return Effect.succeed({
        exitCode: ok ? 0 : 1,
        signal: undefined,
        stderr: new Uint8Array(),
        stdout: new Uint8Array(),
      })
    }
    if (cmd === 'readlink' && rest[1] === '/link') {
      return Effect.succeed({
        exitCode: 0,
        signal: undefined,
        stderr: new Uint8Array(),
        stdout: textEncoder.encode('../target\n'),
      })
    }
    if (cmd === 'tar' && rest[0] === '-x' && params.stdin instanceof Uint8Array) {
      stored.set('latest', params.stdin)
      return Effect.succeed({ exitCode: 0, signal: undefined, stderr: new Uint8Array(), stdout: new Uint8Array() })
    }
    if (cmd === 'tar' && rest[0] === '-c') {
      return Effect.succeed({
        exitCode: 0,
        signal: undefined,
        stderr: new Uint8Array(),
        stdout: stored.get('latest') ?? textEncoder.encode('not a tar archive'),
      })
    }
    return Effect.succeed({ exitCode: 1, signal: undefined, stderr: new Uint8Array(), stdout: new Uint8Array() })
  }

describe('tar single-file codec and guest file operations', () => {
  it.effect('roundtrips arbitrary binary bytes and long filenames (>100 bytes) via PAX header', () =>
    Effect.gen(function* () {
      const stored = new Map<string, Uint8Array>()
      const payload = new Uint8Array([0, 1, 10, 13, 127, 128, 254, 255])
      const longFile = `/home/user/${'a'.repeat(120)}.bin`
      const hostLayer = makeHostLayer(makeTarHost(stored))
      const observed = yield* withEnvironment((env) =>
        Effect.gen(function* () {
          yield* env.writeFile('/home/user/binary.dat', payload)
          const shortRead = yield* env.readFile('/home/user/binary.dat')
          yield* env.writeFile(longFile, payload)
          const longRead = yield* env.readFile(longFile)
          return { longRead, shortRead }
        }),
      ).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(observed).toStrictEqual({ longRead: payload, shortRead: payload })
    }),
  )

  it.effect('rejects corrupt tar archives with UnkernelError', () =>
    Effect.gen(function* () {
      const stored = new Map<string, Uint8Array>()
      const hostLayer = makeHostLayer(makeTarHost(stored))
      const failure = yield* withEnvironment((env) => Effect.flip(env.readFile('/home/user/corrupt.bin'))).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(failure).toBeInstanceOf(UnkernelError)
      expect(failure.message).toContain('Expected one regular file')
    }),
  )

  it.effect('classifies path kinds, reads symlinks, and rejects missing parents or non-file paths', () =>
    Effect.gen(function* () {
      const stored = new Map<string, Uint8Array>()
      const bytes = new Uint8Array([0, 255, 13, 10, 42])
      const hostLayer = makeHostLayer(makeTarHost(stored))
      const observed = yield* withEnvironment((env) =>
        Effect.gen(function* () {
          const kinds = yield* Effect.all([
            env.pathKind('/link'),
            env.pathKind('/file'),
            env.pathKind('/dir'),
            env.pathKind('/missing'),
            env.pathKind('/fifo'),
          ])
          const linkTarget = yield* env.readSymlink('/link')
          const badWrite = yield* Effect.flip(env.writeFile('/missing/child', bytes))
          const badPath = yield* Effect.flip(env.readFile('/home/user/'))
          return { badPath, badWrite, kinds, linkTarget }
        }),
      ).pipe(
        // oxlint-disable-next-line rules/no-effect-provide -- Unit test provides a mock UnkernelHost layer.
        Effect.provide(hostLayer),
      )
      expect(observed.kinds).toStrictEqual(['symlink', 'file', 'directory', 'missing', 'other'])
      expect(observed.linkTarget).toBe('../target')
      expect(observed.badWrite).toBeInstanceOf(UnkernelError)
      expect(observed.badPath).toBeInstanceOf(ValidationError)
    }),
  )
})
