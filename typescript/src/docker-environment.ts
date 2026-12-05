import type { StartedTestContainer } from 'testcontainers'

import { untilCancelled } from './cancellation.js'
import {
  ExecutionError,
  GuestEnvironment,
  pathValue,
  prepareCommand,
  type Command,
  type Result,
} from './environment.js'
import { DockerError, dockerFailure } from './errors.js'
import { readFileArchive } from './file-archive.js'

export class DockerEnvironment extends GuestEnvironment {
  private readonly container: StartedTestContainer

  constructor(container: StartedTestContainer, signal: AbortSignal) {
    super(signal, DockerError)
    this.container = container
  }

  protected async execute(command: Command, signal: AbortSignal): Promise<Result> {
    const { args, env } = prepareCommand(command)
    try {
      signal.throwIfAborted()
      const result = await untilCancelled(
        this.container.exec([...args], {
          ...(command.workingDir === undefined ? {} : { workingDir: command.workingDir }),
          env,
        }),
        signal,
      )
      if (!Number.isInteger(result.exitCode) || result.exitCode < 0)
        throw new DockerError('Testcontainers did not report an application exit code')
      return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
    } catch (cause) {
      // Testcontainers exposes output only after exec succeeds, never on rejection.
      throw new ExecutionError(
        { stdout: '', stderr: '' },
        signal.aborted ? signal.reason : cause instanceof DockerError ? cause : dockerFailure(cause),
      )
    }
  }

  protected async write(path: string, bytes: Uint8Array, mode: number): Promise<void> {
    await this.assertWritablePath(path)
    try {
      await untilCancelled(
        this.container.copyContentToContainer([{ target: path, content: Buffer.from(bytes), mode }]),
        this.signal,
      )
    } catch (cause) {
      throw this.signal.aborted ? this.signal.reason : dockerFailure(cause)
    }
  }

  async readFile(path: string): Promise<Buffer> {
    pathValue(path)
    this.signal.throwIfAborted()
    const copying = this.container.copyArchiveFromContainer(path)
    let archive: NodeJS.ReadableStream
    try {
      archive = await untilCancelled(copying, this.signal)
    } catch (cause) {
      // A response that arrives after cancellation is still ours to close.
      void copying
        .then((stream) => {
          if ('destroy' in stream && typeof stream.destroy === 'function') stream.destroy()
        })
        .catch(() => {})
      throw this.signal.aborted ? this.signal.reason : dockerFailure(cause)
    }
    return readFileArchive(archive, this.signal, DockerError, 'Expected one regular file in Docker archive')
  }
}
