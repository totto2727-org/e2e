import { posix } from 'node:path'

import { registerDriverWriter, registerDriverCleanup } from './driver.js'
import { captureSnapshot, type FilesystemSnapshot } from './snapshot.js'

export type PathKind = 'missing' | 'file' | 'directory' | 'symlink' | 'other'

export interface Command {
  args: readonly string[]
  workingDir?: string
  env?: readonly string[]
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

export class ExecutionError extends Error {
  readonly partialResult: PartialResult

  constructor(partialResult: PartialResult, cause: unknown) {
    super('Command execution failed', { cause })
    this.partialResult = partialResult
    this.name = 'ExecutionError'
  }
}

function text(value: string, description: string): void {
  if (typeof value !== 'string' || value.includes('\0')) throw new TypeError(`${description} must be a NUL-free string`)
}
export function pathValue(path: string): void {
  text(path, 'Path')
  if (!path) throw new TypeError('Path must not be empty')
}
export function validateCommand(
  command: Command,
): asserts command is Command & { args: readonly [string, ...string[]] } {
  if (!Array.isArray(command.args) || !command.args.length || !command.args[0])
    throw new TypeError('Command requires a nonempty executable')
  for (const arg of command.args) text(arg, 'Argument')
  if (command.workingDir !== undefined) text(command.workingDir, 'Working directory')
  for (const entry of command.env ?? []) text(entry, 'Environment entry')
}

export interface Environment {
  readonly signal: AbortSignal
  run(command: Command): Promise<Result>
  writeFile(path: string, bytes: Uint8Array): Promise<void>
  readFile(path: string): Promise<Buffer>
  pathKind(path: string): Promise<PathKind>
  readSymlink(path: string): Promise<string>
  snapshot(paths: readonly string[]): Promise<FilesystemSnapshot>
}

export function prepareCommand(command: Command): {
  args: readonly [string, ...string[]]
  env: Record<string, string>
} {
  validateCommand(command)
  const env = Object.fromEntries(
    (command.env ?? []).map((entry) => {
      const separator = entry.indexOf('=')
      if (separator < 1) throw new TypeError('Environment entries must use NAME=value')
      return [entry.slice(0, separator), entry.slice(separator + 1)]
    }),
  )
  return { args: command.args, env }
}

type EnvironmentError = new (message: string) => Error

export abstract class GuestEnvironment implements Environment {
  readonly signal: AbortSignal
  private readonly PathError: EnvironmentError

  constructor(signal: AbortSignal, PathError: EnvironmentError = Error) {
    this.signal = signal
    this.PathError = PathError
    registerDriverWriter(this, (path, bytes) => this.write(path, bytes, 0o755))
    registerDriverCleanup(this, (command, cleanupSignal) => this.execute(command, cleanupSignal))
  }

  protected abstract execute(command: Command, signal: AbortSignal): Promise<Result>
  protected abstract write(path: string, bytes: Uint8Array, mode: number): Promise<void>
  abstract readFile(path: string): Promise<Buffer>

  async snapshot(paths: readonly string[]): Promise<FilesystemSnapshot> {
    this.signal.throwIfAborted()
    return captureSnapshot(this, paths)
  }

  async run(command: Command): Promise<Result> {
    return this.execute(command, this.signal)
  }

  async writeFile(path: string, bytes: Uint8Array): Promise<void> {
    return this.write(path, bytes, 0o644)
  }

  protected async assertWritablePath(path: string): Promise<void> {
    pathValue(path)
    this.signal.throwIfAborted()
    if (!(await this.probe('-d', posix.dirname(path)))) throw new Error(`Parent directory does not exist: ${path}`)
  }

  private async probe(flag: string, path: string): Promise<boolean> {
    pathValue(path)
    const result = await this.run({ args: ['test', flag, path] })
    if (result.exitCode !== 0 && result.exitCode !== 1)
      throw new this.PathError(`Path probe failed: ${JSON.stringify(result)}`)
    return result.exitCode === 0
  }

  async pathKind(path: string): Promise<PathKind> {
    if (await this.probe('-L', path)) return 'symlink'
    if (await this.probe('-f', path)) return 'file'
    if (await this.probe('-d', path)) return 'directory'
    if (!(await this.probe('-e', path))) return 'missing'
    return 'other'
  }

  async readSymlink(path: string): Promise<string> {
    pathValue(path)
    const result = await this.run({ args: ['readlink', '--', path] })
    if (result.exitCode !== 0 || result.stderr !== '' || !result.stdout.endsWith('\n'))
      throw new this.PathError(`Symbolic link read failed: ${JSON.stringify(result)}`)
    return result.stdout.slice(0, -1)
  }
}
