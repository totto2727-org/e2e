// oxlint-disable-next-line rules/no-node-imports -- Guest file paths always use POSIX basename/dirname.
import nodePath from 'node:path'
// oxlint-disable-next-line rules/no-node-imports -- Streaming tar archives from guest stdout requires node:stream.
import { Readable } from 'node:stream'
// oxlint-disable-next-line rules/no-node-imports -- Buffering tar-stream packs into stdin requires node:stream/consumers.
import { buffer } from 'node:stream/consumers'

import { Predicate, String } from 'effect'
import tar from 'tar-stream'

import { untilCancelled } from './cancellation.ts'
import { GuestEnvironment, pathValue, prepareCommand } from './environment.ts'
import type { Command, Environment, Result } from './environment.ts'
import { scopeResult } from './errors.ts'
import type { ScopeOutcome } from './errors.ts'
import { ExecutionError } from './execution-error.ts'
import { readArchiveFile } from './file-archive.ts'
import { budget } from './scope.ts'
import { UnkernelError } from './unkernel-error.ts'
import { acquireHostClient, closeAllHostClients, normalizeHostOptions, runPrepareHost } from './unkernel-host.ts'
import type { PreparedUnkernelImage, UnkernelHostClient, UnkernelHostOptions } from './unkernel-host.ts'

export { UnkernelError } from './unkernel-error.ts'
export type { PreparedUnkernelImage } from './unkernel-host.ts'

export interface UnkernelOptions extends UnkernelHostOptions {
  signal?: AbortSignal
}

const environmentTimeoutMs = 60_000
const cleanupTimeoutMs = 30_000
const successfulExitCode = 0

const fileLocation = (path: string): { directory: string; name: string } => {
  pathValue(path)
  const name = nodePath.posix.basename(path)
  if (!name || name === '.' || name === '..' || path.endsWith('/')) {
    // oxlint-disable-next-line rules/require-tagged-error -- File APIs reject non-file paths with TypeError.
    throw new TypeError('Expected a file path')
  }
  return { directory: nodePath.posix.dirname(path), name }
}

class UnkernelEnvironment extends GuestEnvironment {
  private host: UnkernelHostClient
  private vmId: string

  public constructor(host: UnkernelHostClient, vmId: string, signal: AbortSignal) {
    super(signal, (message) => new UnkernelError(message))
    this.host = host
    this.vmId = vmId
  }

  protected async execute(command: Command, signal: AbortSignal): Promise<Result> {
    const { args, env } = prepareCommand(command)
    if (Predicate.isString(command.workingDir) && String.isEmpty(command.workingDir)) {
      // oxlint-disable-next-line rules/require-tagged-error -- Public command validation rejects empty workingDir with TypeError.
      throw new TypeError('Working directory must not be empty')
    }
    try {
      signal.throwIfAborted()
      const result = await this.host.exec(
        this.vmId,
        {
          args,
          ...(Predicate.isString(command.workingDir) ? { cwd: command.workingDir } : undefined),
          env,
          timeoutMs: environmentTimeoutMs,
        },
        signal,
      )
      const stdout = result.stdout.toString('utf8')
      const stderr = result.stderr.toString('utf8')
      if (Predicate.isNullish(result.exitCode)) {
        throw new ExecutionError(
          { stderr, stdout },
          new UnkernelError(`Guest process ended by signal ${globalThis.String(result.signal)}`),
        )
      }
      return { exitCode: result.exitCode, stderr, stdout }
    } catch (error) {
      if (error instanceof ExecutionError) {
        throw error
      }
      throw new ExecutionError({ stderr: '', stdout: '' }, signal.aborted ? signal.reason : error)
    }
  }

  protected async write(filePath: string, bytes: Uint8Array, mode: number): Promise<void> {
    const { directory, name } = fileLocation(filePath)
    await this.assertWritablePath(filePath)
    const archive = tar.pack()
    archive.entry({ mode, name, type: 'file' }, Buffer.from(bytes))
    archive.finalize()
    const input = await buffer(archive)
    const result = await this.host
      .exec(
        this.vmId,
        {
          args: ['tar', '-x', '-p', '--no-same-owner', '-f', '-', '-C', directory],
          stdin: input,
          timeoutMs: environmentTimeoutMs,
        },
        this.signal,
      )
      .catch((error: unknown) => {
        throw this.signal.aborted ? this.signal.reason : error
      })
    if (result.exitCode !== successfulExitCode) {
      throw new UnkernelError(`Guest file write failed: ${result.stderr.toString('utf8')}`)
    }
  }

  public async readFile(path: string): Promise<Buffer> {
    const { directory, name } = fileLocation(path)
    this.signal.throwIfAborted()
    const result = await this.host
      .exec(
        this.vmId,
        {
          args: ['tar', '-c', '--no-recursion', '-f', '-', '-C', directory, '--', name],
          timeoutMs: environmentTimeoutMs,
        },
        this.signal,
      )
      .catch((error: unknown) => {
        throw this.signal.aborted ? this.signal.reason : error
      })
    if (result.exitCode !== successfulExitCode) {
      throw new UnkernelError(`Guest file read failed: ${result.stderr.toString('utf8')}`)
    }
    return readArchiveFile(Readable.from([result.stdout]), this.signal, {
      invalidMessage: 'Expected one regular file in guest archive',
      makeError: (message) => new UnkernelError(message),
    })
  }
}

/**
 * Build or reuse the cached NixOS EROFS image and warmed-up `.ukram` live RAM snapshot.
 *
 * Defaults to the pinned `totto2727-org/unkernel-nixos` `nixos-kw-init-slim` image.
 *
 * @param {UnkernelOptions} [options] Optional image source (`flakeRef`, `flakeDir`, or `distroFile`), cache directory, and VM parameters.
 * @returns {Promise<PreparedUnkernelImage>} Cache hashes, artifact paths, and hit flags.
 */
export const prepareUnkernelImage = async (options?: UnkernelOptions): Promise<PreparedUnkernelImage> => {
  const normalized = normalizeHostOptions(options)
  return runPrepareHost(normalized, options?.signal)
}

/**
 * Shut down all pooled `caseyard-unkernel` host daemons started by this process.
 */
export const closeUnkernelHosts = async (): Promise<void> => {
  await closeAllHostClients()
}

interface UnkernelScope<T> extends ScopeOutcome<T> {
  host?: UnkernelHostClient
  vmId?: string
}

const closeScopeVm = async <T>(lifecycle: UnkernelScope<T>): Promise<void> => {
  if (!lifecycle.host || !Predicate.isString(lifecycle.vmId)) {
    return
  }
  const cleanup = budget(cleanupTimeoutMs)
  try {
    await lifecycle.host.closeVm(lifecycle.vmId, cleanup.signal)
  } catch (error) {
    lifecycle.errors.push(error)
  } finally {
    cleanup.close()
  }
}

/**
 * Run caller-owned test code in a fresh Linux guest cloned from a cached `unkernel-rs`
 * live RAM snapshot (`.ukram`) built from a NixOS EROFS image.
 *
 * Defaults to the pinned `totto2727-org/unkernel-nixos` `nixos-kw-init-slim` image.
 * Commands and file transfers default to the non-root `user` account in `/home/user`
 * with passwordless `sudo` available when privileged actions are needed.
 *
 * @param {(environment: Environment) => Promise<T>} action Callback that uses the cloned guest.
 * @param {UnkernelOptions} [options] Optional image source (`flakeRef`, `flakeDir`, or `distroFile`), cache settings, VM parameters, and cancellation signal.
 * @returns {Promise<T>} Callback result after VM teardown.
 */
export const withUnkernelEnvironment = async <T>(
  action: (environment: Environment) => Promise<T>,
  options?: UnkernelOptions,
): Promise<T> => {
  const normalized = normalizeHostOptions(options)
  const execution = budget(environmentTimeoutMs, options?.signal)
  const lifecycle: UnkernelScope<T> = { errors: [] }
  try {
    execution.signal.throwIfAborted()
    const host = await acquireHostClient(normalized, execution.signal)
    lifecycle.host = host
    const { vmId } = await host.open(execution.signal)
    lifecycle.vmId = vmId
    const environment = new UnkernelEnvironment(host, vmId, execution.signal)
    lifecycle.result = { value: await untilCancelled(action(environment), execution.signal) }
    execution.signal.throwIfAborted()
  } catch (error) {
    lifecycle.errors.push(error)
  } finally {
    execution.close()
    await closeScopeVm(lifecycle)
  }
  return scopeResult(lifecycle, 'Environment and cleanup failed', 'Environment completed without a callback result')
}
