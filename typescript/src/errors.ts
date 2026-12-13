import { Cause, Predicate } from 'effect'

// oxlint-disable-next-line rules/require-tagged-error -- The public constructor accepts native ErrorOptions and preserves the native cause property.
export class DockerError extends Error {
  // oxlint-disable-next-line rules/no-readonly -- Preserve the public readonly statusCode field on DockerError.
  public readonly statusCode: number | undefined

  public constructor(message: string, statusCode?: number, options?: ErrorOptions) {
    super(message, options)
    this.statusCode = statusCode
    this.name = 'DockerError'
  }
}

export const dockerFailure = (cause: unknown): DockerError => {
  const statusCode =
    Predicate.isError(cause) && 'statusCode' in cause && Predicate.isNumber(cause.statusCode)
      ? cause.statusCode
      : undefined
  return new DockerError('Testcontainers operation failed', statusCode, { cause })
}

const singleFailureCount = 1

export interface ScopeOutcome<T> {
  errors: unknown[]
  result?: { value: T }
}

export const scopeResult = <T>(
  { errors, result }: ScopeOutcome<T>,
  failureMessage: string,
  missingResultMessage: string,
): T => {
  if (errors.length === singleFailureCount) {
    throw errors[0]
  }
  if (errors.length) {
    // oxlint-disable-next-line rules/require-tagged-error -- The public cleanup contract exposes every failure through native AggregateError.errors.
    throw new AggregateError(errors, failureMessage)
  }
  if (Predicate.isNullish(result)) {
    throw new Cause.NoSuchElementError(missingResultMessage)
  }
  return result.value
}
