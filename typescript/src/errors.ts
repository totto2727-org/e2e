// oxlint-disable-next-line rules/require-tagged-error -- The public constructor accepts native ErrorOptions and preserves the native cause property.
export class DockerError extends Error {
  public readonly statusCode: number | undefined

  public constructor(message: string, statusCode?: number, options?: ErrorOptions) {
    super(message, options)
    this.statusCode = statusCode
    this.name = 'DockerError'
  }
}

export const dockerFailure = (cause: unknown): DockerError => {
  const statusCode =
    cause instanceof Error && 'statusCode' in cause && typeof cause.statusCode === 'number'
      ? cause.statusCode
      : undefined
  return new DockerError('Testcontainers operation failed', statusCode, { cause })
}

const singleFailureCount = 1

export const throwFailures = (errors: Readonly<unknown[]>, message: string): void => {
  if (errors.length === singleFailureCount) {
    throw errors[0]
  }
  if (errors.length) {
    throw new AggregateError(errors, message)
  }
}

export const callbackValue = <T>(result: { value: T } | undefined, missingResultMessage: string): T => {
  if (result === undefined) {
    throw new Error(missingResultMessage)
  }
  return result.value
}
