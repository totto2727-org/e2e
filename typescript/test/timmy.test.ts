import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { ExecutionError, withTerminal } from '@totto2727/caseyard'
import { withTimmyEnvironment, type TimmyOptions } from '@totto2727/caseyard/timmy'
import { test } from 'vitest'

const timmy = process.env['CASEYARD_TIMMY'] ?? 'timmy'
const architecture = process.env['CASEYARD_TIMMY_ARCH'] ?? (process.arch === 'x64' ? 'amd64' : 'arm64')
if (architecture !== 'amd64' && architecture !== 'arm64') throw new TypeError('Use CASEYARD_TIMMY_ARCH=amd64 or arm64')
const platform = `linux/${architecture}` as const
const options = {
  executable: timmy,
  platform,
  driverPath: fileURLToPath(new URL(`../../go/target/driver-linux-${architecture}`, import.meta.url)),
  pull: 'missing',
} satisfies TimmyOptions
const alpine = 'docker.io/library/alpine:3.23'
const success = { exitCode: 0, stdout: '', stderr: '' }

const call = promisify(execFile)

test('builds and loads an OCI image and runs commands without its default entrypoint', async ({ expect, signal }) => {
  const context = await mkdtemp(join(tmpdir(), 'caseyard-timmy-build-'))
  const image = `caseyard-timmy:${crypto.randomUUID()}`
  try {
    await writeFile(
      join(context, 'Dockerfile'),
      `FROM ${alpine}\nWORKDIR /work\nENV CASEYARD_IMAGE=test-image\nUSER 65534:65534\nENTRYPOINT ["/bin/false"]\n`,
    )
    await call(timmy, ['build', '--platform', platform, '-t', image, context], { signal })
    const archive = join(context, 'application.tar')
    await call(timmy, ['image', 'save', '-o', archive, image], { signal })
    await call(timmy, ['image', 'rm', image], { signal })
    await call(timmy, ['image', 'load', '-i', archive], { signal })
    await withTimmyEnvironment(
      image,
      async (env) => {
        const result = await env.run({
          args: [
            'sh',
            '-c',
            'pwd -P; printf "<%s>|<%s>|<%s>" "$CASEYARD_IMAGE" "$1" "$MODE"; printf err >&2; exit 7',
            'case',
            '$HOME; literal',
          ],
          env: ['MODE=old', 'MODE=a=b'],
        })
        expect(result).toEqual({ exitCode: 7, stdout: '/work\n<test-image>|<$HOME; literal>|<a=b>', stderr: 'err' })
        expect(await env.run({ args: ['pwd'], workingDir: '/tmp' })).toEqual({ ...success, stdout: '/tmp\n' })
        expect(await env.run({ args: ['id', '-u'] })).toEqual({ ...success, stdout: '65534\n' })
        expect(await env.run({ args: ['false'] })).toEqual({ ...success, exitCode: 1 })
        await expect(env.run({ args: ['/not-a-caseyard-command'] })).rejects.toBeInstanceOf(ExecutionError)
        await expect(env.run({ args: ['sh', '-c', 'printf partial; kill -TERM $$'] })).rejects.toMatchObject({
          name: 'ExecutionError',
          partialResult: { stdout: 'partial', stderr: '' },
        })
        expect(await env.run({ args: ['cat'] })).toEqual(success)
      },
      { ...options, pull: 'never', signal },
    )
    await call(timmy, ['image', 'inspect', image], { signal })
  } finally {
    try {
      await call(timmy, ['image', 'rm', '--force', image], { timeout: 10_000 })
    } finally {
      await rm(context, { recursive: true, force: true })
    }
  }
})

test('shares bytes, snapshots and terminal input inside one isolated scope', async ({ expect, signal }) => {
  const file = '/tmp/caseyard-timmy-bytes'
  const link = '/tmp/caseyard-timmy-link'
  const bytes = Buffer.from([0, 255, 13, 10])
  await withTimmyEnvironment(
    alpine,
    async (env) => {
      await env.writeFile(file, bytes)
      expect(await env.run({ args: ['stat', '-c', '%a', file] })).toEqual({ ...success, stdout: '644\n' })
      expect(await env.run({ args: ['ln', '-s', './caseyard-timmy-bytes', link] })).toEqual(success)
      expect(await env.readFile(file)).toEqual(bytes)
      expect(await env.pathKind(link)).toBe('symlink')
      expect(await env.readSymlink(link)).toBe('./caseyard-timmy-bytes')
      await expect(env.readFile(link)).rejects.toThrow()
      await expect(env.writeFile(link, Buffer.from('different'))).rejects.toThrow()
      expect(await env.readFile(file)).toEqual(bytes)
      expect((await env.snapshot([link, file])).entries).toEqual([
        { path: file, state: { kind: 'file', bytes } },
        { path: link, state: { kind: 'symlink', target: Buffer.from('./caseyard-timmy-bytes') } },
      ])
      await withTerminal(
        env,
        {
          args: [
            'sh',
            '-c',
            `stty -echo </dev/tty; printf ready >&2; IFS= read -r line; printf '<%s>\\000\\377' "$line"`,
          ],
        },
        {},
        async (terminal) => {
          await terminal.expect('terminal', Buffer.from('ready'))
          await terminal.send(Buffer.from('Timmy\n'))
          const done = await terminal.wait()
          expect(done.stdout).toEqual(Buffer.concat([Buffer.from('<Timmy>'), Buffer.from([0, 255])]))
          expect(done.terminal).toEqual(Buffer.from('ready'))
          expect(done.status).toEqual({ kind: 'exited', code: 0 })
        },
      )
      await withTimmyEnvironment(alpine, async (other) => expect(await other.pathKind(file)).toBe('missing'), {
        ...options,
        signal,
      })
      expect(await env.readFile(file)).toEqual(bytes)
    },
    { ...options, signal },
  )
})

test('does not run the action if Timmy cannot load the local image', async ({ expect, signal }) => {
  let called = false
  await expect(
    withTimmyEnvironment(
      `caseyard-timmy-missing:${crypto.randomUUID()}`,
      async () => {
        called = true
      },
      { ...options, pull: 'never', signal },
    ),
  ).rejects.toThrow('Timmy exited before scope cleanup')
  expect(called).toBe(false)
})

test('cancels a running guest without returning an application exit code', async ({ expect, signal }) => {
  const controller = new AbortController()
  const reason = new Error('cancel Timmy guest')
  const marker = '/tmp/caseyard-timmy-running'
  let executing: Promise<unknown> | undefined
  await expect(
    withTimmyEnvironment(
      alpine,
      async (env) => {
        executing = env
          .run({ args: ['sh', '-c', 'touch "$1" && while :; do :; done', 'case', marker] })
          .catch((error: unknown) => error)
        await expect.poll(() => env.pathKind(marker), { timeout: 8_000 }).toBe('file')
        controller.abort(reason)
      },
      { ...options, signal: AbortSignal.any([signal, controller.signal]) },
    ),
  ).rejects.toBe(reason)
  expect(await executing).toBeInstanceOf(ExecutionError)
  expect(await executing).toMatchObject({ cause: reason, partialResult: { stdout: '', stderr: '' } })
  expect(await executing).not.toHaveProperty('partialResult.exitCode')
  await withTimmyEnvironment(alpine, async (env) => expect(await env.pathKind(marker)).toBe('missing'), {
    ...options,
    signal,
  })
})
