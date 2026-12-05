import { createRequire } from 'node:module'

import * as cli from '@totto2727/caseyard'
import * as timmy from '@totto2727/caseyard/timmy'
import { expect, test } from 'vitest'

test('built package exposes only the public API through its declared entrypoints', () => {
  expect(Object.keys(cli).sort()).toEqual([
    'DeadlineError',
    'DockerError',
    'ExecutionError',
    'TerminalError',
    'installDriver',
    'withEnvironment',
    'withTerminal',
  ])
  expect(cli.withEnvironment).toBeTypeOf('function')
  expect(cli.withTerminal).toBeTypeOf('function')
  expect(cli.installDriver).toBeTypeOf('function')
  const captured = { stdout: Buffer.from([255]), terminal: Buffer.from([27]) }
  expect(new cli.TerminalError('missing prompt', captured)).toMatchObject({
    name: 'TerminalError',
    observation: captured,
  })
  const error = new cli.ExecutionError({ stdout: 'captured', stderr: '' }, new cli.DeadlineError())
  expect(error).toMatchObject({ partialResult: { stdout: 'captured', stderr: '' }, cause: { name: 'DeadlineError' } })
})

test('does not expose a retired framework adapter or transport internals', () => {
  const require = createRequire(import.meta.url)
  for (const path of ['@totto2727/caseyard/vitest', '@totto2727/caseyard/runner']) {
    expect(() => require.resolve(path)).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }))
  }
})

test('Timmy can be imported without starting a guest', () => {
  expect(Object.keys(timmy)).toEqual(['withTimmyEnvironment'])
  expect(timmy.withTimmyEnvironment).toBeTypeOf('function')
})

test('Timmy reports a missing executable before invoking the action', async () => {
  let called = false
  await expect(
    timmy.withTimmyEnvironment(
      'test:local',
      async () => {
        called = true
      },
      { executable: `./missing-timmy-${crypto.randomUUID()}`, driverPath: './driver', platform: 'linux/arm64' },
    ),
  ).rejects.toMatchObject({ message: 'Timmy process failed', cause: { code: 'ENOENT' } })
  expect(called).toBe(false)
})
