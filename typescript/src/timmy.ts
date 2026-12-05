import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { untilCancelled } from './cancellation.js'
import { driverRecord, registerMountedDriver } from './driver.js'
import {
  ExecutionError,
  GuestEnvironment,
  pathValue,
  prepareCommand,
  type Command,
  type Environment,
  type PartialResult,
  type PathKind,
  type Result,
} from './environment.js'
import { budget } from './scope.js'
import { TimmyOperationError, TimmySession } from './timmy-session.js'

export interface TimmyOptions {
  /** Trusted, executable Caseyard driver built for the guest, not the host. */
  readonly driverPath: string
  readonly platform: 'linux/arm64' | 'linux/amd64'
  /** Timmy v0.1.3 executable. Defaults to `timmy` on PATH. */
  readonly executable?: string
  /** Defaults to `never`. Use `missing` to fetch a missing image. */
  readonly pull?: 'never' | 'missing'
  readonly signal?: AbortSignal
}

function decodeBytes(value: unknown): Buffer {
  if (typeof value !== 'string') throw new Error('Expected base64 from Timmy driver')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('Invalid base64 from Timmy driver')
  return bytes
}

function output(frame: Record<string, unknown>): PartialResult {
  return {
    stdout: decodeBytes(frame['stdout']).toString('utf8'),
    stderr: decodeBytes(frame['stderr']).toString('utf8'),
  }
}

class TimmyEnvironment extends GuestEnvironment {
  private readonly session: TimmySession

  constructor(session: TimmySession, driverPath: string, signal: AbortSignal) {
    super(signal)
    this.session = session
    registerMountedDriver(this, driverPath)
  }

  protected override async execute(command: Command, signal: AbortSignal): Promise<Result> {
    const { args, env } = prepareCommand(command)
    try {
      const reply = driverRecord(
        await this.session.request(
          { op: 'run', argv: args, env, ...(command.workingDir === undefined ? {} : { cwd: command.workingDir }) },
          signal,
        ),
      )
      const exitCode = reply['exitCode']
      if (typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255)
        throw new Error('Invalid application status from Timmy driver')
      return { ...output(reply), exitCode }
    } catch (cause) {
      if (!signal.aborted && cause instanceof TimmyOperationError && cause.partial !== undefined) {
        let partial: PartialResult
        try {
          partial = output(driverRecord(cause.partial))
        } catch (invalid) {
          throw new ExecutionError({ stdout: '', stderr: '' }, invalid)
        }
        throw new ExecutionError(partial, cause)
      }
      throw new ExecutionError({ stdout: '', stderr: '' }, signal.aborted ? signal.reason : cause)
    }
  }

  protected override async write(path: string, bytes: Uint8Array, mode: number): Promise<void> {
    pathValue(path)
    if (bytes.byteLength > 16 * 1024 * 1024) throw new Error('Timmy file write exceeds 16 MiB')
    await this.session.request({ op: 'write', path, data: Buffer.from(bytes).toString('base64'), mode }, this.signal)
  }

  override async readFile(path: string): Promise<Buffer> {
    pathValue(path)
    return decodeBytes(await this.session.request({ op: 'read', path }, this.signal))
  }

  override async pathKind(path: string): Promise<PathKind> {
    pathValue(path)
    const kind = await this.session.request({ op: 'kind', path }, this.signal)
    if (kind === 'missing' || kind === 'file' || kind === 'directory' || kind === 'symlink' || kind === 'other')
      return kind
    throw new Error('Invalid path kind from Timmy driver')
  }

  override async readSymlink(path: string): Promise<string> {
    pathValue(path)
    return decodeBytes(await this.session.request({ op: 'readlink', path }, this.signal)).toString('utf8')
  }
}

/** Run a case in one fresh Timmy OCI guest without a Docker daemon. This backend is experimental. */
export async function withTimmyEnvironment<T>(
  image: string,
  action: (environment: Environment) => Promise<T>,
  options: TimmyOptions,
): Promise<T> {
  options.signal?.throwIfAborted()
  pathValue(image)
  pathValue(options.driverPath)
  const executable = options.executable ?? 'timmy'
  pathValue(executable)
  const pull = options.pull ?? 'never'
  if (pull !== 'never' && pull !== 'missing') throw new TypeError('Timmy pull policy must be never or missing')
  if (options.platform !== 'linux/arm64' && options.platform !== 'linux/amd64')
    throw new TypeError('Timmy platform must be linux/arm64 or linux/amd64')
  const driverPath = `/.caseyard-${randomUUID()}`
  const source = `source=${resolve(options.driverPath)}`
  const quotedSource = `"${source.replaceAll('"', '""')}"`
  const execution = budget(60_000, options.signal)
  const errors: unknown[] = []
  let session: TimmySession | undefined
  let result!: T
  try {
    session = new TimmySession(executable, [
      'run',
      '--interactive',
      '--init',
      '--platform',
      options.platform,
      '--pull',
      pull,
      '--mount',
      `type=bind,${quotedSource},target=${driverPath},readonly`,
      '--entrypoint',
      driverPath,
      '--',
      image,
      'serve-stdio',
    ])
    await untilCancelled(session.ready, execution.signal)
    execution.signal.throwIfAborted()
    const signal = AbortSignal.any([execution.signal, session.signal])
    signal.throwIfAborted()
    result = await untilCancelled(action(new TimmyEnvironment(session, driverPath, signal)), signal)
    signal.throwIfAborted()
  } catch (error) {
    errors.push(error)
  } finally {
    const cancelled = execution.signal.aborted
    execution.close()
    if (session) {
      try {
        await session.stop(cancelled || errors.length > 0)
      } catch (error) {
        errors.push(error)
      }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Timmy environment and cleanup failed')
  return result
}
