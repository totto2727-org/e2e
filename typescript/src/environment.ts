// oxlint-disable-next-line rules/no-node-imports -- Container file paths always use POSIX dirname, including on Windows hosts.
import nodePath from 'node:path'

import { Cause, Predicate, String } from 'effect'

import { registerDriverWriter, registerDriverCleanup } from './driver.ts'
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

export const pathValue = (path: string): void => {
  text(path, 'Path')
  if (!path) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public file methods reject empty paths with TypeError before invoking the backend.
    throw new TypeError('Path must not be empty')
  }
}

export const validateCommand = (command: Command): void => {
  const args: Readonly<unknown[]> = command.args
  if (!Array.isArray(args) || !Predicate.isString(args[0]) || !args[0]) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public command API rejects invalid argv with TypeError before invoking the backend.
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

export const prepareCommand = (command: Command): { args: Readonly<string[]>; env: Record<string, string> } => {
  validateCommand(command)
  const env = Object.fromEntries((command.env ?? []).map((entry) => parseEnvironmentEntry(entry)))
  return { args: command.args, env }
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

const regularFileMode = 0o644
const driverFileMode = 0o755
const successfulExitCode = 0
const falsePredicateExitCode = 1
const readlinkTerminator = '\n'
const readlinkTargetStart = 0
export const minimumApplicationExitCode = 0

export abstract class GuestEnvironment implements Environment {
  public signal: AbortSignal
  private makePathError: (message: string) => Error

  public constructor(signal: AbortSignal, makePathError: (message: string) => Error) {
    this.signal = signal
    this.makePathError = makePathError
    registerDriverWriter(this, async (path, bytes) => {
      await this.write(path, bytes, driverFileMode)
    })
    registerDriverCleanup(this, async (command, cleanupSignal) => this.execute(command, cleanupSignal))
  }

  protected abstract execute(command: Command, signal: AbortSignal): Promise<Result>
  protected abstract write(filePath: string, bytes: Uint8Array, mode: number): Promise<void>
  public abstract readFile(path: string): Promise<Buffer>

  public async snapshot(paths: Readonly<string[]>): Promise<FilesystemSnapshot> {
    this.signal.throwIfAborted()
    return captureSnapshot(this, paths)
  }

  public async run(command: Command): Promise<Result> {
    return this.execute(command, this.signal)
  }

  public async writeFile(path: string, bytes: Uint8Array): Promise<void> {
    await this.write(path, bytes, regularFileMode)
  }

  protected async assertWritablePath(filePath: string): Promise<void> {
    pathValue(filePath)
    this.signal.throwIfAborted()
    if (!(await this.probe('-d', nodePath.posix.dirname(filePath)))) {
      throw new Cause.NoSuchElementError(`Parent directory does not exist: ${filePath}`)
    }
  }

  private async probe(flag: string, path: string): Promise<boolean> {
    pathValue(path)
    const result = await this.run({ args: ['test', flag, path] })
    if (result.exitCode !== successfulExitCode && result.exitCode !== falsePredicateExitCode) {
      throw this.makePathError(`Path probe failed: ${JSON.stringify(result)}`)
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
      throw this.makePathError(`Symbolic link read failed: ${JSON.stringify(result)}`)
    }
    return result.stdout.slice(readlinkTargetStart, -readlinkTerminator.length)
  }
}
