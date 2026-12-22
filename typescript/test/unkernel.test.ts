import { expect, layer } from '@effect/vitest'
import {
  UnkernelError,
  UnkernelHostLive,
  installDriver,
  makeEnvironment,
  makeTerminal,
  prepareImage,
  withEnvironment,
} from '@totto2727/caseyard'
import { Effect, Exit, Fiber, FileSystem, Path, Schedule } from 'effect'

const empty = { exitCode: 0, stderr: '', stdout: '' }
const driverArch = process.arch === 'arm64' ? 'aarch64' : 'amd64'
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const resolveHostBinary = Effect.gen(function* () {
  const path = yield* Path.Path
  return path.resolve(import.meta.dirname, '../../unkernel/target/release/caseyard-host-driver-unkernel')
})

const readGuestDriver = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const driverPath = path.resolve(import.meta.dirname, `../../go/target/caseyard-guest-driver-linux-${driverArch}`)
  return yield* fs.readFile(driverPath)
})

layer(UnkernelHostLive, { excludeTestServices: true })('unkernel-rs hash cache and user execution', (it) => {
  it.effect('reuses hash-cached EROFS and live RAM snapshot across repeated preparations', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const hostBinary = yield* resolveHostBinary
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: 'caseyard-unkernel-cache-' })
      const first = yield* prepareImage({ cacheDir, hostBinary })
      const second = yield* prepareImage({ cacheDir, hostBinary })

      expect(first).toMatchObject({ erofsCacheHit: false, snapshotCacheHit: false })
      expect(first.erofsHash).toMatch(/^[0-9a-f]{64}$/u)
      expect(second).toMatchObject({
        erofsCacheHit: true,
        erofsHash: first.erofsHash,
        snapshotCacheHit: true,
        snapshotHash: first.snapshotHash,
      })
    }),
  )

  it.effect('defaults to non-root user in /home/user with passwordless sudo and preserves argv/env/streams', () =>
    Effect.gen(function* () {
      const hostBinary = yield* resolveHostBinary
      const env = yield* makeEnvironment({ hostBinary })
      const identity = yield* Effect.all(
        [
          env.run({ args: ['id', '-un'] }),
          env.run({ args: ['pwd', '-P'] }),
          env.run({ args: ['sudo', '-n', 'id', '-u'] }),
        ],
        { concurrency: 'unbounded' },
      )
      const nixVersion = yield* env.run({ args: ['nix', '--version'] })
      const workingDir = '/home/user/caseyard work'
      const mkdir = yield* env.run({ args: ['mkdir', workingDir] })
      const quoted = yield* env.run({
        args: [
          'sh',
          '-c',
          globalThis.String
            .raw`pwd -P; printf "%s|<%s>|<%s>\n" "$CASEYARD_MODE" "$1" "$2"; printf "diagnostic\n" >&2; exit 7`,
          'caseyard',
          '',
          '$HOME; literal argument',
        ],
        env: ['CASEYARD_MODE=ignored', 'CASEYARD_MODE=guest=value'],
        workingDir,
      })

      expect(identity).toStrictEqual([
        { ...empty, stdout: 'user\n' },
        { ...empty, stdout: '/home/user\n' },
        { ...empty, stdout: '0\n' },
      ])
      expect(nixVersion.stdout).toMatch(/^nix \(Nix\) /u)
      expect(mkdir).toStrictEqual(empty)
      expect(quoted).toStrictEqual({
        exitCode: 7,
        stderr: 'diagnostic\n',
        stdout: `${workingDir}\nguest=value|<>|<$HOME; literal argument>\n`,
      })
    }),
  )

  it.effect('preserves exact file bytes, mode 0644, user ownership, and clean isolation across cloned VMs', () =>
    Effect.gen(function* () {
      const hostBinary = yield* resolveHostBinary
      const directory = '/home/user/caseyard state'
      const file = `${directory}/binary file`
      const bytes = new Uint8Array([0, 255, 10, 13, 1])

      const firstObserved = yield* withEnvironment(
        (env) =>
          Effect.gen(function* () {
            const mkdir = yield* env.run({ args: ['mkdir', directory] })
            yield* env.writeFile(file, bytes)
            const content = yield* env.readFile(file)
            const stat = yield* env.run({ args: ['stat', '-c', '%a %U', file] })
            return { content, mkdir, stat }
          }),
        { hostBinary },
      )
      const secondKind = yield* withEnvironment((env) => env.pathKind(directory), { hostBinary })

      expect(firstObserved).toStrictEqual({
        content: bytes,
        mkdir: empty,
        stat: { ...empty, stdout: '644 user\n' },
      })
      expect(secondKind).toBe('missing')
    }),
  )
})

layer(UnkernelHostLive, { excludeTestServices: true })('unkernel-rs paths, static driver, and cancellation', (it) => {
  it.effect('classifies physical paths, reads literal symlinks, and rejects non-regular reads', () =>
    Effect.gen(function* () {
      const hostBinary = yield* resolveHostBinary
      const env = yield* makeEnvironment({ hostBinary })
      const directory = '/home/user/caseyard paths'
      const file = `${directory}/regular`
      const link = `${directory}/link`
      const dangling = `${directory}/dangling`
      const missing = `${directory}/missing`
      const fifo = `${directory}/fifo`
      const bytes = new Uint8Array([1, 2, 3])

      yield* env.run({ args: ['mkdir', directory] })
      yield* env.writeFile(file, bytes)
      yield* env.run({ args: ['ln', '-s', 'regular', link] })
      yield* env.run({ args: ['ln', '-s', 'missing', dangling] })
      yield* env.run({ args: ['mkfifo', fifo] })

      const kinds = yield* Effect.all([
        env.pathKind(directory),
        env.pathKind(file),
        env.pathKind(link),
        env.pathKind(dangling),
        env.pathKind(missing),
        env.pathKind(fifo),
      ])
      const links = yield* Effect.all([env.readSymlink(link), env.readSymlink(dangling)])
      const [linkReadErr, fifoReadErr, missingParentErr] = yield* Effect.all([
        Effect.flip(env.readFile(link)),
        Effect.flip(env.readFile(fifo)),
        Effect.flip(env.writeFile(`${missing}/file`, bytes)),
      ])

      expect(kinds).toStrictEqual(['directory', 'file', 'symlink', 'symlink', 'missing', 'other'])
      expect(links).toStrictEqual(['regular', 'missing'])
      expect([
        linkReadErr instanceof UnkernelError && linkReadErr.message.includes('Expected one regular file'),
        fifoReadErr instanceof UnkernelError,
        missingParentErr instanceof UnkernelError &&
          missingParentErr.message.includes('Parent directory does not exist'),
      ]).toStrictEqual([true, true, true])
    }),
  )
})

layer(UnkernelHostLive, { excludeTestServices: true })('unkernel-rs static driver and cancellation', (it) => {
  it.effect('installs the static guest driver for snapshots and interactive terminal sessions', () =>
    Effect.gen(function* () {
      const hostBinary = yield* resolveHostBinary
      const driverBytes = yield* readGuestDriver
      const env = yield* makeEnvironment({ hostBinary })
      yield* installDriver(env, driverBytes)

      const file = '/home/user/caseyard-binary'
      const link = '/home/user/caseyard-link'
      const bytes = new Uint8Array([0, 255, 13, 10])
      yield* env.writeFile(file, bytes)
      yield* env.run({ args: ['ln', '-s', './caseyard-binary', link] })

      const snap = yield* env.snapshot([link, file])
      const terminal = yield* makeTerminal(
        env,
        {
          args: [
            'sh',
            '-c',
            globalThis.String
              .raw`stty -echo < /dev/tty && printf ready >&2 && IFS= read -r line && printf '<%s>\000\377' "$line"`,
          ],
        },
        { columns: 120, rows: 40 },
      )
      const ready = yield* terminal.expect('terminal', textEncoder.encode('ready'))
      yield* terminal.send(textEncoder.encode('guest input\n'))
      const done = yield* terminal.wait()

      expect(snap.entries).toStrictEqual([
        { path: file, state: { bytes, kind: 'file' } },
        { path: link, state: { kind: 'symlink', target: textEncoder.encode('./caseyard-binary') } },
      ])
      expect(ready.status).toStrictEqual({ kind: 'running' })
      expect({
        status: done.status,
        stdout: done.stdout,
        terminal: textDecoder.decode(done.terminal),
      }).toStrictEqual({
        status: { code: 0, kind: 'exited' },
        stdout: new Uint8Array([...textEncoder.encode('<guest input>'), 0, 255]),
        terminal: 'ready',
      })
    }),
  )

  it.effect('promptly cancels a running CPU-bound guest command via Fiber interruption', () =>
    Effect.gen(function* () {
      const hostBinary = yield* resolveHostBinary
      const env = yield* makeEnvironment({ hostBinary })
      const marker = '/home/user/caseyard-running'

      const runningFiber = yield* Effect.forkChild(
        env.run({ args: ['sh', '-c', 'touch "$1" && while :; do :; done', 'caseyard', marker] }),
      )

      yield* env.pathKind(marker).pipe(
        Effect.filterOrFail(
          (kind) => kind === 'file',
          () => new UnkernelError({ message: 'marker not yet created' }),
        ),
        Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
      )

      const startedCancel = performance.now()
      yield* Fiber.interrupt(runningFiber)
      const exit = yield* Fiber.await(runningFiber)
      const elapsedMs = performance.now() - startedCancel
      expect(Exit.isFailure(exit)).toBe(true)
      expect(elapsedMs).toBeLessThan(5000)
    }),
  )
})
