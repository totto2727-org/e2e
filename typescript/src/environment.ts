// oxlint-disable-next-line rules/no-node-imports -- Container file paths always use POSIX dirname, including on Windows hosts.
import nodePath from 'node:path'
// oxlint-disable-next-line rules/no-node-imports -- The abortable pipeline connects Testcontainers' archive stream to tar-stream and forwards native stream errors.
import { pipeline } from 'node:stream/promises'

import { Cause, Predicate, String } from 'effect'
import tar from 'tar-stream'
import type { StartedTestContainer } from 'testcontainers'

import { untilCancelled } from './cancellation.ts'
import { registerDriverWriter, registerDriverCleanup } from './driver.ts'
import { DockerError, dockerFailure } from './errors.ts'
import { ExecutionError } from './execution-error.ts'
import { captureSnapshot } from './snapshot.ts'
import type { FilesystemSnapshot } from './snapshot.ts'

export type PathKind = 'missing' | 'file' | 'directory' | 'symlink' | 'other'

export interface Command {
  args: Readonly<string[]>
  workingDir?: string
  env?: Readonly<string[]>
}
export interface Result {
  exitCode: number
  stdout: string
  stderr: string
}
export interface PartialResult {
  stdout: string
  stderr: string
  exitCode?: never
}

const text = (value: unknown, description: string): void => {
  if (!Predicate.isString(value) || value.includes('\0')) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public command and file APIs reject invalid strings with TypeError.
    throw new TypeError(`${description} must be a NUL-free string`)
  }
}
const pathValue = (path: string): void => {
  text(path, 'Path')
  if (!path) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public file methods reject empty paths with TypeError before invoking Docker.
    throw new TypeError('Path must not be empty')
  }
}
export const validateCommand = (command: Command): void => {
  const args: Readonly<unknown[]> = command.args
  if (!Array.isArray(args) || !Predicate.isString(args[0]) || !args[0]) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public command API rejects invalid argv with TypeError before invoking Docker.
    throw new TypeError('Command requires a nonempty executable')
  }
  Iterator.from(args).forEach((arg) => {
    text(arg, 'Argument')
  })
  // oxlint-disable-next-line rules/prefer-is-nullish -- JavaScript callers may omit workingDir, but an explicit null must fail string validation.
  if (Predicate.isNotUndefined(command.workingDir)) {
    text(command.workingDir, 'Working directory')
  }
  Iterator.from(command.env ?? []).forEach((entry) => {
    text(entry, 'Environment entry')
  })
}

export const parseEnvironmentEntry = (entry: string): [string, string] => {
  const [name = '', ...values] = entry.split('=')
  if (!name || !values.length) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public command API rejects malformed environment entries with TypeError.
    throw new TypeError('Environment entries must use NAME=value')
  }
  return [name, values.join('=')]
}

export type Environment = Readonly<{
  signal: AbortSignal
  run: (command: Command) => Promise<Result>
  writeFile: (path: string, bytes: Uint8Array) => Promise<void>
  readFile: (path: string) => Promise<Buffer>
  pathKind: (path: string) => Promise<PathKind>
  readSymlink: (path: string) => Promise<string>
  snapshot: (paths: Readonly<string[]>) => Promise<FilesystemSnapshot>
}>

const closeLateArchive = async (copying: Promise<NodeJS.ReadableStream>): Promise<void> => {
  try {
    const stream = await copying
    if ('destroy' in stream && Predicate.isFunction(stream.destroy)) {
      // oxlint-disable-next-line typescript/no-unsafe-call -- The stream's optional destroy method has no public type.
      stream.destroy()
    }
  } catch {
    // The original error is already returned to the caller.
  }
}

const regularFileMode = 0o644
const driverFileMode = 0o755
const successfulExitCode = 0
const falsePredicateExitCode = 1
const readlinkTerminator = '\n'
const readlinkTargetStart = 0
export const minimumApplicationExitCode = 0

const expectedArchiveFileCount = 1
const observeArchiveEntries = (extract: ReturnType<typeof tar.extract>): { files: Buffer[]; invalid: boolean } => {
  const observation: { files: Buffer[]; invalid: boolean } = { files: [], invalid: false }
  extract.on('entry', (header, stream, next) => {
    if (header.type !== 'file') {
      observation.invalid = true
    }
    const chunks: Buffer[] = []
    stream.on('data', (chunk: unknown) => {
      if (!(chunk instanceof Uint8Array)) {
        extract.destroy(new DockerError('Expected archive byte stream'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    stream.on('error', (error: Error) => {
      extract.destroy(error)
    })
    stream.on('end', () => {
      observation.files.push(Buffer.concat(chunks))
      next()
    })
  })
  return observation
}

const readArchiveFile = async (archive: NodeJS.ReadableStream, signal: AbortSignal): Promise<Buffer> => {
  const extract = tar.extract()
  const observation = observeArchiveEntries(extract)
  try {
    await pipeline(archive, extract, { signal })
    const [file] = observation.files
    if (observation.invalid || observation.files.length !== expectedArchiveFileCount || Predicate.isNullish(file)) {
      throw new DockerError('Expected one regular file in Docker archive')
    }
    return file
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
}

export class DockerEnvironment implements Environment {
  private container: StartedTestContainer
  public signal: AbortSignal

  public constructor(container: StartedTestContainer, signal: AbortSignal) {
    this.container = container
    this.signal = signal
    registerDriverWriter(this, async (path, bytes) => {
      await this.write(path, bytes, driverFileMode)
    })
    registerDriverCleanup(this, async (command, cleanupSignal) => this.execute(command, cleanupSignal))
  }

  public async snapshot(paths: Readonly<string[]>): Promise<FilesystemSnapshot> {
    this.signal.throwIfAborted()
    return captureSnapshot(this, paths)
  }

  public async run(command: Command): Promise<Result> {
    return this.execute(command, this.signal)
  }

  private async execute(command: Command, signal: AbortSignal): Promise<Result> {
    validateCommand(command)
    const env = Object.fromEntries((command.env ?? []).map((entry) => parseEnvironmentEntry(entry)))
    try {
      signal.throwIfAborted()
      const result = await untilCancelled(
        this.container.exec([...command.args], {
          ...(Predicate.isNullish(command.workingDir) ? undefined : { workingDir: command.workingDir }),
          env,
        }),
        signal,
      )
      if (!Number.isInteger(result.exitCode) || result.exitCode < minimumApplicationExitCode) {
        throw new DockerError('Testcontainers did not report an application exit code')
      }
      return { exitCode: result.exitCode, stderr: result.stderr, stdout: result.stdout }
    } catch (error) {
      // Testcontainers exposes output only after exec succeeds, never on rejection.
      const cause: unknown = signal.aborted ? signal.reason : dockerFailure(error)
      throw new ExecutionError(
        { stderr: '', stdout: '' },
        error instanceof DockerError && !signal.aborted ? error : cause,
      )
    }
  }

  public async writeFile(path: string, bytes: Uint8Array): Promise<void> {
    await this.write(path, bytes, regularFileMode)
  }

  private async write(filePath: string, bytes: Uint8Array, mode: number): Promise<void> {
    pathValue(filePath)
    this.signal.throwIfAborted()
    if (!(await this.probe('-d', nodePath.posix.dirname(filePath)))) {
      throw new Cause.NoSuchElementError(`Parent directory does not exist: ${filePath}`)
    }
    try {
      await untilCancelled(
        this.container.copyContentToContainer([{ content: Buffer.from(bytes), mode, target: filePath }]),
        this.signal,
      )
    } catch (error) {
      throw this.signal.aborted ? this.signal.reason : dockerFailure(error)
    }
  }

  public async readFile(path: string): Promise<Buffer> {
    pathValue(path)
    this.signal.throwIfAborted()
    const copying = this.container.copyArchiveFromContainer(path)
    const readArchive = async (): Promise<NodeJS.ReadableStream> => {
      try {
        return await untilCancelled(copying, this.signal)
      } catch (error) {
        // A response that arrives after cancellation is still ours to close.
        void closeLateArchive(copying)
        this.signal.throwIfAborted()
        throw dockerFailure(error)
      }
    }
    return readArchiveFile(await readArchive(), this.signal)
  }

  private async probe(flag: string, path: string): Promise<boolean> {
    pathValue(path)
    const result = await this.run({ args: ['test', flag, path] })
    if (result.exitCode !== successfulExitCode && result.exitCode !== falsePredicateExitCode) {
      throw new DockerError(`Path probe failed: ${JSON.stringify(result)}`)
    }
    return result.exitCode === successfulExitCode
  }

  public async pathKind(path: string): Promise<PathKind> {
    if (await this.probe('-L', path)) {
      return 'symlink'
    }
    if (await this.probe('-f', path)) {
      return 'file'
    }
    if (await this.probe('-d', path)) {
      return 'directory'
    }
    if (!(await this.probe('-e', path))) {
      return 'missing'
    }
    return 'other'
  }

  public async readSymlink(path: string): Promise<string> {
    pathValue(path)
    const result = await this.run({ args: ['readlink', '--', path] })
    if (
      result.exitCode !== successfulExitCode ||
      String.isNonEmpty(result.stderr) ||
      !result.stdout.endsWith(readlinkTerminator)
    ) {
      throw new DockerError(`Symbolic link read failed: ${JSON.stringify(result)}`)
    }
    return result.stdout.slice(readlinkTargetStart, -readlinkTerminator.length)
  }
}
