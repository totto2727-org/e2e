import type { Command, Environment, Result } from './environment.ts'

const installed = new WeakMap<Environment, string>()
const installing = new WeakSet<Environment>()
const writers = new WeakMap<Environment, (path: string, bytes: Uint8Array) => Promise<void>>()
const cleanupExecutors = new WeakMap<Environment, (command: Command, signal: AbortSignal) => Promise<Result>>()
const successfulExitCode = 0
const minByteValue = 0
const maxByteValue = 255

const stageDriverPath = async (environment: Environment): Promise<string> => {
  const directory = await environment.run({ args: ['mktemp', '-d', '/tmp/caseyard-driver-XXXXXXXXXX'] })
  const path = directory.stdout.trimEnd()
  if (directory.exitCode !== successfulExitCode || !/^\/tmp\/caseyard-driver-[A-Za-z0-9]+$/u.test(path)) {
    throw new Error(`Driver staging failed: ${directory.stderr}`)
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
    throw new TypeError('Driver executable must be nonempty bytes')
  }
  environment.signal.throwIfAborted()
  if (installed.has(environment) || installing.has(environment)) {
    throw new Error('Driver already installed in this environment')
  }
  const bytes = Buffer.from(executable)
  const write = writers.get(environment)
  if (!write) {
    throw new TypeError('Driver installation requires a Caseyard environment')
  }
  return { bytes, write }
}

/**
 * Stage a caller-built Linux driver inside this environment. The container owns its lifetime.
 *
 * @param {Environment} environment Caseyard container that receives the driver.
 * @param {Uint8Array} executable Bytes of the Linux executable for the container architecture.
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

export class DriverError extends Error {
  public readonly observation: unknown

  public constructor(message: string, observation: unknown) {
    super(message)
    this.name = 'DriverError'
    this.observation = observation
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const driverRecord = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error('Invalid driver response')
  }
  return value
}

export const driverBytes = (value: unknown): Buffer => {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item: unknown) =>
        typeof item === 'number' && Number.isInteger(item) && item >= minByteValue && item <= maxByteValue,
    )
  ) {
    throw new Error('Invalid driver byte array')
  }
  return Buffer.from(value)
}

const decodeResponse = (result: Result): unknown => {
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`Invalid driver JSON: ${result.stderr}`, { cause: error })
  }
}

export interface DriverInvocation {
  request: object
  command?: Command
  cleanupSignal?: AbortSignal
}

const requireDriver = (environment: Environment): string => {
  const executable = installed.get(environment)
  if (executable === undefined) {
    throw new Error('Call installDriver before using snapshots or terminals')
  }
  return executable
}

const driverResponse = (result: Result): unknown => {
  const response = driverRecord(decodeResponse(result))
  if (response['ok'] === false) {
    if (typeof response['error'] !== 'string') {
      throw new TypeError('Invalid driver error')
    }
    throw new DriverError(response['error'], response['observation'])
  }
  if (result.exitCode !== successfulExitCode || response['ok'] !== true || !('value' in response)) {
    throw new Error(`Driver failed: ${result.stderr}`)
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
    ...(command?.workingDir === undefined ? {} : { workingDir: command.workingDir }),
    ...(command?.env === undefined ? {} : { env: command.env }),
  }
  const cleanup = cleanupExecutors.get(environment)
  if (cleanupSignal && !cleanup) {
    throw new Error('Missing driver cleanup executor')
  }
  const result = cleanupSignal && cleanup ? await cleanup(invocation, cleanupSignal) : await environment.run(invocation)
  return driverResponse(result)
}
