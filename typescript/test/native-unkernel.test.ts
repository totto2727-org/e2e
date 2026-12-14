// oxlint-disable-next-line rules/no-node-imports -- Resolving the local mock host script path requires node:path.
import nodePath from 'node:path'

import { afterAll, describe, expect, test } from '@effect/vitest'
import { DeadlineError, ExecutionError } from '@totto2727/caseyard'
import {
  UnkernelError,
  closeUnkernelHosts,
  prepareUnkernelImage,
  withUnkernelEnvironment,
} from '@totto2727/caseyard/unkernel'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

const mockHostBinary = nodePath.join(import.meta.dirname, 'mock-unkernel-host.ts')
const mockFlakeDir = '/tmp/caseyard-mock-flake'
const cancelDelayMs = 20

describe('unkernel option validation and cancellation', () => {
  test('rejects mutually exclusive flakeRef, flakeDir, and distroFile sources', async () => {
    const action = vi.fn<() => Promise<void>>()
    await expect(
      withUnkernelEnvironment(action, { distroFile: '/tmp/a.erofs', flakeDir: mockFlakeDir }),
    ).rejects.toThrow('Specify at most one of flakeRef, flakeDir, or distroFile')
    await expect(
      withUnkernelEnvironment(action, {
        flakeDir: mockFlakeDir,
        flakeRef: 'github:totto2727-org/unkernel-nixos/v0.2.0',
      }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(action).not.toHaveBeenCalled()
  })

  test('rejects invalid memoryMiB, cpus, and NUL strings before starting a host', async () => {
    await expect(prepareUnkernelImage({ flakeDir: mockFlakeDir, memoryMiB: 16 })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ cpus: 0, flakeDir: mockFlakeDir })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ flakeDir: mockFlakeDir, user: 'bad\0user' })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ flakeAttr: '', flakeDir: mockFlakeDir })).rejects.toBeInstanceOf(TypeError)
  })

  test('propagates an already aborted signal without invoking the callback', async () => {
    const reason = new DeadlineError()
    const action = vi.fn<() => Promise<void>>()
    await expect(
      withUnkernelEnvironment(action, { flakeDir: mockFlakeDir, signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
  })
})

describe('unkernel host protocol and failure handling', () => {
  afterAll(async () => {
    await closeUnkernelHosts()
  })

  test('fails fast on corrupt NDJSON after ready and on unexpected daemon exit', async () => {
    await expect(
      withUnkernelEnvironment(async (env) => env.run({ args: ['echo', 'hi'] }), {
        flakeAttr: 'corrupt-json',
        flakeDir: mockFlakeDir,
        hostBinary: mockHostBinary,
      }),
    ).rejects.toBeInstanceOf(ExecutionError)

    await expect(
      withUnkernelEnvironment(async (env) => env.run({ args: ['echo', 'hi'] }), {
        flakeAttr: 'crash-exec',
        flakeDir: mockFlakeDir,
        hostBinary: mockHostBinary,
      }),
    ).rejects.toBeInstanceOf(ExecutionError)
  })

  test('preserves partial stdout/stderr on signal termination and rejects invalid readFile archives', async () => {
    expect.hasAssertions()
    await withUnkernelEnvironment(
      async (env) => {
        const failure: unknown = await env.run({ args: ['true'] }).catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(ExecutionError)
        expect(failure).toMatchObject({
          cause: new UnkernelError('Guest process ended by signal 9'),
          partialResult: { stderr: 'partial err', stdout: 'partial out' },
        })
      },
      { flakeAttr: 'signal-exec', flakeDir: mockFlakeDir, hostBinary: mockHostBinary },
    )

    await withUnkernelEnvironment(
      async (env) => {
        await expect(env.readFile('/home/user/file')).rejects.toThrow('Unexpected end of data')
      },
      { flakeAttr: 'bad-archive', flakeDir: mockFlakeDir, hostBinary: mockHostBinary },
    )
  })

  test('combines callback failure and closeVm failure into AggregateError', async () => {
    // oxlint-disable-next-line rules/require-tagged-error -- Test asserts native callback error is combined with cleanup error in AggregateError.
    const callbackFailure = new Error('callback boom')
    await expect(
      withUnkernelEnvironment(
        () => {
          throw callbackFailure
        },
        { flakeAttr: 'fail-close', flakeDir: mockFlakeDir, hostBinary: mockHostBinary },
      ),
    ).rejects.toBeInstanceOf(AggregateError)
  })

  test('cancelling one caller during shared daemon startup does not kill the daemon for a sibling caller', async () => {
    const controller = new AbortController()
    const reason = new DeadlineError()
    const first = withUnkernelEnvironment(async (env) => env.run({ args: ['true'] }), {
      flakeAttr: 'slow-ready',
      flakeDir: mockFlakeDir,
      hostBinary: mockHostBinary,
      signal: controller.signal,
    })
    const second = withUnkernelEnvironment(async (env) => env.run({ args: ['true'] }), {
      flakeAttr: 'slow-ready',
      flakeDir: mockFlakeDir,
      hostBinary: mockHostBinary,
    })
    setTimeout(() => {
      controller.abort(reason)
    }, cancelDelayMs)
    await expect(first).rejects.toBe(reason)
    await expect(second).resolves.toStrictEqual({ exitCode: 0, stderr: '', stdout: 'ok\n' })
  })
})
