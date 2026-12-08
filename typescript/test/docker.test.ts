import { describe, test } from '@effect/vitest'
import { DeadlineError, withEnvironment } from '@totto2727/caseyard'

import { empty, image, installFixtureDriver, useDockerSuite } from './docker-fixture.ts'

describe('container commands', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('greeting', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        expect(await env.run({ args: ['echo', 'hello from e2e'] })).toEqual({
          exitCode: 0,
          stderr: '',
          stdout: 'hello from e2e\n',
        })
      },
      signal,
    )
  })

  test.concurrent('file workflow', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        expect(await env.run({ args: ['sh', '-c', 'echo first > /workspace/result.txt'] })).toEqual(empty)
        expect(await env.run({ args: ['sh', '-c', 'echo second >> /workspace/result.txt'] })).toEqual(empty)
        expect(await env.run({ args: ['cat', '/workspace/result.txt'] })).toEqual({
          ...empty,
          stdout: 'first\nsecond\n',
        })
        expect(await env.readFile('/workspace/result.txt')).toEqual(Buffer.from('first\nsecond\n'))
        const bytes = Buffer.from([0, 255, 10, 13, 1])
        await env.writeFile('/workspace/binary', bytes)
        expect(await env.readFile('/workspace/binary')).toEqual(bytes)
        expect(await env.run({ args: ['stat', '-c', '%a', '/workspace/binary'] })).toEqual({
          ...empty,
          stdout: '644\n',
        })
      },
      signal,
    )
  })

  test.concurrent('expected failure', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        expect(await env.run({ args: ['sh', '-c', 'echo expected-failure; exit 7'] })).toEqual({
          exitCode: 7,
          stderr: '',
          stdout: 'expected-failure\n',
        })
      },
      signal,
    )
  })

  test.concurrent('separate streams', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        expect(
          await env.run({
            args: ['sh', '-c', String.raw`printf "%s:%s\n" "$HOME" "$PWD"; printf "diagnostic\n" >&2; exit 7`],
            env: ['HOME=/workspace/synthetic-home'],
            workingDir: '/workspace',
          }),
        ).toEqual({ exitCode: 7, stderr: 'diagnostic\n', stdout: '/workspace/synthetic-home:/workspace\n' })
      },
      signal,
    )
  })
})

describe('container paths and deadline', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('physical paths', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await env.writeFile('/workspace/result.txt', Buffer.from('fixture\n'))
        expect(await env.run({ args: ['mkdir', '/workspace/directory'] })).toStrictEqual(empty)
        expect(await env.run({ args: ['ln', '-s', 'result.txt', '/workspace/link'] })).toStrictEqual(empty)
        expect(await env.run({ args: ['ln', '-s', 'missing.txt', '/workspace/dangling'] })).toStrictEqual(empty)
        expect(await env.run({ args: ['ln', '-s', 'directory', '/workspace/directory-link'] })).toStrictEqual(empty)
        expect(await env.pathKind('/workspace/result.txt')).toBe('file')
        expect(await env.pathKind('/workspace/directory')).toBe('directory')
        expect(await env.pathKind('/workspace/missing.txt')).toBe('missing')
        expect(await env.pathKind('/workspace/link')).toBe('symlink')
        expect(await env.pathKind('/workspace/dangling')).toBe('symlink')
        expect(await env.pathKind('/workspace/directory-link')).toBe('symlink')
        expect(await env.readSymlink('/workspace/link')).toBe('result.txt')
        expect(await env.readSymlink('/workspace/dangling')).toBe('missing.txt')
        expect(await env.run({ args: ['mkfifo', '/workspace/fifo'] })).toEqual(empty)
        expect(await env.pathKind('/workspace/fifo')).toBe('other')
        await expect(env.readSymlink('/workspace/result.txt')).rejects.toThrow()
      },
      signal,
    )
  })

  test.concurrent('deadline', async ({ expect, signal }) => {
    expect.hasAssertions()
    const started = performance.now()
    await expect(
      withEnvironment(
        image,
        async (env) => {
          await checkIdentity(env)
          await expect(env.run({ args: ['sleep', 'infinity'] })).rejects.toMatchObject({
            cause: new DeadlineError(),
            name: 'ExecutionError',
            partialResult: { stderr: '', stdout: '' },
          })
          expect(performance.now() - started).toBeLessThan(70_000)
        },
        signal,
      ),
    ).rejects.toBeInstanceOf(DeadlineError)
  })
})

describe('filesystem snapshots', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('filesystem snapshots preserve physical kinds and save sorted changes', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await env.writeFile('/workspace/binary', Buffer.from([0, 255, 10, 13]))
        expect(
          await env.run({
            args: [
              'sh',
              '-c',
              'mkdir /workspace/directory; ln -s binary /workspace/link; ln -s missing /workspace/dangling',
            ],
          }),
        ).toEqual(empty)
        const paths = [
          '/workspace/missing',
          '/workspace/link',
          '/workspace/binary',
          '/workspace/directory',
          '/workspace/dangling',
        ]
        const before = await env.snapshot(paths)
        expect(before.entries).toEqual([
          { path: '/workspace/binary', state: { bytes: Buffer.from([0, 255, 10, 13]), kind: 'file' } },
          { path: '/workspace/dangling', state: { kind: 'symlink', target: Buffer.from('missing') } },
          { path: '/workspace/directory', state: { kind: 'directory' } },
          { path: '/workspace/link', state: { kind: 'symlink', target: Buffer.from('binary') } },
          { path: '/workspace/missing', state: { kind: 'missing' } },
        ])
        expect(before).toMatchSnapshot('initial physical state')
        expect(await env.snapshot(paths)).toEqual(before)
        await env.writeFile('/workspace/directory/ignored', Buffer.from('no recursion'))
        expect(await env.snapshot(paths)).toEqual(before)
        await env.writeFile('/workspace/binary', Buffer.from([0, 254, 10, 13]))
        expect(
          await env.run({
            args: [
              'sh',
              '-c',
              'rm /workspace/link; ln -s ./binary /workspace/link; rmdir /workspace/directory 2>/dev/null || rm -r /workspace/directory; touch /workspace/directory; mkdir /workspace/missing',
            ],
          }),
        ).toEqual(empty)
        expect(await env.snapshot(paths)).toMatchSnapshot('changed physical state')
        expect(before.entries[0]).toEqual({
          path: '/workspace/binary',
          state: { bytes: Buffer.from([0, 255, 10, 13]), kind: 'file' },
        })
      },
      signal,
    )
  })
})

describe('filesystem snapshot edge cases', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('filesystem snapshots detect JSON whitespace bytes and deletion at whitespace paths', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        const path = '/workspace/config file.json'
        await env.writeFile(path, Buffer.from('{"value":1}\n'))
        const before = await env.snapshot([path])
        await env.writeFile(path, Buffer.from('{ "value": 1 }\n\n'))
        const changed = await env.snapshot([path])
        expect(changed.entries).toEqual([{ path, state: { bytes: Buffer.from('{ "value": 1 }\n\n'), kind: 'file' } }])
        expect(await env.run({ args: ['rm', path] })).toEqual(empty)
        const observedSnapshot = await env.snapshot([path])
        expect(observedSnapshot.entries).toEqual([{ path, state: { kind: 'missing' } }])
        expect(before.entries).toEqual([{ path, state: { bytes: Buffer.from('{"value":1}\n'), kind: 'file' } }])
      },
      signal,
    )
  })

  test.concurrent('filesystem snapshots reject special files and non-directory path errors', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        expect(await env.run({ args: ['mkfifo', '/workspace/fifo'] })).toEqual(empty)
        await expect(env.snapshot(['/workspace/fifo'])).rejects.toThrow(/unsupported/iu)
        await env.writeFile('/workspace/file', Buffer.from('file'))
        await expect(env.snapshot(['/workspace/file/child'])).rejects.toThrow(/not a directory/iu)
      },
      signal,
    )
  })

  test.concurrent('filesystem snapshots preserve arbitrary literal link target bytes', async ({ expect, signal }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        expect(await env.run({ args: ['sh', '-c', String.raw`ln -s "$(printf "\377")" /workspace/raw-link`] })).toEqual(
          empty,
        )
        const observedSnapshot = await env.snapshot(['/workspace/raw-link'])
        expect(observedSnapshot.entries).toEqual([
          { path: '/workspace/raw-link', state: { kind: 'symlink', target: Buffer.from([255]) } },
        ])
      },
      signal,
    )
  })
})
