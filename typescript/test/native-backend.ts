import { afterEach, beforeEach } from '@effect/vitest'
import { installDriver, withEnvironment } from '@totto2727/caseyard'
import type { Environment } from '@totto2727/caseyard'
import { Predicate, String } from 'effect'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

export interface MockExecRequest {
  args: string[]
  cwd?: string
  env?: Record<string, string>
  stdin?: Buffer
  timeoutMs?: number
}

export interface MockExecOptions {
  workingDir?: string
  env?: Record<string, string>
  stdin?: Buffer
}

export interface MockExecResult {
  exitCode: number | null
  signal?: number | null
  stderr: string | Buffer
  stdout: string | Buffer
  output?: string
}

interface MockHostClient {
  open: (signal: AbortSignal) => Promise<{ vmId: string; restoreMs: number }>
  exec: (
    vmId: string,
    request: MockExecRequest,
    signal: AbortSignal,
  ) => Promise<{ exitCode: number | null; signal: number | null; stdout: Buffer; stderr: Buffer }>
  closeVm: (vmId: string, signal: AbortSignal) => Promise<void>
  shutdown: () => Promise<void>
}

const raceAbort = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => {
    aborted.reject(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

const mocks = vi.hoisted(() => {
  const exec = vi.fn<(args: Readonly<string[]>, options: MockExecOptions) => Promise<MockExecResult>>()
  const open = vi.fn<(signal: AbortSignal) => Promise<{ vmId: string; restoreMs: number }>>()
  const closeVm = vi.fn<(vmId: string, signal: AbortSignal) => Promise<void>>()
  const acquireHostClient = vi.fn<() => Promise<MockHostClient>>()
  return {
    acquireHostClient,
    container: {
      exec,
      stop: closeVm,
    },
    open,
  }
})

vi.mock('../src/unkernel-host.ts', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    acquireHostClient: mocks.acquireHostClient,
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

const toExecResponse = (
  result: MockExecResult,
): { exitCode: number | null; signal: number | null; stdout: Buffer; stderr: Buffer } => ({
  exitCode: result.exitCode,
  // oxlint-disable-next-line unicorn/no-null -- Wire protocol uses null when no signal terminated the guest process.
  signal: result.signal ?? null,
  stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(result.stderr, 'utf8'),
  stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout, 'utf8'),
})

beforeEach(() => {
  mocks.open.mockReset().mockImplementation(async (signal) => {
    await noop()
    signal.throwIfAborted()
    return { restoreMs: 0, vmId: 'case-vm' }
  })
  mocks.container.exec.mockReset().mockResolvedValue({ ...empty })
  mocks.container.stop.mockReset().mockImplementation(async (_vmId, signal) => {
    await noop()
    signal.throwIfAborted()
  })
  const hostClient: MockHostClient = {
    closeVm: async (vmId, signal) => raceAbort(mocks.container.stop(vmId, signal), signal),
    exec: async (_vmId, request, signal) => {
      signal.throwIfAborted()
      const options: MockExecOptions = {
        ...(Predicate.isString(request.cwd) && String.isNonEmpty(request.cwd)
          ? { workingDir: request.cwd }
          : undefined),
        ...(request.env ? { env: request.env } : undefined),
        ...(request.stdin ? { stdin: request.stdin } : undefined),
      }
      const res = await raceAbort(mocks.container.exec(request.args, options), signal)
      return toExecResponse(res)
    },
    open: async (signal) => raceAbort(mocks.open(signal), signal),
    shutdown: async () => {
      await noop()
    },
  }
  mocks.acquireHostClient.mockReset().mockResolvedValue(hostClient)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

export const scoped = async (action: (environment: Environment) => Promise<void>): Promise<void> => {
  await withEnvironment(action)
}

export const installMock = async (env: Environment): Promise<void> => {
  mocks.container.exec
    .mockResolvedValueOnce({ ...empty, stdout: '/tmp/caseyard-guest-driver-test\n' })
    .mockResolvedValueOnce({ ...empty })
    .mockResolvedValueOnce({ ...empty })
  await installDriver(env, Buffer.from('executable'))
}

export const driverScoped = async (action: (env: Environment) => Promise<void>): Promise<void> => {
  await scoped(async (env) => {
    await installMock(env)
    await action(env)
  })
}

export const driverResult = (value: unknown): MockExecResult => ({
  ...empty,
  stdout: JSON.stringify({ ok: true, value }),
})
