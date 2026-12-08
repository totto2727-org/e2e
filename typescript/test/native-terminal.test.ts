import { assert, describe, expect, test } from '@effect/vitest'
import { withEnvironment, withTerminal } from '@totto2727/caseyard'
import type { TerminalSession } from '@totto2727/caseyard'
import { Predicate } from 'effect'
import type * as testcontainers from 'testcontainers'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

import {
  TestFailure,
  driverResult,
  driverScoped,
  empty,
  failedAction,
  getBackend,
  installMock,
  noop,
  scoped,
} from './native-backend.ts'

const backend = getBackend()

const terminalObservation = {
  currentTermios: [1, [2, 3]],
  initialTermios: [1, [2, 3]],
  status: { code: 7, kind: 'exited' },
  stdout: [0, 255, 27],
  terminal: [27, 91, 65],
  termiosRestored: true,
  unreadInput: [10],
}

const terminalBackend = (value: unknown = terminalObservation): void => {
  const responseFor = (
    args: string | Readonly<string[]>,
  ): Awaited<ReturnType<testcontainers.StartedTestContainer['exec']>> => {
    if (args[1] === 'start') {
      return driverResult({ path: '/tmp/caseyard-pty-test/socket' })
    }
    const request: unknown = JSON.parse(args[2] ?? '{}')
    if (
      Predicate.isObjectKeyword(request) &&
      !Predicate.isFunction(request) &&
      'operation' in request &&
      request.operation === 'close'
    ) {
      // oxlint-disable-next-line unicorn/no-null -- A successful close emits a reply with an explicit JSON null value.
      return driverResult(null)
    }
    return driverResult(value)
  }
  backend.container.exec.mockImplementation(async (args) => {
    const response = responseFor(args)
    await noop()
    return response
  })
}

describe('scoped terminals', () => {
  test('terminal close already in progress survives parent cancellation', async () => {
    terminalBackend()
    const controller = new AbortController()
    const reason = Symbol('cancel during terminal close')
    const closing = Promise.withResolvers<true>()
    const closed = Promise.withResolvers<Awaited<ReturnType<testcontainers.StartedTestContainer['exec']>>>()
    const execution = withEnvironment(
      'local',
      async (env) => {
        await installMock(env)
        await withTerminal(env, { args: ['tool'] }, undefined, async () => {
          backend.container.exec.mockImplementationOnce(async () => {
            closing.resolve(true)
            return closed.promise
          })
          await noop()
        })
      },
      controller.signal,
    )
    const releaseClose = async (): Promise<void> => {
      await closing.promise
      controller.abort(reason)
      // oxlint-disable-next-line unicorn/no-null -- A successful close emits a reply with an explicit JSON null value.
      closed.resolve(driverResult(null))
    }
    await Promise.all([expect(execution).rejects.toBe(reason), releaseClose()])
    expect(backend.container.stop).toHaveBeenCalledOnce()
  })
})

describe('terminal cleanup deadlines', () => {
  test('terminal cleanup gets a fresh thirty seconds near the environment deadline', async () => {
    expect.hasAssertions()
    vi.useFakeTimers()
    terminalBackend()
    const closing = Promise.withResolvers<true>()
    const execution = scoped(async (env) => {
      await installMock(env)
      await withTerminal(env, { args: ['tool'] }, undefined, async () => {
        await vi.advanceTimersByTimeAsync(59_999)
        backend.container.exec.mockImplementationOnce(async () => {
          closing.resolve(true)
          return Promise.withResolvers<never>().promise
        })
      })
    })
    const advanceCloseDeadline = async (): Promise<void> => {
      await closing.promise
      await vi.advanceTimersByTimeAsync(29_999)
      expect(backend.container.stop).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
    }
    await Promise.all([
      expect(execution).rejects.toMatchObject({
        cause: { message: 'Terminal cleanup deadline exceeded' },
        name: 'ExecutionError',
      }),
      advanceCloseDeadline(),
    ])
    expect(backend.container.stop).toHaveBeenCalledOnce()
  })
})

describe('terminal request cancellation', () => {
  test('cancellation rejects a pending request, invalidates the session and uses container teardown', async () => {
    expect.hasAssertions()
    terminalBackend()
    const controller = new AbortController()
    const reason = new DOMException('cancel terminal', 'AbortError')
    const handle: { session: TerminalSession | undefined } = { session: undefined }
    await expect(
      withEnvironment(
        'local',
        async (env) => {
          await installMock(env)
          await withTerminal(env, { args: ['tool'] }, undefined, async (session) => {
            handle.session = session
            backend.container.exec.mockReturnValueOnce(Promise.withResolvers<never>().promise)
            const observing = session.observe()
            controller.abort(reason)
            await expect(observing).rejects.toMatchObject({ cause: reason, name: 'ExecutionError' })
          })
        },
        controller.signal,
      ),
    ).rejects.toBe(reason)
    assert(handle.session, 'Expected a terminal session')
    await expect(handle.session.observe()).rejects.toThrow('closed')
    expect(backend.container.stop).toHaveBeenCalledOnce()
    expect(backend.container.exec.mock.calls.some(([args]) => args[2]?.includes('"operation":"close"') === true)).toBe(
      false,
    )
  })

  test('invalid operation bounds reject as promises without invoking the driver', async () => {
    expect.hasAssertions()
    terminalBackend()
    await driverScoped(async (env) => {
      await withTerminal(env, { args: ['tool'] }, undefined, async (session) => {
        const calls = backend.container.exec.mock.calls.length
        await expect(session.expect('stdout', Buffer.alloc(0))).rejects.toBeInstanceOf(TypeError)
        await expect(session.expect('stdout', Buffer.from('x'), 0)).rejects.toBeInstanceOf(TypeError)
        await expect(session.resize(0, 80)).rejects.toBeInstanceOf(TypeError)
        await expect(session.wait(Number.POSITIVE_INFINITY)).rejects.toBeInstanceOf(TypeError)
        expect(backend.container.exec).toHaveBeenCalledTimes(calls)
      })
    })
  })
})

describe('terminal process I/O', () => {
  test('preserves raw bytes and normalized settings, forwards command context, closes and invalidates the handle', async () => {
    expect.hasAssertions()
    terminalBackend()
    const handle: { session: TerminalSession | undefined } = { session: undefined }
    await driverScoped(async (env) => {
      await expect(
        withTerminal(
          env,
          { args: ['tool', ''], env: ['A=b=c'], workingDir: '/workspace' },
          undefined,
          async (session) => {
            handle.session = session
            await expect(session.observe()).resolves.toStrictEqual({
              ...terminalObservation,
              stdout: Buffer.from([0, 255, 27]),
              terminal: Buffer.from([27, 91, 65]),
              unreadInput: Buffer.from([10]),
            })
            await session.expect('terminal', Buffer.from([27]), 1)
            await session.send(Buffer.from([3, 4]))
            await session.resize(20, 80)
            await session.signal('SIGINT')
            await session.wait(1)
            return 42
          },
        ),
      ).resolves.toBe(42)
      assert(handle.session, 'Expected a terminal session')
      await expect(handle.session.observe()).rejects.toThrow('closed')
    })
    expect(backend.container.exec).toHaveBeenCalledWith(
      [
        '/tmp/caseyard-driver-test/driver',
        'start',
        // oxlint-disable-next-line unicorn/no-null -- The start request uses JSON null for terminal input and a byte array for piped input.
        JSON.stringify({ argv: ['tool', ''], columns: 120, input: null, rows: 40, timeout: 50 }),
      ],
      { env: { A: 'b=c' }, workingDir: '/workspace' },
    )
    expect(backend.container.exec).toHaveBeenLastCalledWith(
      [
        '/tmp/caseyard-driver-test/driver',
        'request',
        JSON.stringify({ operation: 'close', path: '/tmp/caseyard-pty-test/socket' }),
      ],
      // oxlint-disable-next-line rules/no-empty-object -- Testcontainers exec receives an empty env record when no env entries are configured.
      { env: {} },
    )
  })
})

describe('terminal callback failures', () => {
  test.each([new TestFailure({ message: 'callback failure' }), undefined])(
    'closes after arbitrary callback rejection %j',
    async (cause) => {
      expect.hasAssertions()
      terminalBackend()
      await driverScoped(async (env) => {
        await expect(withTerminal(env, { args: ['tool'] }, undefined, async () => failedAction(cause))).rejects.toBe(
          cause,
        )
      })
      expect(backend.container.exec).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.stringContaining('"operation":"close"')]),
        // oxlint-disable-next-line rules/no-empty-object -- Testcontainers exec receives an empty env record when no env entries are configured.
        { env: {} },
      )
    },
  )

  test('retains callback and close failures together', async () => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'callback failure' })
    await driverScoped(async (env) => {
      backend.container.exec.mockResolvedValueOnce(driverResult({ path: '/tmp/caseyard-pty-test/socket' }))
      backend.container.exec.mockResolvedValueOnce({
        ...empty,
        exitCode: 1,
        output: '',
        // oxlint-disable-next-line unicorn/no-null -- The Go driver serializes the observation field as JSON null when an error has no terminal observation.
        stdout: JSON.stringify({ error: 'close failed', observation: null, ok: false }),
      })
      await expect(
        withTerminal(env, { args: ['tool'] }, undefined, async () => failedAction(cause)),
      ).rejects.toMatchObject({
        errors: [cause, expect.objectContaining({ message: 'close failed', name: 'TerminalError' })],
        name: 'AggregateError',
      })
    })
  })
})

describe('terminal pipe input', () => {
  test('pipe stdin keeps unread bytes and rejects interactive sends', async () => {
    expect.hasAssertions()
    terminalBackend()
    await driverScoped(async (env) => {
      await withTerminal(env, { args: ['tool'] }, { input: Buffer.from([0, 255]) }, async (session) => {
        await expect(session.send(Buffer.from('x'))).rejects.toThrow('pipe')
        const terminalObservationResult = await session.wait()
        expect(terminalObservationResult.unreadInput).toStrictEqual(Buffer.from([10]))
      })
    })
  })
})

describe('terminal observation validation', () => {
  test.each([
    { ...terminalObservation, stdout: [256] },
    { ...terminalObservation, terminal: [-1] },
    { ...terminalObservation, unreadInput: [1.5] },
    { ...terminalObservation, status: { code: -1, kind: 'exited' } },
    { ...terminalObservation, status: { code: 7, kind: 'running' } },
    { ...terminalObservation, status: { code: 7, kind: 'exited', signal: 15 } },
    { ...terminalObservation, status: { code: 7, kind: 'signaled', signal: 15 } },
    { ...terminalObservation, termiosRestored: 'true' },
    { ...terminalObservation, currentTermios: ['invalid'] },
  ])('rejects malformed observation %j', async (value) => {
    expect.hasAssertions()
    terminalBackend(value)
    await driverScoped(async (env) => {
      await withTerminal(env, { args: ['tool'] }, undefined, async (session) => {
        await expect(session.observe()).rejects.toThrow(/^(?:Invalid terminal |Invalid driver byte array)/u)
      })
    })
  })

  test('expect failures retain captured raw output', async () => {
    expect.hasAssertions()
    terminalBackend()
    await driverScoped(async (env) => {
      await withTerminal(env, { args: ['tool'] }, undefined, async (session) => {
        backend.container.exec.mockResolvedValueOnce({
          ...empty,
          exitCode: 1,
          output: '',
          stdout: JSON.stringify({
            error: 'waiting for terminal bytes',
            observation: terminalObservation,
            ok: false,
          }),
        })
        await expect(session.expect('terminal', Buffer.from('absent'), 1)).rejects.toMatchObject({
          name: 'TerminalError',
          observation: { stdout: Buffer.from([0, 255, 27]), terminal: Buffer.from([27, 91, 65]) },
        })
      })
    })
  })
})
