import { afterEach, beforeEach } from '@effect/vitest'
import { installDriver, withEnvironment } from '@totto2727/caseyard'
import type { Environment } from '@totto2727/caseyard'
import type * as testcontainers from 'testcontainers'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const container = {
    copyArchiveFromContainer: vi.fn<testcontainers.StartedTestContainer['copyArchiveFromContainer']>(),
    copyContentToContainer: vi.fn<testcontainers.StartedTestContainer['copyContentToContainer']>(),
    exec: vi.fn<testcontainers.StartedTestContainer['exec']>(),
    getId: () => 'case-container',
    stop: vi.fn<testcontainers.StartedTestContainer['stop']>(),
  }
  return {
    container,
    withLabels: vi.fn<testcontainers.GenericContainer['withLabels']>().mockReturnThis(),
    start: vi.fn<() => Promise<typeof container>>().mockResolvedValue(container),
  }
})

// Substitute only the external Testcontainers boundary, not Docker's wire protocol.
vi.mock('testcontainers', async (importOriginal) => {
  const actual = await importOriginal<typeof testcontainers>()
  return {
    ...actual,
    GenericContainer: class MockContainer {
      public start = mocks.start
      public withLabels = mocks.withLabels
      public withPullPolicy = vi.fn<testcontainers.GenericContainer['withPullPolicy']>().mockReturnThis()
      public withStartupTimeout = vi.fn<testcontainers.GenericContainer['withStartupTimeout']>().mockReturnThis()
    },
  }
})

export const getBackend = (): typeof mocks => mocks

export const noop = async (): Promise<void> => {
  // The test supplies a callback that has no work.
}

export const failedAction = async (reason: unknown): Promise<never> => {
  await noop()
  throw reason
}

export { TestFailure } from './test-failure.ts'

export const empty = { exitCode: 0, stderr: '', stdout: '' }
beforeEach(() => {
  mocks.withLabels.mockClear()
  mocks.start.mockReset().mockResolvedValue(mocks.container)
  mocks.container.exec.mockReset().mockResolvedValue({ ...empty, output: '' })
  mocks.container.copyContentToContainer.mockReset().mockResolvedValue()
  mocks.container.copyArchiveFromContainer.mockReset()
  mocks.container.stop.mockReset().mockResolvedValue({
    copyArchiveFromContainer: mocks.container.copyArchiveFromContainer,
    getId: () => 'stopped',
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

export const scoped = async (action: (environment: Environment) => Promise<void>): Promise<void> => {
  await withEnvironment('caller:local', action)
}

export const installMock = async (env: Environment): Promise<void> => {
  mocks.container.exec
    .mockResolvedValueOnce({ ...empty, output: '', stdout: '/tmp/caseyard-driver-test\n' })
    .mockResolvedValueOnce({ ...empty, output: '' })
  await installDriver(env, Buffer.from('executable'))
}

export const driverScoped = async (action: (env: Environment) => Promise<void>): Promise<void> => {
  await scoped(async (env) => {
    await installMock(env)
    await action(env)
  })
}

type DriverExecResult = Awaited<ReturnType<testcontainers.StartedTestContainer['exec']>>

export const driverResult = (value: unknown): DriverExecResult => ({
  ...empty,
  output: '',
  stdout: JSON.stringify({ ok: true, value }),
})
