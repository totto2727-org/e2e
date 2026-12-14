import { describe, expect, expectTypeOf, test } from '@effect/vitest'
import * as cli from '@totto2727/caseyard'
import * as unkernel from '@totto2727/caseyard/unkernel'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

describe('published package entrypoints', () => {
  test('built package exposes only the public API through its declared entrypoints', () => {
    expect(new Set(Object.keys(cli))).toStrictEqual(
      new Set([
        'DeadlineError',
        'DockerError',
        'ExecutionError',
        'TerminalError',
        'installDriver',
        'withEnvironment',
        'withTerminal',
      ]),
    )
    expect(cli.withEnvironment).toBeTypeOf('function')
    expect(cli.withTerminal).toBeTypeOf('function')
    expect(cli.installDriver).toBeTypeOf('function')
  })

  test('built package exposes the unkernel entrypoint helpers', () => {
    expect(new Set(Object.keys(unkernel))).toStrictEqual(
      new Set(['UnkernelError', 'closeUnkernelHosts', 'prepareUnkernelImage', 'withUnkernelEnvironment']),
    )
    expect(unkernel.withUnkernelEnvironment).toBeTypeOf('function')
    expect(unkernel.prepareUnkernelImage).toBeTypeOf('function')
    expect(unkernel.closeUnkernelHosts).toBeTypeOf('function')
  })

  test.each(['@totto2727/caseyard/vitest', '@totto2727/caseyard/runner'])('does not export %s', (path) => {
    expect(() => import.meta.resolve(path)).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }))
  })
})

describe('docker and terminal errors', () => {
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

  test('docker errors accept a message, optional status code, and native ErrorOptions', () => {
    expectTypeOf<Pick<cli.DockerError, 'statusCode'>>().toEqualTypeOf<Readonly<{ statusCode: number | undefined }>>()

    const cause = Symbol('daemon failure')
    const error = new cli.DockerError('start failed', 503, { cause })
    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ cause, message: 'start failed', name: 'DockerError', statusCode: 503 })
    expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false)
  })

  test('docker errors support omitting status and options', () => {
    type Args = ConstructorParameters<typeof cli.DockerError>
    expectTypeOf<Args[0]>().toEqualTypeOf<string>()
    expectTypeOf<Args[1]>().toEqualTypeOf<number | undefined>()
    expectTypeOf<Args[2]>().toEqualTypeOf<ErrorOptions | undefined>()
    expectTypeOf<Args['length']>().toEqualTypeOf<1 | 2 | 3>()

    const error = new cli.DockerError('start failed')
    expect(error.statusCode).toBeUndefined()
    expect(error).not.toHaveProperty('cause')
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
  test('withEnvironment rejects invalid input before invoking the callback', async () => {
    const action = vi.fn<() => Promise<void>>()
    await expect(cli.withEnvironment('', action)).rejects.toBeInstanceOf(TypeError)
    expect(action).not.toHaveBeenCalled()
  })

  test('withEnvironment propagates an already aborted caller signal unchanged', async () => {
    const reason = new cli.DeadlineError()
    const action = vi.fn<() => Promise<void>>()
    await expect(cli.withEnvironment('local', action, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
  })
})
