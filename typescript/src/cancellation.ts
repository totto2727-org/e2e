/**
 * Use an abort signal to limit the caller's wait.
 *
 * @param {Promise<T>} operation Promise for the Testcontainers request.
 * @param {AbortSignal} signal Signal that ends the wait.
 * @returns {Promise<T>} Result of the request.
 */
export const untilCancelled = async <T>(operation: Promise<T>, signal: AbortSignal): Promise<T> => {
  const { promise: cancelled, reject } = Promise.withResolvers<never>()
  const abort = (): void => {
    reject(signal.reason)
  }
  if (signal.aborted) {
    abort()
  } else {
    signal.addEventListener('abort', abort, { once: true })
  }
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
