import { Cause, Predicate } from 'effect'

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
