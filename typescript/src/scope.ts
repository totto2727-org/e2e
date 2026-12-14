import { EnvironmentCompletedError } from './environment-completed-error.ts'

// oxlint-disable-next-line rules/require-tagged-error -- The public deadline error is a native Error subclass with a zero-argument constructor.
export class DeadlineError extends Error {
  public constructor() {
    super('Environment deadline exceeded')
    this.name = 'DeadlineError'
  }
}

export const budget = (milliseconds: number, parent?: AbortSignal): { signal: AbortSignal; close: () => void } => {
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
