import { Data } from 'effect'

export class DriverInstallationError extends Data.TaggedError('DriverInstallationError')<{ message: string }> {}
