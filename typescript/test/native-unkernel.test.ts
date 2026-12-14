import { describe, expect, test } from '@effect/vitest'
import { DeadlineError } from '@totto2727/caseyard'
import { prepareUnkernelImage, withUnkernelEnvironment } from '@totto2727/caseyard/unkernel'
// oxlint-disable-next-line rules/require-effect-vitest -- Vitest requires importing vi directly from 'vitest' to resolve its mocks API.
import { vi } from 'vitest'

describe('unkernel option validation and cancellation', () => {
  test('rejects mutually exclusive flakeDir and distroFile before starting a host', async () => {
    const action = vi.fn<() => Promise<void>>()
    await expect(
      withUnkernelEnvironment(action, { distroFile: '/tmp/a.erofs', flakeDir: '/tmp/flake' }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(action).not.toHaveBeenCalled()
  })

  test('rejects invalid memoryMiB, cpus, and NUL strings before starting a host', async () => {
    await expect(prepareUnkernelImage({ memoryMiB: 16 })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ cpus: 0 })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ user: 'bad\0user' })).rejects.toBeInstanceOf(TypeError)
    await expect(prepareUnkernelImage({ flakeAttr: '' })).rejects.toBeInstanceOf(TypeError)
  })

  test('propagates an already aborted signal without invoking the callback', async () => {
    const reason = new DeadlineError()
    const action = vi.fn<() => Promise<void>>()
    await expect(withUnkernelEnvironment(action, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason)
    expect(action).not.toHaveBeenCalled()
  })
})
