import { posix, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'

import tar from 'tar-stream'
import type { KernelHandle } from 'unkernel/node'

import { untilCancelled } from './cancellation.js'
import {
  ExecutionError,
  GuestEnvironment,
  pathValue,
  prepareCommand,
  type Command,
  type Environment,
  type Result,
} from './environment.js'
import { readFileArchive } from './file-archive.js'
import { budget } from './scope.js'

export interface UnkernelOptions {
  /** Local unkernel-compatible distro image. Omit it to use the bundled BusyBox guest. */
  readonly distro?: string
  readonly signal?: AbortSignal
}

function fileLocation(path: string): { directory: string; name: string } {
  pathValue(path)
  const name = posix.basename(path)
  if (!name || name === '.' || name === '..' || path.endsWith('/')) throw new TypeError('Expected a file path')
  return { directory: posix.dirname(path), name }
}

class UnkernelEnvironment extends GuestEnvironment {
  private readonly kernel: KernelHandle

  constructor(kernel: KernelHandle, signal: AbortSignal) {
    super(signal)
    this.kernel = kernel
  }

  protected async execute(command: Command, signal: AbortSignal): Promise<Result> {
    const {
      args: [file, ...args],
      env,
    } = prepareCommand(command)
    const result = await this.kernel
      .exec(file, args, {
        signal,
        env,
        user: 'root',
        ...(command.workingDir === undefined ? {} : { cwd: command.workingDir }),
      })
      .catch((cause: unknown) => {
        throw new ExecutionError({ stdout: '', stderr: '' }, signal.aborted ? signal.reason : cause)
      })
    const { exitCode, stdout, stderr, signal: guestSignal } = result
    if (exitCode === null)
      throw new ExecutionError({ stdout, stderr }, new Error(`Guest process ended by signal ${guestSignal}`))
    return { exitCode, stdout, stderr }
  }

  protected async write(path: string, bytes: Uint8Array, mode: number): Promise<void> {
    const { directory, name } = fileLocation(path)
    await this.assertWritablePath(path)
    const archive = tar.pack()
    archive.entry({ name, mode, type: 'file' }, Buffer.from(bytes))
    archive.finalize()
    const input = await buffer(archive)
    const result = await this.kernel
      .exec('tar', ['-x', '-f', '-', '-C', directory], {
        input,
        signal: this.signal,
        user: 'root',
      })
      .catch((cause: unknown) => {
        throw this.signal.aborted ? this.signal.reason : cause
      })
    if (result.exitCode !== 0) throw new Error(`Guest file write failed: ${result.stderr}`)
  }

  async readFile(path: string): Promise<Buffer> {
    const { directory, name } = fileLocation(path)
    const result = await this.kernel
      .exec('tar', ['-c', '--no-recursion', '-f', '-', '-C', directory, '--', name], {
        encoding: 'buffer',
        signal: this.signal,
        user: 'root',
      })
      .catch((cause: unknown) => {
        throw this.signal.aborted ? this.signal.reason : cause
      })
    if (result.exitCode !== 0) throw new Error(`Guest file read failed: ${Buffer.from(result.stderr).toString('utf8')}`)
    return readFileArchive(Readable.from([result.stdout]), this.signal)
  }
}

async function startKernel(distro: string | undefined, signal: AbortSignal): Promise<KernelHandle> {
  if (distro !== undefined) pathValue(distro)
  const { createKernel } = await import('unkernel/node').catch((cause: unknown) => {
    throw new Error('Load the unkernel Node SDK. Install the unkernel peer dependency to use this backend.', { cause })
  })
  signal.throwIfAborted()
  return createKernel({ worker: true, memoryMiB: 512, ...(distro === undefined ? {} : { distro: resolve(distro) }) })
}

/** Run a test in a fresh Linux guest without a Docker daemon. This backend is experimental. */
export async function withUnkernelEnvironment<T>(
  action: (environment: Environment) => Promise<T>,
  options: UnkernelOptions = {},
): Promise<T> {
  const execution = budget(60_000, options.signal)
  let starting: Promise<KernelHandle> | undefined
  const errors: unknown[] = []
  let result!: T
  try {
    execution.signal.throwIfAborted()
    starting = startKernel(options.distro, execution.signal)
    const kernel = await untilCancelled(starting, execution.signal)
    const environment = new UnkernelEnvironment(kernel, execution.signal)
    const ready = await environment.run({ args: ['true'] })
    if (ready.exitCode !== 0) throw new Error(`Guest readiness command failed: ${ready.stderr}`)
    execution.signal.throwIfAborted()
    result = await untilCancelled(action(environment), execution.signal)
    execution.signal.throwIfAborted()
  } catch (error) {
    errors.push(error)
  } finally {
    execution.close()
    if (starting) {
      const cleanup = budget(30_000)
      try {
        await untilCancelled(
          starting.then(
            (kernel) => kernel.stop(),
            () => undefined,
          ),
          cleanup.signal,
        )
      } catch (error) {
        errors.push(error)
      } finally {
        cleanup.close()
      }
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Environment and cleanup failed')
  return result
}
