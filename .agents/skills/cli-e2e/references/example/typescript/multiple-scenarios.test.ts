import { describe, test } from '@effect/vitest'
import { withEnvironment } from '@totto2727/caseyard'

describe('multiple scenarios', () => {
  test.concurrent('prints greeting', async ({ expect, signal }) => {
    const result = await withEnvironment(
      'example-cli:local',
      async (environment) => environment.run({ args: ['echo', 'hello from e2e'] }),
      signal,
    )
    expect(result).toStrictEqual({ exitCode: 0, stderr: '', stdout: 'hello from e2e\n' })
  })

  test.concurrent('returns expected failure', async ({ expect, signal }) => {
    const result = await withEnvironment(
      'example-cli:local',
      async (environment) => environment.run({ args: ['false'] }),
      signal,
    )
    expect(result).toStrictEqual({ exitCode: 1, stderr: '', stdout: '' })
  })
})
