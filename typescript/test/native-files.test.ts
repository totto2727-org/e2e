// oxlint-disable-next-line rules/no-node-imports -- The archive test observes the native stream's resume event during piping.
import { once } from 'node:events'
// oxlint-disable-next-line rules/no-node-imports -- Testcontainers and tar-stream exchange native Node streams.
import { PassThrough, Readable } from 'node:stream'

import { describe, expect, test } from '@effect/vitest'
import { DockerError, withEnvironment } from '@totto2727/caseyard'
import tar from 'tar-stream'

import { TestFailure, empty, getBackend, scoped } from './native-backend.ts'

const backend = getBackend()

const archive = (entries: { name: string; bytes?: Buffer; type?: 'file' | 'directory' | 'symlink' }[]): Readable => {
  const pack = tar.pack()
  entries.forEach((entry) => {
    pack.entry({ linkname: 'target', name: entry.name, type: entry.type ?? 'file' }, entry.bytes ?? Buffer.alloc(0))
  })
  pack.finalize()
  return Readable.from(pack)
}

describe('file operations', () => {
  test.each(['', 'bad\0path'])('rejects invalid file path %j before transfer', async (path) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(env.writeFile(path, Buffer.alloc(0))).rejects.toBeInstanceOf(TypeError)
      await expect(env.readFile(path)).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.copyContentToContainer).not.toHaveBeenCalled()
    expect(backend.container.copyArchiveFromContainer).not.toHaveBeenCalled()
  })

  test('writes exact bytes and mode 0644 through Testcontainers', async () => {
    const bytes = Buffer.from([0, 255, 10, 13, 1])
    await scoped(async (env) => {
      await env.writeFile('/workspace/binary', bytes)
    })
    expect(backend.container.copyContentToContainer).toHaveBeenCalledWith([
      { content: bytes, mode: 0o644, target: '/workspace/binary' },
    ])
  })

  test('does not create missing parent directories', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({ ...empty, exitCode: 1, output: '' })
    await scoped(async (env) => {
      await expect(env.writeFile('/missing/file', Buffer.alloc(0))).rejects.toThrow('Parent directory')
    })
    expect(backend.container.copyContentToContainer).not.toHaveBeenCalled()
  })

  test('reads exact bytes from the archive supplied by Testcontainers', async () => {
    expect.hasAssertions()
    const bytes = Buffer.from([0, 255, 10, 13, 1])
    backend.container.copyArchiveFromContainer.mockResolvedValue(archive([{ bytes, name: 'binary' }]))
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
    backend.container.copyArchiveFromContainer.mockResolvedValue(archive(entries))
    await scoped(async (env) => {
      await expect(env.readFile('/file')).rejects.toBeInstanceOf(DockerError)
    })
  })

  test('archive transfer errors retain their original cause', async () => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'archive transfer failed' })
    backend.container.copyArchiveFromContainer.mockRejectedValue(cause)
    await scoped(async (env) => {
      await expect(env.readFile('/file')).rejects.toMatchObject({ cause, name: 'DockerError' })
    })
  })

  test('write transfer errors retain their original cause', async () => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'copy failed' })
    backend.container.copyContentToContainer.mockRejectedValue(cause)
    await scoped(async (env) => {
      await expect(env.writeFile('/file', Buffer.alloc(0))).rejects.toMatchObject({ cause, name: 'DockerError' })
    })
  })

  test('truncated archive streams reject instead of producing partial file bytes', async () => {
    expect.hasAssertions()
    backend.container.copyArchiveFromContainer.mockResolvedValue(Readable.from([Buffer.from('not a tar archive')]))
    await scoped(async (env) => {
      await expect(env.readFile('/file')).rejects.toBeInstanceOf(Error)
    })
  })
})

describe('archive cancellation', () => {
  test('closes archive responses that arrive after cancellation', async () => {
    expect.hasAssertions()
    const controller = new AbortController()
    const copying = Promise.withResolvers<NodeJS.ReadableStream>()
    backend.container.copyArchiveFromContainer.mockReturnValue(copying.promise)
    const stream = new PassThrough()
    const reason = Symbol('cancel before archive response')
    await expect(
      withEnvironment(
        'local',
        async (env) => {
          const reading = env.readFile('/file')
          controller.abort(reason)
          await expect(reading).rejects.toBe(reason)
          copying.resolve(stream)
          await Promise.resolve()
        },
        controller.signal,
      ),
    ).rejects.toBe(reason)
    expect(stream.destroyed).toBe(true)
  })

  test('cancellation closes an archive stream already returned by Testcontainers', async () => {
    expect.hasAssertions()
    const controller = new AbortController()
    const stream = new PassThrough()
    backend.container.copyArchiveFromContainer.mockResolvedValue(stream)
    const reason = Symbol('cancel read')
    await expect(
      withEnvironment(
        'local',
        async (env) => {
          const piping = once(stream, 'resume')
          const abortAfterResume = async (): Promise<void> => {
            await piping
            controller.abort(reason)
          }
          await Promise.all([expect(env.readFile('/file')).rejects.toBe(reason), abortAfterResume()])
        },
        controller.signal,
      ),
    ).rejects.toBe(reason)
    expect(stream.destroyed).toBe(true)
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
      backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode, output: '' })
    })
    await scoped(async (env) => {
      await expect(env.pathKind('/path')).resolves.toBe(kind)
    })
    expect(backend.container.exec).toHaveBeenCalledTimes(exits.length)
    expect(backend.container.copyArchiveFromContainer).not.toHaveBeenCalled()
  })

  test.each([0, 1, 2, 3])('probe failure at step %i is not absence', async (step) => {
    expect.hasAssertions()
    Array.from({ length: step }).forEach(() => {
      backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode: 1, output: '' })
    })
    backend.container.exec.mockResolvedValueOnce({ ...empty, exitCode: 2, output: '', stderr: 'probe failed' })
    await scoped(async (env) => {
      await expect(env.pathKind('/path')).rejects.toBeInstanceOf(DockerError)
    })
  })
})

describe('symbolic link reads', () => {
  test.each(['relative-target', '../target\n', '\uFEFFtarget\n\n'])(
    'reads literal decoded link target %j',
    async (target) => {
      expect.hasAssertions()
      backend.container.exec.mockResolvedValue({ ...empty, output: `${target}\n`, stdout: `${target}\n` })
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
    backend.container.exec.mockResolvedValue({ ...result, output: '' })
    await scoped(async (env) => {
      await expect(env.readSymlink('/link')).rejects.toBeInstanceOf(DockerError)
    })
  })

  test.each(['pathKind', 'readSymlink'] as const)('%s preserves infrastructure errors', async (method) => {
    expect.hasAssertions()
    const cause = new TestFailure({ message: 'daemon failed' })
    backend.container.exec.mockRejectedValue(cause)
    await scoped(async (env) => {
      await expect(env[method]('/path')).rejects.toMatchObject({ cause: { cause }, name: 'ExecutionError' })
    })
  })
})
