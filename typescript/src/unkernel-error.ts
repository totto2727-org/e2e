// oxlint-disable-next-line rules/require-tagged-error -- The public unkernel error preserves native ErrorOptions and cause, matching DockerError.
export class UnkernelError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UnkernelError'
  }
}
