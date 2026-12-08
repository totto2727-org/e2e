import { Effect, Predicate } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { GenericContainer, PullPolicy, log } from 'testcontainers'
import type { StartedTestContainer } from 'testcontainers'

import { untilCancelled } from './cancellation.ts'
import { EnvironmentCompletedError } from './environment-completed-error.ts'
import { DockerEnvironment } from './environment.ts'
import type { Environment } from './environment.ts'
import { dockerFailure, scopeResult } from './errors.ts'
import type { ScopeOutcome } from './errors.ts'

const randomOwner = SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
  // oxlint-disable-next-line rules/no-effect-provide -- Container startup is a synchronous boundary providing WebCrypto randomness for ownership labels.
  Effect.provide(SecureRandom.layerWebCrypto),
)

const cleanupTimeoutMs = 30_000
const startupTimeoutMs = 60_000
const environmentTimeoutMs = 60_000

// oxlint-disable-next-line rules/require-tagged-error -- The public deadline error is a native Error subclass with a zero-argument constructor.
export class DeadlineError extends Error {
  public constructor() {
    super('Environment deadline exceeded')
    this.name = 'DeadlineError'
  }
}

const budget = (milliseconds: number, parent?: AbortSignal): { signal: AbortSignal; close: () => void } => {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DeadlineError())
  }, milliseconds)
  const cancel = (): void => {
    controller.abort(parent?.reason)
  }
  if (parent?.aborted === true) {
    cancel()
  } else {
    parent?.addEventListener('abort', cancel, { once: true })
  }
  return {
    close() {
      clearTimeout(timer)
      parent?.removeEventListener('abort', cancel)
      controller.abort(new EnvironmentCompletedError({ message: 'Environment completed' }))
    },
    signal: controller.signal,
  }
}

const stop = async (container: StartedTestContainer): Promise<void> => {
  const cleanup = budget(cleanupTimeoutMs)
  try {
    // Testcontainers' timeout is the daemon's stop grace, not an HTTP deadline.
    await untilCancelled(container.stop({ remove: true, removeVolumes: true, timeout: 0 }), cleanup.signal)
  } catch (error) {
    throw cleanup.signal.aborted ? cleanup.signal.reason : dockerFailure(error)
  } finally {
    cleanup.close()
  }
}

const start = async (image: string): Promise<StartedTestContainer> => {
  try {
    return await new GenericContainer(image)
      // oxlint-disable-next-line rules/no-effect-runtime-run -- Testcontainers requires the fresh ownership label synchronously before starting this scope.
      .withLabels({ 'org.totto2727.e2e.owner': Effect.runSync(randomOwner) })
      .withPullPolicy(PullPolicy.neverPull())
      .withStartupTimeout(startupTimeoutMs)
      .start()
  } catch (error) {
    throw dockerFailure(error)
  }
}

const stopLate = async (starting: Promise<StartedTestContainer>): Promise<void> => {
  try {
    const late = await starting
    try {
      await stop(late)
    } catch (error) {
      log.error(`Late-start container cleanup failed: ${String(error)}`, { containerId: late.getId() })
    }
  } catch {
    // Rejected or partial starts remain under Testcontainers' resource reaper.
  }
}

interface ContainerScope<T> extends ScopeOutcome<T> {
  starting?: Promise<StartedTestContainer>
  container?: StartedTestContainer
}

const runInContainer = async <T>(
  scope: ContainerScope<T>,
  execution: { image: string; signal: AbortSignal },
  action: (environment: Environment) => Promise<T>,
): Promise<void> => {
  const { image, signal } = execution
  signal.throwIfAborted()
  if (!Predicate.isString(image) || !image || image.includes('\0')) {
    // oxlint-disable-next-line rules/require-tagged-error -- withEnvironment rejects malformed image names with native TypeError before contacting Docker.
    throw new TypeError('Image must be a nonempty NUL-free string')
  }
  scope.starting = start(image)
  scope.container = await untilCancelled(scope.starting, signal)
  scope.result = { value: await action(new DockerEnvironment(scope.container, signal)) }
  signal.throwIfAborted()
}

const stopAndRecord = async (container: StartedTestContainer, errors: unknown[]): Promise<void> => {
  try {
    await stop(container)
  } catch (error) {
    errors.push(error)
  }
}

const finishContainerScope = <T>(scope: ContainerScope<T>): Promise<void> | undefined => {
  if (scope.container) {
    return stopAndRecord(scope.container, scope.errors)
  }
  if (scope.starting) {
    // Testcontainers can finish startup after the caller is cancelled.
    void stopLate(scope.starting)
  }
  return undefined
}

/**
 * Run caller-owned test code in one fresh Testcontainers container.
 *
 * @param {string} image Name of a local Docker image.
 * @param {(environment: Environment) => Promise<T>} action Callback that uses the container.
 * @param {AbortSignal} [signal] Optional caller cancellation signal.
 * @returns {Promise<T>} Callback result after container cleanup.
 */
export const withEnvironment = async <T>(
  image: string,
  action: (environment: Environment) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  const execution = budget(environmentTimeoutMs, signal)
  const lifecycle: ContainerScope<T> = { errors: [] }
  try {
    await runInContainer(lifecycle, { image, signal: execution.signal }, action)
  } catch (error) {
    lifecycle.errors.push(error)
  } finally {
    execution.close()
    const finishing = finishContainerScope(lifecycle)
    if (finishing) {
      await finishing
    }
  }
  return scopeResult(lifecycle, 'Environment and cleanup failed', 'Environment completed without a callback result')
}
