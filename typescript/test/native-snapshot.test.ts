import { assert, describe, expect, test } from '@effect/vitest'
import type { FilesystemSnapshot } from '@totto2727/caseyard'

import { getBackend, driverResult, driverScoped, empty, scoped } from './native-backend.ts'

const backend = getBackend()

describe('snapshot setup and validation', () => {
  test('defensively copies arbitrary link target bytes on observation', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(
      driverResult([{ data: [], kind: 'symlink', path: '/link', target: [255, 10] }]),
    )
    await driverScoped(async (env) => {
      const snapshot = await env.snapshot(['/link'])
      const [entry] = snapshot.entries
      assert(entry, 'Expected one snapshot entry')
      const { state } = entry
      assert(state.kind === 'symlink', 'Expected symlink')
      state.target.fill(1)
      expect(snapshot).toStrictEqual({
        entries: [{ path: '/link', state: { kind: 'symlink', target: Buffer.from([255, 10]) } }],
      })
    })
  })

  test('empty explicit path sets do not execute or require driver installation', async () => {
    expect.hasAssertions()
    await scoped(async (env) => {
      const observedSnapshot = await env.snapshot([])
      expect(observedSnapshot.entries).toStrictEqual([])
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })

  test.each([
    { data: [], kind: 'socket', path: '/path', target: [] },
    { data: [256], kind: 'file', path: '/path', target: [] },
    { data: [], kind: 'symlink', path: '/path', target: [-1] },
    { data: [1], kind: 'directory', path: '/path', target: [] },
    { data: [], kind: 'missing', path: '/other', target: [] },
  ])('rejects invalid snapshot wire entry %j', async (entry) => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(driverResult([entry]))
    await driverScoped(async (env) => {
      await expect(env.snapshot(['/path'])).rejects.toThrow(
        /^(?:Unsupported snapshot state|Invalid snapshot |Invalid driver byte array)/u,
      )
    })
  })
})

describe('snapshot data capture', () => {
  test('literal targets preserve invalid UTF-8, byte-order markers and trailing newlines', async () => {
    expect.hasAssertions()
    const target = Buffer.concat([Buffer.from([255]), Buffer.from('\uFEFFtarget\n')])
    backend.container.exec.mockResolvedValue(
      driverResult([{ data: [], kind: 'symlink', path: '/link', target: [...Buffer.from(target)] }]),
    )
    await driverScoped(async (env) => {
      const observedSnapshot = await env.snapshot(['/link'])
      expect(observedSnapshot.entries).toStrictEqual([{ path: '/link', state: { kind: 'symlink', target } }])
    })
  })

  test('captures sorted explicit paths, exact bytes, directories and literal dangling links', async () => {
    expect.hasAssertions()
    const bytes = Buffer.from([0, 255, 13, 10])
    backend.container.exec.mockResolvedValue(
      driverResult([
        { data: [], kind: 'directory', path: '/dir', target: [] },
        { data: [...bytes], kind: 'file', path: '/file', target: [] },
        { data: [], kind: 'symlink', path: '/link', target: [...Buffer.from('../absent\n')] },
        { data: [], kind: 'missing', path: '/missing', target: [] },
      ]),
    )
    await driverScoped(async (env) => {
      const observedSnapshot = await env.snapshot(['/missing', '/link', '/file', '/dir', '/file'])
      expect(observedSnapshot.entries).toStrictEqual([
        { path: '/dir', state: { kind: 'directory' } },
        { path: '/file', state: { bytes, kind: 'file' } },
        { path: '/link', state: { kind: 'symlink', target: Buffer.from('../absent\n') } },
        { path: '/missing', state: { kind: 'missing' } },
      ])
    })
    expect(backend.container.exec.mock.calls.some(([args]) => `${args[0]} ${args[1]}` === 'tar -c')).toBe(false)
  })
})

describe('snapshot buffer ownership', () => {
  test('detaches captured byte buffers on every read', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(
      driverResult([{ data: [0, 255], kind: 'file', path: '/file', target: [] }]),
    )
    await driverScoped(async (env) => {
      const snapshot = await env.snapshot(['/file'])
      const [entry] = snapshot.entries
      assert(entry, 'Expected one snapshot entry')
      const { state } = entry
      assert(state.kind === 'file', 'Expected file')
      state.bytes.fill(2)
      expect(snapshot).toStrictEqual({
        entries: [{ path: '/file', state: { bytes: Buffer.from([0, 255]), kind: 'file' } }],
      })
      expect(Object.isFrozen(snapshot.entries)).toBe(true)
      expect(Object.isFrozen(snapshot)).toBe(true)
    })
  })
})

describe('filesystem snapshots', () => {
  test('exposes sorted plain state for framework equality and saved snapshots', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(
      driverResult([
        { data: [0, 255, 13, 10], kind: 'file', path: '/content', target: [] },
        { data: [], kind: 'directory', path: '/directory', target: [] },
        { data: [], kind: 'missing', path: '/missing', target: [] },
        { data: [], kind: 'symlink', path: '/target', target: [255, 10] },
      ]),
    )
    await driverScoped(async (env) => {
      const snapshot = await env.snapshot(['/target', '/missing', '/content', '/directory'])
      expect(snapshot).toMatchSnapshot()
      expect(snapshot).toStrictEqual({
        entries: [
          { path: '/content', state: { bytes: Buffer.from([0, 255, 13, 10]), kind: 'file' } },
          { path: '/directory', state: { kind: 'directory' } },
          { path: '/missing', state: { kind: 'missing' } },
          { path: '/target', state: { kind: 'symlink', target: Buffer.from([255, 10]) } },
        ],
      })
    })
  })
})

describe('snapshot equality', () => {
  test.each([
    { path: '/different', state: { bytes: Buffer.from([0, 255]), kind: 'file' as const } },
    { path: '/file', state: { bytes: Buffer.from([0, 254]), kind: 'file' as const } },
    { path: '/file', state: { kind: 'missing' as const } },
    { path: '/file', state: { kind: 'directory' as const } },
    { path: '/file', state: { kind: 'symlink' as const, target: Buffer.from([0, 255]) } },
  ])('native equality sees changed path, bytes, presence or kind: %j', async (entry) => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(
      driverResult([{ data: [0, 255], kind: 'file', path: '/file', target: [] }]),
    )
    await driverScoped(async (env) => {
      await expect(env.snapshot(['/file'])).resolves.not.toStrictEqual({ entries: [entry] })
      await expect(env.snapshot(['/file'])).resolves.not.toStrictEqual({ entries: [] })
    })
  })

  test('native equality sees changed literal link target bytes', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(
      driverResult([{ data: [], kind: 'symlink', path: '/link', target: [255] }]),
    )
    await driverScoped(async (env) => {
      await expect(env.snapshot(['/link'])).resolves.not.toStrictEqual({
        entries: [{ path: '/link', state: { kind: 'symlink', target: Buffer.from([254]) } }],
      })
    })
  })
})

describe('invalid snapshot requests', () => {
  test.each(['', 'bad\0path'])('rejects invalid path %j without executing classification', async (path) => {
    expect.hasAssertions()
    await scoped(async (env) => {
      await expect(env.snapshot([path])).rejects.toBeInstanceOf(TypeError)
    })
    expect(backend.container.exec).not.toHaveBeenCalled()
  })

  test.each(['PermissionError: denied', 'ValueError: Unsupported filesystem kind', 'NotADirectoryError'])(
    'classification failure is not absence: %s',
    async (stderr) => {
      expect.hasAssertions()
      backend.container.exec.mockResolvedValue({
        exitCode: 1,
        output: '',
        stderr: '',
        // oxlint-disable-next-line unicorn/no-null -- The Go driver serializes the observation field as JSON null when an error has no terminal observation.
        stdout: JSON.stringify({ error: stderr, observation: null, ok: false }),
      })
      await driverScoped(async (env) => {
        await expect(env.snapshot(['/path'])).rejects.toThrow(stderr)
      })
    },
  )

  test.each(['null', '[]', '[{}]', '[{"kind":"socket"}]', '[{"kind":"symlink"}]'])(
    'rejects malformed classification %s',
    async (stdout) => {
      expect.hasAssertions()
      backend.container.exec.mockResolvedValue(driverResult(JSON.parse(stdout)))
      await driverScoped(async (env) => {
        await expect(env.snapshot(['/path'])).rejects.toThrow(/^Invalid snapshot (?:classification response|path)$/u)
      })
    },
  )

  test('propagates regular-file read errors', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue({
      ...empty,
      exitCode: 1,
      output: '',
      // oxlint-disable-next-line unicorn/no-null -- The Go driver serializes the observation field as JSON null when an error has no terminal observation.
      stdout: JSON.stringify({ error: 'file read denied', observation: null, ok: false }),
    })
    await driverScoped(async (env) => {
      await expect(env.snapshot(['/file'])).rejects.toThrow('file read denied')
    })
  })
})

describe('snapshot recapture', () => {
  test('recapture returns changed state without changing the baseline', async () => {
    expect.hasAssertions()
    backend.container.exec.mockResolvedValue(driverResult([{ data: [], kind: 'directory', path: '/path', target: [] }]))
    const baseline: FilesystemSnapshot = { entries: [{ path: '/path', state: { kind: 'missing' } }] }
    await driverScoped(async (env) => {
      const observedSnapshot = await env.snapshot(baseline.entries.map(({ path }) => path))
      expect(observedSnapshot.entries).toStrictEqual([{ path: '/path', state: { kind: 'directory' } }])
    })
    expect(baseline.entries).toStrictEqual([{ path: '/path', state: { kind: 'missing' } }])
  })
})
