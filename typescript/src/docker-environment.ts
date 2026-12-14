import { Predicate } from 'effect'
import type { StartedTestContainer } from 'testcontainers'

import { untilCancelled } from './cancellation.ts'
import { GuestEnvironment, minimumApplicationExitCode, pathValue, prepareCommand } from './environment.ts'
import type { Command, Result } from './environment.ts'
import { DockerError, dockerFailure } from './errors.ts'
import { ExecutionError } from './execution-error.ts'
import { readArchiveFile } from './file-archive.ts'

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

export class DockerEnvironment extends GuestEnvironment {
  private container: StartedTestContainer

  public constructor(container: StartedTestContainer, signal: AbortSignal) {
    super(signal, (message) => new DockerError(message))
    this.container = container
  }

  protected async execute(command: Command, signal: AbortSignal): Promise<Result> {
    const { args, env } = prepareCommand(command)
    try {
      signal.throwIfAborted()
      const result = await untilCancelled(
        this.container.exec([...args], {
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

  protected async write(filePath: string, bytes: Uint8Array, mode: number): Promise<void> {
    await this.assertWritablePath(filePath)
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
    return readArchiveFile(await readArchive(), this.signal, {
      invalidMessage: 'Expected one regular file in Docker archive',
      makeError: (message) => new DockerError(message),
    })
  }
}
