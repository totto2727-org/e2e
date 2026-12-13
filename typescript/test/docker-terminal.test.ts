import { assert, describe, test } from '@effect/vitest'
import { withEnvironment, withTerminal } from '@totto2727/caseyard'
import type { TerminalSession } from '@totto2727/caseyard'

import { DockerTestFailure, docker, empty, image, installFixtureDriver, useDockerSuite } from './docker-fixture.ts'

describe('terminal input and output', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('terminal keeps raw stdout separate and observes restored termios after input', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        const command = {
          args: [
            'sh',
            '-c',
            `saved=$(stty -g < /dev/tty); stty -echo -icanon -isig -opost min 1 time 0 < /dev/tty; printf '\\033[?1049hready' >&2; dd bs=1 count=1 2>/dev/null | od -An -tu1; printf '\\000\\377'; stty "$saved" < /dev/tty; printf '\\033[?1049l' >&2; exit 7`,
          ],
        }
        await withTerminal(env, command, { columns: 80, rows: 20 }, async (session) => {
          const ready = await session.expect('terminal', Buffer.from('\u001B[?1049hready'))
          expect(ready.status).toEqual({ kind: 'running' })
          expect(ready.termiosRestored).toBe(false)
          await session.send(Buffer.from([3]))
          const done = await session.wait()
          expect(done.stdout).toEqual(Buffer.concat([Buffer.from('   3\n'), Buffer.from([0, 255])]))
          expect(done.terminal).toEqual(Buffer.from('\u001B[?1049hready\u001B[?1049l'))
          expect(done.status).toEqual({ code: 7, kind: 'exited' })
          expect(done.termiosRestored).toBe(true)
          expect(done.currentTermios).toEqual(done.initialTermios)
        })
      },
      signal,
    )
  })

  test.concurrent('terminal finite pipe input reports unread bytes and application failure', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        const input = Buffer.from([0, 255, 13, 10])
        await withTerminal(env, { args: ['sh', '-c', 'cat; printf eof >&2'] }, { input }, async (session) => {
          const done = await session.wait()
          expect(done.stdout).toEqual(input)
          expect(done.terminal).toEqual(Buffer.from('eof'))
          expect(done.unreadInput).toEqual(Buffer.alloc(0))
          expect(done.status).toEqual({ code: 0, kind: 'exited' })
        })
        await withTerminal(
          env,
          { args: ['sh', '-c', String.raw`printf "\377"; printf "ready" >&2; exit 7`] },
          { input },
          async (session) => {
            const done = await session.wait()
            expect(done.stdout).toEqual(Buffer.from([255]))
            expect(done.terminal).toEqual(Buffer.from('ready'))
            expect(done.unreadInput).toEqual(input)
            expect(done.status).toEqual({ code: 7, kind: 'exited' })
            expect(done.termiosRestored).toBe(true)
            await expect(session.send(Buffer.from('x'))).rejects.toThrow('pipe')
          },
        )
      },
      signal,
    )
  })
})

describe('non-root terminal driver installation', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('non-root images install executable drivers without changing ordinary file modes', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    const nonrootImage = 'e2e-example-nonroot:local'
    const original = await docker('image', 'inspect', '--format', '{{.Id}}', nonrootImage)
    await withEnvironment(
      nonrootImage,
      async (env) => {
        await checkIdentity(env, original)
        const identityResult = await env.run({ args: ['id', '-u'] })
        expect(identityResult.stdout.trim()).not.toBe('0')
        await installFixtureDriver(env)
        await env.writeFile('/tmp/nonroot-file', Buffer.from([0, 255]))
        expect(await env.run({ args: ['stat', '-c', '%a', '/tmp/nonroot-file'] })).toEqual({
          ...empty,
          stdout: '644\n',
        })
        const observedSnapshot = await env.snapshot(['/tmp/nonroot-file'])
        expect(observedSnapshot.entries).toEqual([
          { path: '/tmp/nonroot-file', state: { bytes: Buffer.from([0, 255]), kind: 'file' } },
        ])
        await withTerminal(
          env,
          { args: ['sh', '-c', String.raw`printf "\377"; printf nonroot >&2`] },
          undefined,
          async (terminal) => {
            const result = await terminal.wait()
            expect(result.stdout).toEqual(Buffer.from([255]))
            expect(result.terminal).toEqual(Buffer.from('nonroot'))
            expect(result.status).toEqual({ code: 0, kind: 'exited' })
          },
        )
      },
      signal,
    )
    expect(await docker('image', 'inspect', '--format', '{{.Id}}', nonrootImage)).toBe(original)
  })
})

describe('interactive terminal sessions', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('terminal resize reaches the foreground process and retains trailing matches', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              `trap 'stty size < /dev/tty >&2; exit 0' WINCH; printf 'ready:tail' >&2; while :; do sleep 1; done`,
            ],
          },
          undefined,
          async (session) => {
            await session.expect('terminal', Buffer.from('ready:'))
            await session.expect('terminal', Buffer.from('tail'))
            await session.resize(12, 34)
            await session.expect('terminal', Buffer.from('12 34\r\n'))
            const terminalObservationResult = await session.wait()
            expect(terminalObservationResult.status).toEqual({ code: 0, kind: 'exited' })
          },
        )
      },
      signal,
    )
  })

  test.concurrent('terminal expectation timeout retains diagnostics and literal Ctrl-D supplies EOF', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await withTerminal(env, { args: ['sh', '-c', 'printf ready >&2; cat'] }, undefined, async (session) => {
          await session.expect('terminal', Buffer.from('ready'))
          await expect(session.expect('stdout', Buffer.from('missing'), 0.1)).rejects.toMatchObject({
            name: 'TerminalError',
            observation: { status: { kind: 'running' }, stdout: Buffer.alloc(0), terminal: Buffer.from('ready') },
          })
          expect(await env.pathKind('/workspace')).toBe('directory')
          await session.send(Buffer.from([4]))
          const result = await session.wait()
          expect(result.status).toEqual({ code: 0, kind: 'exited' })
          expect(result.stdout).toEqual(Buffer.alloc(0))
          expect(result.termiosRestored).toBe(true)
        })
      },
      signal,
    )
  })
})

describe('terminal signals and cleanup', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('terminal signals and callback failure clean up a surviving process and invalidate handles', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              `saved=$(stty -g < /dev/tty); stty raw -echo < /dev/tty; trap 'stty "$saved" < /dev/tty; printf "\\033[?25h\\033[?1049l" >&2; exit 130' INT; printf '\\033[?1049h\\033[?25lready' >&2; while :; do sleep 0.02; done`,
            ],
          },
          undefined,
          async (session) => {
            await session.expect('terminal', Buffer.from('ready'))
            await session.signal('SIGINT')
            const done = await session.wait()
            expect(done.status).toEqual({ code: 130, kind: 'exited' })
            expect(done.terminal).toEqual(Buffer.from('\u001B[?1049h\u001B[?25lready\u001B[?25h\u001B[?1049l'))
            expect(done.termiosRestored).toBe(true)
            expect(done.currentTermios).toEqual(done.initialTermios)
          },
        )
        const handle: { session: TerminalSession | undefined } = { session: undefined }
        const cause = new DockerTestFailure({ message: 'consumer assertion failed' })
        await expect(
          withTerminal(
            env,
            { args: ['sh', '-c', 'echo $$ > /workspace/terminal-pid; printf ready >&2; exec sleep infinity'] },
            undefined,
            async (session) => {
              handle.session = session
              await session.expect('terminal', Buffer.from('ready'))
              throw cause
            },
          ),
        ).rejects.toBe(cause)
        assert.isDefined(handle.session, 'Expected a terminal session')
        await expect(handle.session.observe()).rejects.toThrow('closed')
        const probeResult = await env.run({ args: ['sh', '-c', 'kill -0 "$(cat /workspace/terminal-pid)"'] })
        expect(probeResult.exitCode).not.toBe(0)
        expect(await env.run({ args: ['sh', '-c', 'find /tmp -maxdepth 1 -name "caseyard-pty-*" -print'] })).toEqual(
          empty,
        )
      },
      signal,
    )
  })
})

describe('terminal rendering: raw keys and TERM', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('terminal raw keys preserve argv cwd HOME TERM and repeated split prompts', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        const keys = Buffer.from([27, 91, 65, 27, 91, 66, 32, 13, 27, 4, 3])
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              `saved=$(stty -g < /dev/tty); stty raw -echo < /dev/tty; printf pro >&2; printf fragment; dd bs=1 count=1 2>/dev/null >/dev/null; printf 'mpt>' >&2; dd bs=1 count=11 2>/dev/null; printf 'prompt>' >&2; dd bs=1 count=1 2>/dev/null; stty "$saved" < /dev/tty; printf '\\000%s\\000%s\\000%s\\000%s\\000%s\\000%s' "$1" "$2" "$3" "$PWD" "$HOME" "$TERM"`,
              'fixture',
              'a b',
              '',
              '$(literal)',
            ],
            env: ['HOME=/workspace/caller-home', 'TERM=xterm-256color'],
            workingDir: '/workspace',
          },
          undefined,
          async (terminal) => {
            await terminal.expect('stdout', Buffer.from('fragment'))
            await expect(terminal.expect('terminal', Buffer.from('prompt>'), 0.1)).rejects.toMatchObject({
              name: 'TerminalError',
              observation: { terminal: Buffer.from('pro') },
            })
            await terminal.send(Buffer.from('!'))
            await terminal.expect('terminal', Buffer.from('prompt>'))
            await terminal.send(keys)
            await terminal.expect('terminal', Buffer.from('prompt>'))
            await expect(terminal.expect('terminal', Buffer.from('prompt>'), 0.1)).rejects.toMatchObject({
              name: 'TerminalError',
            })
            await terminal.send(Buffer.from('x'))
            const done = await terminal.wait()
            expect(done.stdout).toEqual(
              Buffer.concat([
                Buffer.from('fragment'),
                keys,
                Buffer.from('x\0a b\0\0$(literal)\0/workspace\0/workspace/caller-home\0xterm-256color'),
              ]),
            )
            expect(done.terminal).toEqual(Buffer.from('prompt>prompt>'))
            expect(done.status).toEqual({ code: 0, kind: 'exited' })
            expect(done.termiosRestored).toBe(true)
          },
        )
      },
      signal,
    )
  })

  test.concurrent('terminal unsupported TERM is observable without changing explicit filesystem state', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await env.writeFile('/workspace/config', Buffer.from([0, 255]))
        const before = await env.snapshot(['/workspace/config', '/workspace/absent'])
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              'test "$TERM" = unsupported-caseyard && { printf "unsupported:%s" "$TERM" >&2; exit 7; }; exit 9',
            ],
            env: ['TERM=unsupported-caseyard'],
          },
          undefined,
          async (terminal) => {
            const done = await terminal.wait()
            expect(done.stdout).toEqual(Buffer.alloc(0))
            expect(done.terminal).toEqual(Buffer.from('unsupported:unsupported-caseyard'))
            expect(done.status).toEqual({ code: 7, kind: 'exited' })
            expect(done.termiosRestored).toBe(true)
          },
        )
        expect(await env.snapshot(before.entries.map(({ path }) => path))).toEqual(before)
      },
      signal,
    )
  })
})

describe('terminal rendering: tiny resize recovery', () => {
  const { checkIdentity } = useDockerSuite()

  test.concurrent('terminal tiny Enter is a no-op before long-list resize recovery and Escape cancellation', async ({
    expect,
    signal,
  }) => {
    expect.hasAssertions()
    await withEnvironment(
      image,
      async (env) => {
        await checkIdentity(env)
        await installFixtureDriver(env)
        await env.writeFile('/workspace/config', Buffer.from([0, 255]))
        expect(await env.run({ args: ['ln', '-s', 'config', '/workspace/config-link'] })).toEqual(empty)
        const before = await env.snapshot(['/workspace/config', '/workspace/config-link', '/workspace/absent'])
        const list = Buffer.from(
          Array.from({ length: 4096 }, (_item, index) => `row${String(index).padStart(4, '0')}\n`).join(''),
        )
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              `saved=$(stty -g < /dev/tty); stty raw -echo < /dev/tty; trap 'stty "$saved" < /dev/tty; printf "\\033[?25h\\033[?1049l" >&2' EXIT; printf '\\033[?1049h\\033[?25ltiny>' >&2; dd bs=1 count=1 2>/dev/null >/dev/null; resized=no; trap 'resized=yes' WINCH; printf ignored >&2; while [ "$resized" = no ]; do sleep 0.02; done; stty size < /dev/tty >&2; i=0; while [ "$i" -lt 4096 ]; do printf 'row%04d\\n' "$i" >&2; i=$((i+1)); done; printf 'list-end>' >&2; dd bs=1 count=3 2>/dev/null >/dev/null; printf 'page4095>' >&2; dd bs=1 count=3 2>/dev/null >/dev/null; printf 'page4094>' >&2; dd bs=1 count=1 2>/dev/null >/dev/null`,
            ],
          },
          { columns: 1, rows: 1 },
          async (terminal) => {
            await terminal.expect('terminal', Buffer.from('tiny>'))
            await terminal.send(Buffer.from([13]))
            await terminal.expect('terminal', Buffer.from('ignored'))
            expect(await env.snapshot(before.entries.map(({ path }) => path))).toEqual(before)
            const terminalObservationResult = await terminal.observe()
            expect(terminalObservationResult.status).toEqual({ kind: 'running' })
            await terminal.resize(24, 80)
            await terminal.expect('terminal', Buffer.from('24 80\n'))
            await terminal.expect('terminal', Buffer.from('list-end>'))
            await terminal.send(Buffer.from('\u001B[B'))
            await terminal.expect('terminal', Buffer.from('page4095>'))
            await terminal.send(Buffer.from('\u001B[A'))
            await terminal.expect('terminal', Buffer.from('page4094>'))
            await terminal.send(Buffer.from([27]))
            const done = await terminal.wait()
            expect(done.stdout).toEqual(Buffer.alloc(0))
            expect(done.terminal).toEqual(
              Buffer.concat([
                Buffer.from('\u001B[?1049h\u001B[?25ltiny>ignored24 80\n'),
                list,
                Buffer.from('list-end>page4095>page4094>\u001B[?25h\u001B[?1049l'),
              ]),
            )
            expect(done.status).toEqual({ code: 0, kind: 'exited' })
            expect(done.termiosRestored).toBe(true)
          },
        )
        expect(await env.snapshot(before.entries.map(({ path }) => path))).toEqual(before)
      },
      signal,
    )
  })
})
