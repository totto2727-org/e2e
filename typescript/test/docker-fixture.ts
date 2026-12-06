// oxlint-disable-next-line rules/no-node-imports -- The acceptance test inspects containers through the real Docker CLI.
import { execFile } from 'node:child_process'
// oxlint-disable-next-line rules/no-node-imports -- The driver installation test reads the built Linux driver bytes for the container architecture.
import { readFile } from 'node:fs/promises'
// oxlint-disable-next-line rules/no-node-imports -- Node provides a custom promisified execFile implementation with stdout and stderr.
import { promisify } from 'node:util'

import { installDriver } from '@totto2727/caseyard'
import type { Environment } from '@totto2727/caseyard'
import { Data } from 'effect'
import { afterAll, assert, beforeAll, expect as expectFixture } from 'vitest'

export const image = 'e2e-example:local'
export const empty = { exitCode: 0, stderr: '', stdout: '' }
const dockerTimeoutMs = 30_000
const expectedExitCode = 0
const minimumIdentityCount = 0

export class DockerTestFailure extends Data.TaggedError('DockerTestFailure')<{ message: string }> {}

// oxlint-disable-next-line typescript/strict-void-return -- Node's execFile returns a ChildProcess as well as taking a callback.
const execute = promisify(execFile)
export const docker = async (...args: string[]): Promise<string> => {
  const { stdout } = await execute('docker', args, { timeout: dockerTimeoutMs })
  return stdout.trim()
}

const containers = async (): Promise<string[]> => {
  const output = await docker('ps', '-aq', '--no-trunc', '--filter', 'label=org.totto2727.e2e.owner')
  return output ? output.split('\n').toSorted() : []
}

export const useDockerSuite = (): {
  checkIdentity: (env: Environment, expectedImageID?: string) => Promise<void>
} => {
  const identities: string[] = []
  const fixture = { baseline: new Array<string>(), imageID: '' }

  beforeAll(async () => {
    fixture.baseline = await containers()
    fixture.imageID = await docker('image', 'inspect', '--format', '{{.Id}}', image)
  }, dockerTimeoutMs)

  afterAll(async () => {
    assert.isAbove(identities.length, minimumIdentityCount)
    assert.strictEqual(new Set(identities).size, identities.length)
    assert.deepEqual(await containers(), fixture.baseline)
    assert.strictEqual(await docker('image', 'inspect', '--format', '{{.Id}}', image), fixture.imageID)
  }, dockerTimeoutMs)

  const checkIdentity = async (env: Environment, expectedImageID = fixture.imageID): Promise<void> => {
    const hostname = await env.run({ args: ['hostname'] })
    expectFixture(hostname.exitCode).toBe(expectedExitCode)
    expectFixture(hostname.stderr).toBe('')
    const id = hostname.stdout.trim()
    expectFixture(id).toMatch(/^[a-f0-9]{12}$/u)
    identities.push(id)
    await expectFixture(docker('inspect', '--format', '{{.Image}}', id)).resolves.toBe(expectedImageID)
  }

  return { checkIdentity }
}

export const installFixtureDriver = async (env: Environment): Promise<void> => {
  const machine = await env.run({ args: ['uname', '-m'] })
  expectFixture(machine.exitCode).toBe(expectedExitCode)
  const architecture = machine.stdout.trim() === 'aarch64' ? 'arm64' : 'amd64'
  expectFixture(['aarch64', 'x86_64']).toContain(machine.stdout.trim())
  await installDriver(env, await readFile(new URL(`../../go/target/driver-linux-${architecture}`, import.meta.url)))
}
