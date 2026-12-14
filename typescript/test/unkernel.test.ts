// oxlint-disable-next-line rules/no-node-imports -- Acceptance tests manage a temporary cache directory and read the compiled static driver.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
// oxlint-disable-next-line rules/no-node-imports -- Acceptance tests create an isolated temporary cache directory under os.tmpdir().
import { tmpdir } from 'node:os'
// oxlint-disable-next-line rules/no-node-imports -- Acceptance tests resolve fixture and cache paths.
import nodePath from 'node:path'

import { afterAll, describe, expect, test } from '@effect/vitest'
import { ExecutionError, installDriver, withTerminal } from '@totto2727/caseyard'
import { closeUnkernelHosts, prepareUnkernelImage, withUnkernelEnvironment } from '@totto2727/caseyard/unkernel'

const empty = { exitCode: 0, stderr: '', stdout: '' }
const hostBinary = nodePath.resolve(import.meta.dirname, '../../unkernel/target/release/caseyard-unkernel')
const baseOptions = { hostBinary }
const cancellationBudgetMs = 5000
const pollTimeoutMs = 10_000

describe('unkernel-rs hash cache', () => {
  test('reuses hash-cached EROFS and live RAM snapshot across repeated preparations', async ({ signal }) => {
    const cacheDir = await mkdtemp(nodePath.join(tmpdir(), 'caseyard-unkernel-cache-'))
    try {
      const first = await prepareUnkernelImage({ ...baseOptions, cacheDir, signal })
      expect(first).toMatchObject({ erofsCacheHit: false, snapshotCacheHit: false })
      expect(first.erofsHash).toMatch(/^[0-9a-f]{64}$/u)

      const second = await prepareUnkernelImage({ ...baseOptions, cacheDir, signal })
      expect(second).toMatchObject({
        erofsCacheHit: true,
        erofsHash: first.erofsHash,
        snapshotCacheHit: true,
        snapshotHash: first.snapshotHash,
      })
    } finally {
      await rm(cacheDir, { force: true, recursive: true })
    }
  })
})

describe('unkernel-rs user-based execution and isolation', () => {
  afterAll(async () => {
    await closeUnkernelHosts()
  })

  test('defaults to non-root user in /home/user with passwordless sudo and preserves argv/env/streams', async ({
    signal,
  }) => {
    expect.hasAssertions()
    await withUnkernelEnvironment(
      async (env) => {
        await expect(
          Promise.all([
            env.run({ args: ['id', '-un'] }),
            env.run({ args: ['pwd', '-P'] }),
            env.run({ args: ['sudo', '-n', 'id', '-u'] }),
          ]),
        ).resolves.toStrictEqual([
          { ...empty, stdout: 'user\n' },
          { ...empty, stdout: '/home/user\n' },
          { ...empty, stdout: '0\n' },
        ])
        const nixVersion = await env.run({ args: ['nix', '--version'] })
        expect(nixVersion).toMatchObject({ exitCode: 0, stderr: '' })
        expect(nixVersion.stdout).toMatch(/^nix \(Nix\) /u)

        const workingDir = '/home/user/caseyard work'
        await expect(env.run({ args: ['mkdir', workingDir] })).resolves.toStrictEqual(empty)
        await expect(
          env.run({
            args: [
              'sh',
              '-c',
              String.raw`pwd -P; printf "%s|<%s>|<%s>\n" "$CASEYARD_MODE" "$1" "$2"; printf "diagnostic\n" >&2; exit 7`,
              'caseyard',
              '',
              '$HOME; literal argument',
            ],
            env: ['CASEYARD_MODE=ignored', 'CASEYARD_MODE=guest=value'],
            workingDir,
          }),
        ).resolves.toStrictEqual({
          exitCode: 7,
          stderr: 'diagnostic\n',
          stdout: `${workingDir}\nguest=value|<>|<$HOME; literal argument>\n`,
        })
      },
      { ...baseOptions, signal },
    )
  })

  test('preserves exact file bytes, mode 0644, user ownership, and clean isolation across cloned VMs', async ({
    signal,
  }) => {
    expect.hasAssertions()
    const directory = '/home/user/caseyard state'
    const file = `${directory}/binary file`
    const bytes = Buffer.from([0, 255, 10, 13, 1])

    const closed = await withUnkernelEnvironment(
      async (env) => {
        await expect(env.run({ args: ['mkdir', directory] })).resolves.toStrictEqual(empty)
        await env.writeFile(file, bytes)
        await expect(env.readFile(file)).resolves.toStrictEqual(bytes)
        await expect(env.run({ args: ['stat', '-c', '%a %U', file] })).resolves.toStrictEqual({
          ...empty,
          stdout: '644 user\n',
        })
        return env.signal
      },
      { ...baseOptions, signal },
    )
    expect(closed.aborted).toBe(true)

    await withUnkernelEnvironment(
      async (env) => {
        await expect(env.pathKind(directory)).resolves.toBe('missing')
      },
      { ...baseOptions, signal },
    )
  })
})

describe('unkernel-rs physical paths and symlinks', () => {
  afterAll(async () => {
    await closeUnkernelHosts()
  })

  test('classifies physical paths, reads literal symlinks, and rejects non-regular reads', async ({ signal }) => {
    expect.hasAssertions()
    const directory = '/home/user/caseyard paths'
    const file = `${directory}/regular`
    const link = `${directory}/link`
    const dangling = `${directory}/dangling`
    const missing = `${directory}/missing`
    const fifo = `${directory}/fifo`
    const bytes = Buffer.from([1, 2, 3])

    await withUnkernelEnvironment(
      async (env) => {
        await env.run({ args: ['mkdir', directory] })
        await env.writeFile(file, bytes)
        await env.run({ args: ['ln', '-s', 'regular', link] })
        await env.run({ args: ['ln', '-s', 'missing', dangling] })
        await env.run({ args: ['mkfifo', fifo] })
        expect([
          await env.pathKind(directory),
          await env.pathKind(file),
          await env.pathKind(link),
          await env.pathKind(dangling),
          await env.pathKind(missing),
          await env.pathKind(fifo),
        ]).toStrictEqual(['directory', 'file', 'symlink', 'symlink', 'missing', 'other'])
        expect([await env.readSymlink(link), await env.readSymlink(dangling)]).toStrictEqual(['regular', 'missing'])
        await expect(env.readFile(link)).rejects.toThrow('Expected one regular file')
        await expect(env.readFile(fifo)).rejects.toThrow('Expected one regular file')
        await expect(env.writeFile(`${missing}/file`, bytes)).rejects.toThrow('Parent directory does not exist')
      },
      { ...baseOptions, signal },
    )
  })
})

describe('unkernel-rs static driver and cancellation', () => {
  afterAll(async () => {
    await closeUnkernelHosts()
  })

  test('installs the static driver for snapshots and interactive terminal sessions', async ({ signal }) => {
    expect.hasAssertions()
    await withUnkernelEnvironment(
      async (env) => {
        await installDriver(env, await readFile(new URL('../../go/target/driver-linux-arm64', import.meta.url)))
        const file = '/home/user/caseyard-binary'
        const link = '/home/user/caseyard-link'
        const bytes = Buffer.from([0, 255, 13, 10])
        await env.writeFile(file, bytes)
        await env.run({ args: ['ln', '-s', './caseyard-binary', link] })
        const snap = await env.snapshot([link, file])
        expect(snap.entries).toStrictEqual([
          { path: file, state: { bytes, kind: 'file' } },
          { path: link, state: { kind: 'symlink', target: Buffer.from('./caseyard-binary') } },
        ])
        await withTerminal(
          env,
          {
            args: [
              'sh',
              '-c',
              String.raw`stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>\000\377' "$line"`,
            ],
          },
          { columns: 120, rows: 40 },
          async (terminal) => {
            const ready = await terminal.expect('terminal', Buffer.from('ready'))
            expect(ready.status).toStrictEqual({ kind: 'running' })
            await terminal.send(Buffer.from('guest input\n'))
            const done = await terminal.wait()
            expect(done).toMatchObject({
              status: { code: 0, kind: 'exited' },
              stdout: Buffer.concat([Buffer.from('<guest input>'), Buffer.from([0, 255])]),
              terminal: Buffer.from('ready'),
            })
          },
        )
      },
      { ...baseOptions, signal },
    )
  })

  test('promptly cancels a running CPU-bound guest command', async ({ signal }) => {
    expect.hasAssertions()
    const controller = new AbortController()
    // oxlint-disable-next-line rules/require-tagged-error -- Test asserts the exact native cancellation reason is preserved.
    const reason = new Error('cancel guest')
    const timing = { cancelledAt: Number.NaN, command: undefined as Promise<unknown> | undefined }
    await expect(
      withUnkernelEnvironment(
        async (env) => {
          const marker = '/home/user/caseyard-running'
          timing.command = env
            .run({ args: ['sh', '-c', 'touch "$1" && while :; do :; done', 'caseyard', marker] })
            .catch((error: unknown) => error)
          await expect.poll(async () => env.pathKind(marker), { timeout: pollTimeoutMs }).toBe('file')
          timing.cancelledAt = performance.now()
          controller.abort(reason)
          await timing.command
        },
        { ...baseOptions, signal: AbortSignal.any([signal, controller.signal]) },
      ),
    ).rejects.toBe(reason)
    expect(performance.now() - timing.cancelledAt).toBeLessThan(cancellationBudgetMs)
    const error = await timing.command
    expect(error).toBeInstanceOf(ExecutionError)
    expect(error).toMatchObject({ cause: reason })
  })
})
