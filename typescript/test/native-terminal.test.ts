import { describe, expect, it } from '@effect/vitest'
import { TerminalError, ValidationError, makeGuestEnvironment, makeTerminal, withTerminal } from '@totto2727/caseyard'
import type { Command, EnvironmentService, GuestBackend, Result, TerminalSession } from '@totto2727/caseyard'
import { Effect, Option, Predicate, Schema } from 'effect'

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))

const empty: Result = { exitCode: 0, stderr: '', stdout: '' }
const okObservation = {
  currentTermios: [1, [2, 3]],
  initialTermios: [1, [2, 3]],
  status: { code: 0, kind: 'exited' },
  stdout: [111, 107],
  terminal: [114],
  termiosRestored: true,
  unreadInput: [],
}

const handleTerminalRequest = (
  rawJson: string,
  onRequest?: (payload: Record<string, unknown>) => Result,
): Effect.Effect<Result> =>
  Effect.option(decodeJson(rawJson)).pipe(
    Effect.map(
      Option.match({
        onNone: () => ({ ...empty, stdout: JSON.stringify({ ok: true, value: okObservation }) }),
        onSome: (parsed) => {
          if (Predicate.isObject(parsed) && parsed['operation'] === 'close') {
            return { ...empty, stdout: '{"ok":true,"value":null}' }
          }
          if (Predicate.isObject(parsed) && Predicate.isNotNullish(onRequest)) {
            return onRequest(parsed)
          }
          return { ...empty, stdout: JSON.stringify({ ok: true, value: okObservation }) }
        },
      }),
    ),
  )

const makeTerminalExecutor =
  (requests: Command[], onRequest?: (payload: Record<string, unknown>) => Result) =>
  (command: Command): Effect.Effect<Result> => {
    requests.push(command)
    if (command.args[0] === 'mktemp') {
      return Effect.succeed({ ...empty, stdout: '/tmp/caseyard-guest-driver-term\n' })
    }
    if (command.args[1] === 'start') {
      return Effect.succeed({
        ...empty,
        stdout: JSON.stringify({ ok: true, value: { path: '/tmp/caseyard-pty-test/socket' } }),
      })
    }
    if (command.args[1] === 'request') {
      return handleTerminalRequest(command.args[2] ?? '{}', onRequest)
    }
    return Effect.succeed(empty)
  }

const makeTerminalEnv = (
  requests: Command[],
  onRequest?: (payload: Record<string, unknown>) => Result,
): Effect.Effect<EnvironmentService, unknown> =>
  Effect.gen(function* () {
    const execute = makeTerminalExecutor(requests, onRequest)
    const backend: GuestBackend = {
      execute,
      executeCleanup: execute,
      readRaw: () => Effect.succeed(new Uint8Array()),
      writeRaw: () => Effect.void,
    }
    const env = yield* makeGuestEnvironment(backend)
    yield* env.installDriver(new Uint8Array([1]))
    return env
  })

describe('terminal sessions', () => {
  it.effect(
    'validates options, performs session operations, closes on scope exit, and invalidates escaped handles',
    () =>
      Effect.gen(function* () {
        const requests: Command[] = []
        const env = yield* makeTerminalEnv(requests)

        const badRows = yield* Effect.flip(
          withTerminal(env, { command: { args: ['sh'] }, options: { rows: 0 } }, () => Effect.void),
        )
        const badTimeout = yield* Effect.flip(
          withTerminal(env, { command: { args: ['sh'] }, options: { timeout: 61 } }, () => Effect.void),
        )

        const { escaped, obs } = yield* withTerminal(
          env,
          { command: { args: ['sh'] }, options: { columns: 100, rows: 30 } },
          (session) =>
            Effect.gen(function* () {
              const observed = yield* session.observe()
              yield* session.resize(40, 120)
              yield* session.send(new Uint8Array([10]))
              yield* session.signal('SIGTERM')
              yield* session.wait(10)
              return { escaped: session, obs: observed }
            }),
        )

        const afterClose = yield* Effect.flip(escaped.observe())
        expect([badRows instanceof ValidationError, badTimeout instanceof ValidationError]).toStrictEqual([true, true])
        expect(obs).toMatchObject({
          status: { code: 0, kind: 'exited' },
          stdout: new Uint8Array([111, 107]),
          terminal: new Uint8Array([114]),
        })
        expect(afterClose).toBeInstanceOf(TerminalError)
        expect(afterClose.message).toContain('closed')
      }),
  )

  it.effect('rejects send when stdin is a pipe and preserves partial observation on driver error', () =>
    Effect.gen(function* () {
      const requests: Command[] = []
      const env = yield* makeTerminalEnv(requests, (payload) =>
        payload['operation'] === 'expect'
          ? {
              ...empty,
              stdout: JSON.stringify({
                error: 'timed out waiting for pattern',
                observation: { stdout: [65], terminal: [66] },
                ok: false,
              }),
            }
          : { ...empty, stdout: JSON.stringify({ ok: true, value: okObservation }) },
      )

      const session: TerminalSession = yield* makeTerminal(env, { args: ['cat'] }, { input: new Uint8Array([1, 2]) })
      const pipeSendErr = yield* Effect.flip(session.send(new Uint8Array([3])))
      const expectErr = yield* Effect.flip(session.expect('terminal', new Uint8Array([99]), 1))
      expect(pipeSendErr).toBeInstanceOf(ValidationError)
      expect(expectErr).toBeInstanceOf(TerminalError)
      if (expectErr instanceof TerminalError) {
        expect(expectErr.observation).toStrictEqual({
          stdout: new Uint8Array([65]),
          terminal: new Uint8Array([66]),
        })
      }
    }),
  )
})
