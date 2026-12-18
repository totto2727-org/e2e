import { describe, expect, it } from '@effect/vitest'
import {
  DriverInstallationError,
  DriverJsonError,
  DriverProtocolError,
  ValidationError,
  installDriver,
  makeGuestEnvironment,
} from '@totto2727/caseyard'
import type { Command, GuestBackend, Result } from '@totto2727/caseyard'
import { Effect } from 'effect'

const empty: Result = { exitCode: 0, stderr: '', stdout: '' }

const makeMockBackend = (
  onExecute: (command: Command) => Effect.Effect<Result>,
  written: { bytes: Uint8Array; mode: number; path: string }[] = [],
): GuestBackend => ({
  execute: onExecute,
  executeCleanup: onExecute,
  readRaw: () => Effect.succeed(new Uint8Array()),
  writeRaw: (path, bytes, mode) =>
    Effect.sync(() => {
      written.push({ bytes, mode, path })
    }),
})

describe('guest driver installation and protocol', () => {
  it.effect('stages driver executable with mode 0755 and rejects empty or duplicate installs', () =>
    Effect.gen(function* () {
      const written: { bytes: Uint8Array; mode: number; path: string }[] = []
      const env = yield* makeGuestEnvironment(
        makeMockBackend(
          (command) =>
            command.args[0] === 'mktemp'
              ? Effect.succeed({ ...empty, stdout: '/tmp/caseyard-guest-driver-test123\n' })
              : Effect.succeed(empty),
          written,
        ),
      )

      const emptyErr = yield* Effect.flip(installDriver(env, new Uint8Array()))
      expect(emptyErr).toBeInstanceOf(ValidationError)

      const driverBytes = new Uint8Array([127, 69, 76, 70])
      yield* installDriver(env, driverBytes)
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        mode: 0o755,
        path: '/tmp/caseyard-guest-driver-test123/driver',
      })
      expect(written[0]?.bytes).toStrictEqual(driverBytes)

      const dupErr = yield* Effect.flip(installDriver(env, driverBytes))
      expect(dupErr).toBeInstanceOf(DriverInstallationError)
    }),
  )

  it.effect('rejects snapshot before driver installation and rejects malformed driver JSON/protocol', () =>
    Effect.gen(function* () {
      const uninitialized = yield* makeGuestEnvironment(makeMockBackend(() => Effect.succeed(empty)))
      const missingDriver = yield* Effect.flip(uninitialized.snapshot(['/a']))
      expect(missingDriver).toBeInstanceOf(DriverInstallationError)

      const badJsonEnv = yield* makeGuestEnvironment(
        makeMockBackend((command) =>
          command.args[0] === 'mktemp'
            ? Effect.succeed({ ...empty, stdout: '/tmp/caseyard-guest-driver-json\n' })
            : Effect.succeed({ exitCode: 0, stderr: 'stderr detail', stdout: 'not-json' }),
        ),
      )
      yield* badJsonEnv.installDriver(new Uint8Array([1]))
      const jsonErr = yield* Effect.flip(badJsonEnv.snapshot(['/a']))
      expect(jsonErr).toBeInstanceOf(DriverJsonError)

      const badEnvelopeEnv = yield* makeGuestEnvironment(
        makeMockBackend((command) =>
          command.args[0] === 'mktemp'
            ? Effect.succeed({ ...empty, stdout: '/tmp/caseyard-guest-driver-proto\n' })
            : Effect.succeed({ exitCode: 0, stderr: '', stdout: '{"ok":true}' }),
        ),
      )
      yield* badEnvelopeEnv.installDriver(new Uint8Array([1]))
      const protoErr = yield* Effect.flip(badEnvelopeEnv.snapshot(['/a']))
      expect(protoErr).toBeInstanceOf(DriverProtocolError)
    }),
  )
})
