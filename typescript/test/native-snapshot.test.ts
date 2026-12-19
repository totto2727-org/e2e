import { describe, expect, it } from '@effect/vitest'
import { DriverProtocolError, ValidationError, makeGuestEnvironment } from '@totto2727/caseyard'
import type { Command, EnvironmentService, GuestBackend, Result } from '@totto2727/caseyard'
import { Effect } from 'effect'

const empty: Result = { exitCode: 0, stderr: '', stdout: '' }

const makeSnapshotEnv = (snapshotReply: string): Effect.Effect<EnvironmentService, unknown> =>
  Effect.gen(function* () {
    const backend: GuestBackend = {
      execute: (command: Command) =>
        command.args[0] === 'mktemp'
          ? Effect.succeed({ ...empty, stdout: '/tmp/caseyard-guest-driver-snap\n' })
          : Effect.succeed({ ...empty, stdout: snapshotReply }),
      executeCleanup: () => Effect.succeed(empty),
      readRaw: () => Effect.succeed(new Uint8Array()),
      writeRaw: () => Effect.void,
    }
    const env = yield* makeGuestEnvironment(backend)
    yield* env.installDriver(new Uint8Array([1, 2, 3]))
    return env
  })

describe('filesystem snapshots', () => {
  it.effect('sorts and deduplicates paths, decodes all 4 file states, and detaches byte copies', () =>
    Effect.gen(function* () {
      const reply = JSON.stringify({
        ok: true,
        value: [
          { data: [0, 255], kind: 'file', path: '/a', target: [] },
          { data: [], kind: 'symlink', path: '/b', target: [46, 47, 97] },
          { data: [], kind: 'directory', path: '/c', target: [] },
          { data: [], kind: 'missing', path: '/d', target: [] },
        ],
      })
      const env = yield* makeSnapshotEnv(reply)
      const emptySnap = yield* env.snapshot([])
      expect(emptySnap.entries).toStrictEqual([])

      const snap = yield* env.snapshot(['/d', '/a', '/c', '/b', '/a'])
      expect(snap.entries).toStrictEqual([
        { path: '/a', state: { bytes: new Uint8Array([0, 255]), kind: 'file' } },
        { path: '/b', state: { kind: 'symlink', target: new Uint8Array([46, 47, 97]) } },
        { path: '/c', state: { kind: 'directory' } },
        { path: '/d', state: { kind: 'missing' } },
      ])

      const firstRead = snap.entries[0]?.state
      if (firstRead?.kind === 'file') {
        firstRead.bytes[0] = 99
      }
      const secondRead = snap.entries[0]?.state
      expect(secondRead).toStrictEqual({ bytes: new Uint8Array([0, 255]), kind: 'file' })
    }),
  )

  it.effect('rejects invalid paths and malformed snapshot responses', () =>
    Effect.gen(function* () {
      const env = yield* makeSnapshotEnv(
        JSON.stringify({ ok: true, value: [{ data: [1], kind: 'missing', path: '/a', target: [] }] }),
      )
      const badPath = yield* Effect.flip(env.snapshot(['']))
      expect(badPath).toBeInstanceOf(ValidationError)

      const nulPath = yield* Effect.flip(env.snapshot(['/bad\0path']))
      expect(nulPath).toBeInstanceOf(ValidationError)

      const badPayload = yield* Effect.flip(env.snapshot(['/a']))
      expect(badPayload).toBeInstanceOf(DriverProtocolError)
    }),
  )
})
