import { readFile } from 'node:fs/promises'

import { ExecutionError, installDriver, withTerminal } from '@totto2727/caseyard'
import { withUnkernelEnvironment } from '@totto2727/caseyard/unkernel'
import { test } from 'vitest'

const empty = { exitCode: 0, stdout: '', stderr: '' }

test('runs guest commands with literal arguments, environment, and separate output', async ({ expect, signal }) => {
  await withUnkernelEnvironment(
    async (env) => {
      expect(await env.run({ args: ['echo', 'hello from the guest'] })).toEqual({
        ...empty,
        stdout: 'hello from the guest\n',
      })
      const workingDir = '/tmp/caseyard work'
      expect(await env.run({ args: ['mkdir', workingDir] })).toEqual(empty)
      expect(
        await env.run({
          args: [
            'sh',
            '-c',
            'pwd -P; printf "%s|<%s>|<%s>\\n" "$CASEYARD_MODE" "$1" "$2"; printf "diagnostic\\n" >&2; exit 7',
            'caseyard',
            '',
            '$HOME; literal argument',
          ],
          workingDir,
          env: ['CASEYARD_MODE=ignored', 'CASEYARD_MODE=guest=value'],
        }),
      ).toEqual({
        exitCode: 7,
        stdout: `${workingDir}\nguest=value|<>|<$HOME; literal argument>\n`,
        stderr: 'diagnostic\n',
      })
    },
    { signal },
  )
})

test('preserves file bytes, mode, and physical paths within an isolated guest', async ({ expect, signal }) => {
  const directory = '/tmp/caseyard state'
  const file = `${directory}/binary file`
  const link = `${directory}/literal link`
  const dangling = `${directory}/dangling link`
  const missing = `${directory}/missing file`
  const fifo = `${directory}/named pipe`
  const bytes = Buffer.from([0, 255, 10, 13, 1])
  const closed = await withUnkernelEnvironment(
    async (env) => {
      expect(await env.run({ args: ['mkdir', directory] })).toEqual(empty)
      await env.writeFile(file, bytes)
      expect(await env.readFile(file)).toEqual(bytes)
      expect(await env.run({ args: ['stat', '-c', '%a', file] })).toEqual({ ...empty, stdout: '644\n' })
      expect(await env.run({ args: ['ln', '-s', 'binary file', link] })).toEqual(empty)
      expect(await env.run({ args: ['ln', '-s', 'missing file', dangling] })).toEqual(empty)
      expect(await env.run({ args: ['mkfifo', fifo] })).toEqual(empty)
      expect(await env.pathKind(directory)).toBe('directory')
      expect(await env.pathKind(file)).toBe('file')
      expect(await env.pathKind(link)).toBe('symlink')
      expect(await env.pathKind(dangling)).toBe('symlink')
      expect(await env.pathKind(missing)).toBe('missing')
      expect(await env.pathKind(fifo)).toBe('other')
      expect(await env.readSymlink(link)).toBe('binary file')
      expect(await env.readSymlink(dangling)).toBe('missing file')
      await expect(env.readFile(link)).rejects.toThrow('Expected one regular file')
      await expect(env.readFile(fifo)).rejects.toThrow('Expected one regular file')
      await expect(env.readFile(missing)).rejects.toThrow('Guest file read failed')
      await expect(env.writeFile(`${missing}/file`, bytes)).rejects.toThrow('Parent directory does not exist')
      return env.signal
    },
    { signal },
  )
  expect(closed.aborted).toBe(true)
  await withUnkernelEnvironment(
    async (env) => {
      expect(await env.pathKind(directory)).toBe('missing')
    },
    { signal },
  )
})

test('does not start the test callback for an already-cancelled scope', async ({ expect }) => {
  const reason = new Error('cancel before boot')
  await expect(
    withUnkernelEnvironment(
      async () => {
        throw new Error('callback ran after cancellation')
      },
      { signal: AbortSignal.abort(reason) },
    ),
  ).rejects.toBe(reason)
})

test('installs the static driver for snapshots and interactive terminal input', async ({ expect, signal }) => {
  await withUnkernelEnvironment(
    async (env) => {
      await installDriver(env, await readFile(new URL('../../go/target/driver-linux-arm64', import.meta.url)))
      const file = '/tmp/caseyard-binary'
      const link = '/tmp/caseyard-link'
      const bytes = Buffer.from([0, 255, 13, 10])
      await env.writeFile(file, bytes)
      expect(await env.run({ args: ['ln', '-s', './caseyard-binary', link] })).toEqual(empty)
      expect((await env.snapshot([link, file])).entries).toEqual([
        { path: file, state: { kind: 'file', bytes } },
        { path: link, state: { kind: 'symlink', target: Buffer.from('./caseyard-binary') } },
      ])
      await withTerminal(
        env,
        {
          args: [
            'sh',
            '-c',
            `stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>\\000\\377' "$line"`,
          ],
        },
        {},
        async (terminal) => {
          const ready = await terminal.expect('terminal', Buffer.from('ready'))
          expect(ready.status).toEqual({ kind: 'running' })
          await terminal.send(Buffer.from('guest input\n'))
          const done = await terminal.wait()
          expect(done.stdout).toEqual(Buffer.concat([Buffer.from('<guest input>'), Buffer.from([0, 255])]))
          expect(done.terminal).toEqual(Buffer.from('ready'))
          expect(done.status).toEqual({ kind: 'exited', code: 0 })
        },
      )
    },
    { signal },
  )
})

test('promptly cancels a running CPU-bound guest command', async ({ expect, signal }) => {
  const controller = new AbortController()
  const reason = new Error('cancel guest')
  let cancelledAt = Number.NaN
  let command: Promise<unknown> | undefined
  await expect(
    withUnkernelEnvironment(
      async (env) => {
        const marker = '/tmp/caseyard-running'
        command = env
          .run({ args: ['sh', '-c', 'touch "$1" && while :; do :; done', 'caseyard', marker] })
          .catch((error: unknown) => error)
        await expect.poll(() => env.pathKind(marker), { timeout: 10_000 }).toBe('file')
        cancelledAt = performance.now()
        controller.abort(reason)
        await command
      },
      { signal: AbortSignal.any([signal, controller.signal]) },
    ),
  ).rejects.toBe(reason)
  expect(performance.now() - cancelledAt).toBeLessThan(5_000)
  const error = await command
  expect(error).toBeInstanceOf(ExecutionError)
  expect(error).toMatchObject({ cause: reason })
  expect(error).not.toHaveProperty('partialResult.exitCode')
})
