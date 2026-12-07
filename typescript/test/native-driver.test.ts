import { describe, expect, test } from '@effect/vitest'
import { installDriver, withTerminal } from '@totto2727/caseyard'
import type * as testcontainers from 'testcontainers'

import { getBackend, driverScoped, empty, noop, scoped } from './native-backend.ts'

const backend = getBackend()

describe('static driver installation', () => {
  test('concurrent install attempts cannot stage or overwrite a second driver', async () => {
    expect.hasAssertions()
    const staging = Promise.withResolvers<Awaited<ReturnType<testcontainers.StartedTestContainer['exec']>>>()
    backend.container.exec.mockReturnValueOnce(staging.promise)
    await scoped(async (env) => {
      const first = installDriver(env, Buffer.from('first'))
      await expect(installDriver(env, Buffer.from('second'))).rejects.toThrow('already installed')
      staging.resolve({ ...empty, output: '', stdout: '/tmp/caseyard-driver-test\n' })
      await first
    })
    expect(backend.container.copyContentToContainer).toHaveBeenCalledExactlyOnceWith([
      { content: Buffer.from('first'), mode: 0o755, target: '/tmp/caseyard-driver-test/driver' },
    ])
  })

  test('failed installation does not publish a usable driver', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, exitCode: 1, output: '', stderr: 'mktemp denied' })
    await scoped(async (env) => {
      await expect(installDriver(env, Buffer.from('executable'))).rejects.toThrow('mktemp denied')
      await expect(env.snapshot(['/path'])).rejects.toThrow('installDriver')
    })
    expect(backend.container.copyContentToContainer).not.toHaveBeenCalled()
  })

  test('driver APIs reject use before installation', async () => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(env.snapshot(['/file'])).rejects.toThrow('installDriver')
      await expect(withTerminal(env, { args: ['tool'] }, undefined, noop)).rejects.toThrow('installDriver')
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })
})

describe('static driver staging', () => {
  test('stages exact bytes privately, makes them executable, and rejects a second install', async () => {
    expect.hasAssertions()
    await driverScoped(async (env) => {
      await expect(installDriver(env, Buffer.from('other'))).rejects.toThrow('already installed')
    })
    expect(backend.container.copyContentToContainer).toHaveBeenCalledWith([
      { content: Buffer.from('executable'), mode: 0o755, target: '/tmp/caseyard-driver-test/driver' },
    ])
    expect(backend.container.exec.mock.calls.some(([args]) => args[0] === 'chmod')).toBe(false)
  })

  test('empty driver bytes fail before staging', async () => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(installDriver(env, Buffer.alloc(0))).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })
})

describe('terminal options', () => {
  test.each([
    { rows: 0 },
    { columns: 65_536 },
    { rows: 0.5 },
    { timeout: 0 },
    { timeout: Number.NaN },
    { timeout: 61 },
  ])('invalid terminal options fail before start %j', async (options) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(withTerminal(env, { args: ['tool'] }, options, noop)).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })
})
