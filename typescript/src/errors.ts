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
