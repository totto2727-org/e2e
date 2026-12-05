export class DeadlineError extends Error {
  constructor() {
    super('Environment deadline exceeded')
    this.name = 'DeadlineError'
  }
}

export function budget(milliseconds: number, parent?: AbortSignal): { signal: AbortSignal; close(): void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new DeadlineError()), milliseconds)
  const cancel = () => controller.abort(parent?.reason)
  if (parent?.aborted) cancel()
  else parent?.addEventListener('abort', cancel, { once: true })
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer)
      parent?.removeEventListener('abort', cancel)
      controller.abort(new Error('Environment completed'))
    },
  }
}
