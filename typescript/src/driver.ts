import { Data, Predicate, Schema } from 'effect'

import { DriverInstallationError } from './driver-installation-error.ts'
import { DriverJsonError } from './driver-json-error.ts'
import { DriverProtocolError } from './driver-protocol-error.ts'
import type { Command, Environment, Result } from './environment.ts'

const installed = new WeakMap<Environment, string>()
const installing = new WeakSet<Environment>()
const writers = new WeakMap<Environment, (path: string, bytes: Uint8Array) => Promise<void>>()
const cleanupExecutors = new WeakMap<Environment, (command: Command, signal: AbortSignal) => Promise<Result>>()
const successfulExitCode = 0
const minByteValue = 0
const maxByteValue = 255

const isStagingDirectory = Schema.is(
  Schema.String.check(Schema.isPattern(/^\/tmp\/caseyard-guest-driver-[A-Za-z0-9]+$/u)),
)

const stageDriverPath = async (environment: Environment): Promise<string> => {
  const directory = await environment.run({ args: ['mktemp', '-d', '/tmp/caseyard-guest-driver-XXXXXXXXXX'] })
  const path = directory.stdout.trimEnd()
  if (directory.exitCode !== successfulExitCode || !isStagingDirectory(path)) {
    throw new DriverInstallationError({ message: `Driver staging failed: ${directory.stderr}` })
  }
  return `${path}/driver`
}

export const registerDriverCleanup = (
  environment: Environment,
  execute: (command: Command, signal: AbortSignal) => Promise<Result>,
): void => {
  cleanupExecutors.set(environment, execute)
}

export const registerDriverWriter = (
  environment: Environment,
  write: (path: string, bytes: Uint8Array) => Promise<void>,
): void => {
  writers.set(environment, write)
}

const prepareDriverInstallation = (
  environment: Environment,
  executable: Uint8Array,
): { bytes: Buffer; write: (path: string, bytes: Uint8Array) => Promise<void> } => {
  if (!(executable instanceof Uint8Array) || !executable.byteLength) {
    // oxlint-disable-next-line rules/require-tagged-error -- installDriver rejects empty binaries with TypeError before staging.
    throw new TypeError('Driver executable must be nonempty bytes')
  }
  environment.signal.throwIfAborted()
  if (installed.has(environment) || installing.has(environment)) {
    throw new DriverInstallationError({ message: 'Driver already installed in this environment' })
  }
  const bytes = Buffer.from(executable)
  const write = writers.get(environment)
  if (!write) {
    // oxlint-disable-next-line rules/require-tagged-error -- installDriver rejects foreign environments with TypeError.
    throw new TypeError('Driver installation requires a Caseyard environment')
  }
  return { bytes, write }
}

/**
 * Stage a caller-built Linux driver inside this environment. The guest VM owns its lifetime.
 *
 * @param {Environment} environment Caseyard guest environment that receives the driver.
 * @param {Uint8Array} executable Bytes of the Linux executable for the guest architecture.
 */
export const installDriver = async (environment: Environment, executable: Uint8Array): Promise<void> => {
  const { bytes, write } = prepareDriverInstallation(environment, executable)
  installing.add(environment)
  try {
    const executablePath = await stageDriverPath(environment)
    await write(executablePath, bytes)
    installed.set(environment, executablePath)
  } finally {
    installing.delete(environment)
  }
}

export class DriverError extends Data.TaggedError('DriverError')<{ message: string; observation: unknown }> {}

export const driverRecord = (value: unknown): Record<string, unknown> => {
  if (!Predicate.isObject(value)) {
    throw new DriverProtocolError({ message: 'Invalid driver response' })
  }
  return value
}

export const driverBytes = (value: unknown): Buffer => {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item: unknown) =>
        Predicate.isNumber(item) && Number.isInteger(item) && item >= minByteValue && item <= maxByteValue,
    )
  ) {
    throw new DriverProtocolError({ message: 'Invalid driver byte array' })
  }
  return Buffer.from(value)
}

const decodeResponse = (result: Result): unknown => {
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new DriverJsonError({ cause: error, message: `Invalid driver JSON: ${result.stderr}` })
  }
}

export interface DriverInvocation {
  request: object
  command?: Command
  cleanupSignal?: AbortSignal
}

const requireDriver = (environment: Environment): string => {
  const executable = installed.get(environment)
  if (Predicate.isNullish(executable)) {
    throw new DriverInstallationError({ message: 'Call installDriver before using snapshots or terminals' })
  }
  return executable
}

const driverResponse = (result: Result): unknown => {
  const response = driverRecord(decodeResponse(result))
  if (response['ok'] === false) {
    if (!Predicate.isString(response['error'])) {
      throw new DriverProtocolError({ message: 'Invalid driver error' })
    }
    throw new DriverError({ message: response['error'], observation: response['observation'] })
  }
  if (result.exitCode !== successfulExitCode || response['ok'] !== true || !('value' in response)) {
    throw new DriverProtocolError({ message: `Driver failed: ${result.stderr}` })
  }
  return response['value']
}

export const invokeDriver = async (
  environment: Environment,
  mode: 'snapshot' | 'start' | 'request',
  { request, command, cleanupSignal }: DriverInvocation,
): Promise<unknown> => {
  const signal = cleanupSignal ?? environment.signal
  signal.throwIfAborted()
  const invocation: Command = {
    args: [requireDriver(environment), mode, JSON.stringify(request)],
    ...(Predicate.isNullish(command?.workingDir) ? undefined : { workingDir: command.workingDir }),
    ...(Predicate.isNullish(command?.env) ? undefined : { env: command.env }),
  }
  const cleanup = cleanupExecutors.get(environment)
  if (cleanupSignal && !cleanup) {
    throw new DriverInstallationError({ message: 'Missing driver cleanup executor' })
  }
  const result = cleanupSignal && cleanup ? await cleanup(invocation, cleanupSignal) : await environment.run(invocation)
  return driverResponse(result)
}
