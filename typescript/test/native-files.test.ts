// oxlint-disable-next-line rules/no-node-imports -- Building in-memory tar fixtures uses node:stream/consumers.
import { buffer } from 'node:stream/consumers'

import { describe, expect, test } from '@effect/vitest'
import { UnkernelError } from '@totto2727/caseyard'
import tar from 'tar-stream'

import { TestFailure, empty, getBackend, scoped } from './native-backend.ts'

const backend = getBackend()

const archiveBuffer = async (
  entries: { name: string; bytes?: Buffer; type?: 'file' | 'directory' | 'symlink' }[],
): Promise<Buffer> => {
  const pack = tar.pack()
  entries.forEach((entry) => {
    pack.entry({ linkname: 'target', name: entry.name, type: entry.type ?? 'file' }, entry.bytes ?? Buffer.alloc(0))
  })
  pack.finalize()
  return buffer(pack)
}

describe('file operations', () => {
  test.each(['', 'bad\0path', '/dir/', '.', '..'])('rejects invalid file path %j before transfer', async (path) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(env.writeFile(path, Buffer.alloc(0))).rejects.toBeInstanceOf(TypeError)
      await expect(env.readFile(path)).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })

  test('writes exact bytes via tar -x -p --no-same-owner after verifying parent directory', async () => {
    const bytes = Buffer.from([0, 255, 10, 13, 1])
    await scoped(async (env) => {
      await env.writeFile('/workspace/binary', bytes)
    })
    expect(backend.container.exec).toHaveBeenNthCalledWith(1, ['test', '-d', '/workspace'], expect.anything())
    expect(backend.container.exec).toHaveBeenNthCalledWith(
      2,
      ['tar', '-x', '-p', '--no-same-owner', '-f', '-', '-C', '/workspace'],
      expect.anything(),
    )
    expect(Buffer.isBuffer(backend.container.exec.mock.calls[1]?.[1].stdin)).toBe(true)
  })

  test('does not create missing parent directories', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, exitCode: 1 })
    await scoped(async (env) => {
      await expect(env.writeFile('/missing/file', Buffer.alloc(0))).rejects.toThrow('Parent directory')
    })
    expect(backend.container.exec).toHaveBeenCalledOnce()
  })

  test('reads exact bytes from tar archive returned by guest', async () => {
    expect.hasAssertions()
    const bytes = Buffer.from([0, 255, 10, 13, 1])
    const archive = await archiveBuffer([{ bytes, name: 'binary' }])
    backend.container.exec.mockResolvedValue({ ...empty, stdout: archive })
    await scoped(async (env) => {
      await expect(env.readFile('/workspace/binary')).resolves.toStrictEqual(bytes)
    })
  })
})

describe('archive validation and transfer failures', () => {
  test.each([
    { entries: [] },
    { entries: [{ name: 'dir', type: 'directory' as const }] },
    { entries: [{ name: 'link', type: 'symlink' as const }] },
    { entries: [{ name: 'one' }, { name: 'two' }] },
  ])('rejects archives other than one regular file: $entries', async ({ entries }) => {
    expect.hasAssertions()
    const archive = await archiveBuffer(entries)
    backend.container.exec.mockResolvedValue({ ...empty, stdout: archive })
    await scoped(async (env) => {
      await expect(env.readFile('/file')).rejects.toBeInstanceOf(UnkernelError)
    })
  })

  test('truncated archive streams reject instead of producing partial file bytes', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, stdout: Buffer.from('not a tar archive') })
    await scoped(async (env) => {
      await expect(env.readFile('/file')).rejects.toBeInstanceOf(Error)
    })
  })
})

describe('physical path observations', () => {
  test.each(['pathKind', 'readSymlink'] as const)('%s rejects invalid paths before execution', async (method) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await Promise.all(
        ['', 'bad\0path'].map(async (path) => {
          await expect(env[method](path)).rejects.toBeInstanceOf(TypeError)
        }),
      )
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })

  test.each([
    { exits: [0], kind: 'symlink' },
    { exits: [1, 0], kind: 'file' },
    { exits: [1, 1, 0], kind: 'directory' },
    { exits: [1, 1, 1, 1], kind: 'missing' },
    { exits: [1, 1, 1, 0], kind: 'other' },
  ])('classifies physical $kind without reading its content or target', async ({ exits, kind }) => {
    expect.hasAssertions()
    exits.forEach((exitCode) => {
      backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode })
    })
    await scoped(async (env) => {
      await expect(env.pathKind('/path')).resolves.toBe(kind)
    })
    expect(backend.container.exec).toHaveBeenCalledTimes(exits.length)
  })

  test.each([0, 1, 2, 3])('probe failure at step %i is not absence', async (step) => {
    expect.hasAssertions()
    Array.from({ length: step }).forEach(() => {
      backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode: 1 })
    })
    backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode: 2, stderr: 'probe failed' })
    await scoped(async (env) => {
      await expect(env.pathKind('/path')).rejects.toBeInstanceOf(UnkernelError)
    })
  })
})

describe('symbolic link reads', () => {
  test.each(['relative-target', '../target\n', '\uFEFFtarget\n\n'])(
    'reads literal decoded link target %j',
    async (target) => {
      expect.hasAssertions()
      backend.container.exec.mockResolvedValue({ ...empty, stdout: `${target}\n` })
      await scoped(async (env) => {
        await expect(env.readSymlink('/link')).resolves.toBe(target)
      })
    },
  )

  test.each([
    { ...empty, exitCode: 1 },
    { ...empty, stdout: 'no newline' },
    { ...empty, stderr: 'diagnostic', stdout: 'target\n' },
  ])('link read failure is not an empty target: %j', async (result) => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(result)
    await scoped(async (env) => {
      await expect(env.readSymlink('/link')).rejects.toBeInstanceOf(UnkernelError)
    })
  })

  test.each(['pathKind', 'readSymlink'] as const)('%s preserves infrastructure errors', async (method) => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'host failed' })
    backend.container.exec.mockRejectedValue(cause)
    await scoped(async (env) => {
      await expect(env[method]('/path')).rejects.toMatchObject({ cause, name: 'ExecutionError' })
    })
  })
})
