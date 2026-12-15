import { describe, expect, expectTypeOf, test } from '@effect/vitest'
import * as cli from '@totto2727/caseyard'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

describe('published package entrypoints', () => {
  test('built package exposes only the public API through its declared entrypoint', () => {
    expect(new Set(Object.keys(cli))).toStrictEqual(
      new Set([
        'DeadlineError',
        'ExecutionError',
        'TerminalError',
        'UnkernelError',
        'closeHosts',
        'installDriver',
        'prepareImage',
        'withEnvironment',
        'withTerminal',
      ]),
    )
    expect(cli.withEnvironment).toBeTypeOf('function')
    expect(cli.prepareImage).toBeTypeOf('function')
    expect(cli.withTerminal).toBeTypeOf('function')
    expect(cli.installDriver).toBeTypeOf('function')
  })

  test.each(['@totto2727/caseyard/unkernel', '@totto2727/caseyard/vitest', '@totto2727/caseyard/runner'])(
    'does not export %s',
    (path) => {
      expect(() => import.meta.resolve(path)).toThrow(
        expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }),
      )
    },
  )
})

describe('unkernel and terminal errors', () => {
  test('terminal errors keep captured bytes and inherit from Error', () => {
    type Args = ConstructorParameters<typeof cli.TerminalError>
    expectTypeOf<Args[0]>().toEqualTypeOf<string>()
    expectTypeOf<Args[1]>().toEqualTypeOf<cli.TerminalOutput | cli.TerminalObservation | undefined>()
    expectTypeOf<Args['length']>().toEqualTypeOf<1 | 2>()
    const observation = { stdout: Buffer.from([255]), terminal: Buffer.from([27]) }
    const error = new cli.TerminalError('missing prompt', observation)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      message: 'missing prompt',
      name: 'TerminalError',
      observation,
    })
    expect(new cli.TerminalError('missing prompt').observation).toBeUndefined()
  })

  test('unkernel errors accept a message and optional ErrorOptions', () => {
    const cause = Symbol('host failure')
    const error = new cli.UnkernelError('host failed', { cause })
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ cause, message: 'host failed', name: 'UnkernelError' })
    expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false)
    expect(new cli.UnkernelError('host failed')).not.toHaveProperty('cause')
  })
})

describe('execution and deadline errors', () => {
  test('deadline errors have a zero-argument constructor and inherit from Error', () => {
    expectTypeOf<ConstructorParameters<typeof cli.DeadlineError>>().toEqualTypeOf<[]>()
    const error = new cli.DeadlineError()
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ message: 'Environment deadline exceeded', name: 'DeadlineError' })
  })

  test('execution errors retain their partial result and the original cause', () => {
    expectTypeOf<ConstructorParameters<typeof cli.ExecutionError>>().toEqualTypeOf<
      [partialResult: cli.PartialResult, cause: unknown]
    >()
    expectTypeOf<Pick<cli.ExecutionError, 'partialResult'>>().toEqualTypeOf<
      Readonly<{ partialResult: cli.PartialResult }>
    >()

    const partialResult = { stderr: '', stdout: 'captured' }
    const cause = new cli.DeadlineError()

    const error = new cli.ExecutionError(partialResult, cause)
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ message: 'Command execution failed', name: 'ExecutionError' })
    expect(error.cause).toBe(cause)
    expect(error.partialResult).toBe(partialResult)
    expect(error.partialResult).not.toHaveProperty('exitCode')
  })
})

describe('environment setup', () => {
  test('withEnvironment rejects conflicting sources before invoking the callback', async () => {
    const action = vi.fn<() => Promise<void>>()
    await expect(
      cli.withEnvironment(action, { distroFile: '/tmp/a.erofs', flakeDir: '/tmp/flake' }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(action).not.toHaveBeenCalled()
  })

  test('withEnvironment propagates an already aborted caller signal unchanged', async () => {
    const reason = new cli.DeadlineError()
    const action = vi.fn<() => Promise<void>>()
    await expect(cli.withEnvironment(action, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
  })
})
