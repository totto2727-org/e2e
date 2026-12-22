import { expect, layer } from '@effect/vitest'
import { UnkernelHostLive, makeEnvironment } from '@totto2727/caseyard'
import { Effect } from 'effect'

layer(UnkernelHostLive, { concurrent: true, excludeTestServices: true })('CLI scenarios', (it) => {
  it.effect('prints greeting', () =>
    Effect.gen(function* () {
      const env = yield* makeEnvironment()
      const result = yield* env.run({ args: ['echo', 'hello from e2e'] })
      expect(result).toStrictEqual({ exitCode: 0, stderr: '', stdout: 'hello from e2e\n' })
    }),
  )

  it.effect('returns expected failure', () =>
    Effect.gen(function* () {
      const env = yield* makeEnvironment()
      const result = yield* env.run({ args: ['false'] })
      expect(result).toStrictEqual({ exitCode: 1, stderr: '', stdout: '' })
    }),
  )
})
