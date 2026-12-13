import { describe, expect, test } from '@effect/vitest'
import { DeadlineError, withEnvironment } from '@totto2727/caseyard'
import type { Command } from '@totto2727/caseyard'
import * as testcontainers from 'testcontainers'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

import { TestFailure, empty, failedAction, getBackend, noop, scoped } from './native-backend.ts'

const backend = getBackend()

describe('commands', () => {
  test.each<Command>([
    { args: [] },
    { args: [''] },
    { args: ['x\0'] },
    { args: ['x', '\0'] },
    { args: ['x'], workingDir: '\0' },
    { args: ['x'], env: ['A=\0'] },
    { args: ['x'], env: ['MISSING_EQUALS'] },
    { args: ['x'], env: ['=missing-name'] },
  ])('rejects invalid command before execution: %j', async (command) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(env.run(command)).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })

  test('nonzero application exit is a result with distinct streams', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ exitCode: 7, output: 'outerr', stderr: 'err', stdout: 'out' })
    await scoped(async (env) => {
      await expect(env.run({ args: ['tool'] })).resolves.toStrictEqual({ exitCode: 7, stderr: 'err', stdout: 'out' })
    })
  })

  test('preserves argv, empty arguments, working directory and environment values containing equals', async () => {
    await scoped(async (env) => {
      await env.run({ args: ['tool', '', 'a b'], env: ['A=two words', 'B=', 'C=a=b'], workingDir: '/work' })
    })
    expect(backend.container.exec).toHaveBeenCalledWith(['tool', '', 'a b'], {
      env: { A: 'two words', B: '', C: 'a=b' },
      workingDir: '/work',
    })
  })

  test('keeps special environment names and lets the last duplicate win', async () => {
    await scoped(async (env) => {
      await env.run({ args: ['tool'], env: ['__proto__=safe', 'constructor=value', 'A=old', 'A=new'] })
    })
    expect(backend.container.exec).toHaveBeenCalledWith(['tool'], {
      env: { A: 'new', ['__proto__']: 'safe', constructor: 'value' },
    })
  })
})

describe('command results', () => {
  test.each([-1, Number.NaN, 0.5])('rejects unavailable or invalid application exit code %j', async (exitCode) => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, exitCode, output: '' })
    await scoped(async (env) => {
      await expect(env.run({ args: ['tool'] })).rejects.toMatchObject({
        cause: { name: 'DockerError' },
        name: 'ExecutionError',
        partialResult: { stderr: '', stdout: '' },
      })
    })
  })

  test('infrastructure diagnostics never become child stderr or an application exit', async () => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'daemon failed', statusCode: 500 })
    backend.container.exec.mockRejectedValue(cause)
    await scoped(async (env) => {
      await expect(env.run({ args: ['tool'] })).rejects.toMatchObject({
        cause: { cause, name: 'DockerError', statusCode: 500 },
        name: 'ExecutionError',
        partialResult: { stderr: '', stdout: '' },
      })
    })
  })

  test('returns unexpected stderr unchanged for framework assertions', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, output: 'diagnostic', stderr: 'diagnostic' })
    await scoped(async (env) => {
      await expect(env.run({ args: ['tool'] })).resolves.toStrictEqual({ ...empty, stderr: 'diagnostic' })
    })
  })

  test('returns the decoded text supplied by Testcontainers without trimming', async () => {
    expect.hasAssertions()
    const stdout = '\uFEFFhéllo\n'
    backend.container.exec.mockResolvedValue({ ...empty, output: stdout, stdout })
    await scoped(async (env) => {
      await expect(env.run({ args: ['tool'] })).resolves.toStrictEqual({ ...empty, stdout })
    })
  })
})

describe('scope lifecycle', () => {
  test('assigns a fresh UUIDv4 ownership label to every container scope', async () => {
    const calls = [scoped(noop), scoped(noop)]
    const owners = backend.withLabels.mock.calls.map(([labels]) => labels['org.totto2727.e2e.owner'])
    await Promise.all(calls)
    const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    expect(owners).toStrictEqual([expect.stringMatching(uuidV4), expect.stringMatching(uuidV4)])
    expect(new Set(owners).size).toBe(2)
  })

  test('returns arbitrary callback results after cleanup and closes its signal', async () => {
    const value = { value: 42 }
    const callback: { signal: AbortSignal | undefined } = { signal: undefined }
    await expect(
      withEnvironment('local', async (env) => {
        const { signal } = env
        callback.signal = signal
        await noop()
        return value
      }),
    ).resolves.toBe(value)
    expect(callback.signal?.aborted).toBe(true)
    expect(backend.container.stop).toHaveBeenCalledWith({ remove: true, removeVolumes: true, timeout: 0 })
  })

  test.each([new TestFailure({ message: 'assertion failure' }), 'arbitrary failure', undefined])(
    'preserves callback rejection identity: %j',
    async (failure) => {
      await expect(withEnvironment('local', async () => failedAction(failure))).rejects.toBe(failure)
      expect(backend.container.stop).toHaveBeenCalledOnce()
    },
  )

  test('retains callback and cleanup failures together', async () => {
    const failure = new TestFailure({ message: 'callback failed' })
    const cleanup = new TestFailure({ message: 'cleanup failed' })
    backend.container.stop.mockRejectedValue(cleanup)
    await expect(withEnvironment('local', async () => failedAction(failure))).rejects.toMatchObject({
      errors: [failure, expect.objectContaining({ cause: cleanup, name: 'DockerError' })],
      name: 'AggregateError',
    })
  })

  test('reports cleanup failure alone', async () => {
    const cause = new TestFailure({ message: 'cleanup failed' })
    backend.container.stop.mockRejectedValue(cause)
    await expect(scoped(noop)).rejects.toMatchObject({ cause, name: 'DockerError' })
  })
})

describe('environment startup', () => {
  test.each(['', 'image\0name'])('rejects invalid image %j before startup', async (image) => {
    await expect(withEnvironment(image, noop)).rejects.toBeInstanceOf(TypeError)
    expect(backend.start).not.toHaveBeenCalled()
  })

  test('a pre-cancelled invocation never starts Testcontainers', async () => {
    const reason = Symbol('cancelled before setup')
    await expect(withEnvironment('local', noop, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(backend.start).not.toHaveBeenCalled()
  })

  test('startup failures retain their cause without invoking the callback', async () => {
    const cause = new TestFailure({ message: 'missing local image' })
    backend.start.mockRejectedValue(cause)
    const action = vi.fn<typeof noop>(noop)
    await expect(withEnvironment('missing', action)).rejects.toMatchObject({ cause, name: 'DockerError' })
    expect(action).not.toHaveBeenCalled()
  })
})

describe('environment cancellation', () => {
  test('cancellation reaches callback code and cleanup remains independent', async () => {
    expect.hasAssertions()
    const controller = new AbortController()
    const reason = new DOMException('cancelled by test', 'AbortError')
    await expect(
      withEnvironment(
        'local',
        async (env) => {
          controller.abort(reason)
          expect(env.signal.reason).toBe(reason)
          await noop()
        },
        controller.signal,
      ),
    ).rejects.toBe(reason)
    expect(backend.container.stop).toHaveBeenCalledOnce()
  })

  test('command timeout releases the scope even when Testcontainers exec never resolves', async () => {
    vi.useFakeTimers()
    backend.container.exec.mockReturnValue(Promise.withResolvers<never>().promise)
    const ready = Promise.withResolvers<true>()
    const execution = scoped(async (env) => {
      ready.resolve(true)
      await env.run({ args: ['sleep', 'infinity'] })
    })
    const advanceWhenReady = async (): Promise<void> => {
      await ready.promise
      await vi.advanceTimersByTimeAsync(60_000)
    }
    await Promise.all([
      expect(execution).rejects.toMatchObject({
        cause: { name: 'DeadlineError' },
        name: 'ExecutionError',
        partialResult: { stderr: '', stdout: '' },
      }),
      advanceWhenReady(),
    ])
    expect(backend.container.stop).toHaveBeenCalledOnce()
  })
})

describe('environment startup deadlines', () => {
  test('the startup wait has a deadline and removes a container that resolves late', async () => {
    vi.useFakeTimers()
    const starting = Promise.withResolvers<typeof backend.container>()
    backend.start.mockReturnValue(starting.promise)
    const action = vi.fn<typeof noop>(noop)
    await Promise.all([
      expect(withEnvironment('local', action)).rejects.toBeInstanceOf(DeadlineError),
      vi.advanceTimersByTimeAsync(60_000),
    ])
    expect(action).not.toHaveBeenCalled()
    starting.resolve(backend.container)
    await vi.advanceTimersByTimeAsync(0)
    expect(backend.container.stop).toHaveBeenCalledOnce()
  })

  test('late-start cleanup failures produce a Testcontainers diagnostic', async () => {
    vi.useFakeTimers()
    const starting = Promise.withResolvers<typeof backend.container>()
    backend.start.mockReturnValue(starting.promise)
    backend.container.stop.mockRejectedValue(new TestFailure({ message: 'late cleanup failed' }))
    const diagnostic = vi.spyOn(testcontainers.log, 'error').mockImplementation(() => {
      // Capture the diagnostic without emitting it.
    })
    await Promise.all([expect(scoped(noop)).rejects.toBeInstanceOf(DeadlineError), vi.advanceTimersByTimeAsync(60_000)])
    starting.resolve(backend.container)
    await vi.advanceTimersByTimeAsync(0)
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('Late-start container cleanup failed'), {
      containerId: 'case-container',
    })
  })
})

describe('environment cleanup and concurrency', () => {
  test('cleanup waiting has its own fresh 30-second budget', async () => {
    vi.useFakeTimers()
    backend.container.stop.mockReturnValue(Promise.withResolvers<never>().promise)
    await Promise.all([expect(scoped(noop)).rejects.toBeInstanceOf(DeadlineError), vi.advanceTimersByTimeAsync(30_000)])
  })

  test('does not add a fixed concurrency queue', async () => {
    const ready = Array.from({ length: 3 }, () => Promise.withResolvers<true>())
    const release = Promise.withResolvers<true>()
    const scopes = ready.map(async ({ resolve }) => {
      await scoped(async () => {
        resolve(true)
        await release.promise
      })
    })
    await Promise.all(ready.map(async ({ promise }) => promise))
    expect(backend.start).toHaveBeenCalledTimes(3)
    release.resolve(true)
    await Promise.all(scopes)
  })
})
