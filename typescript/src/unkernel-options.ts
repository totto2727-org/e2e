import { Array, Effect, Predicate } from 'effect'
import type { Path, Schema } from 'effect'

import { ValidationError } from './errors/validation-error.ts'
import { decodeNonEmptyNulFreeString, decodeNonNegativeInt } from './schema.ts'
import type { PreparedUnkernelImageSchema } from './schema.ts'

const defaultMemoryMiB = 128
const defaultCpus = 1
const defaultUser = 'user'
const defaultHomeDir = '/home/user'
const defaultFlakeRef = 'github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034'
const defaultFlakeAttr = 'nixos-kw-init-slim'
const defaultHostBinary = 'caseyard-host-driver-unkernel'
const defaultPoolSize = 0
const maxImageSources = 1

export interface UnkernelOptions {
  flakeRef?: string
  flakeDir?: string
  flakeAttr?: string
  distroFile?: string
  cacheDir?: string
  unkernelCacheDir?: string
  hostBinary?: string
  memoryMiB?: number
  cpus?: number
  user?: string
  homeDir?: string
  poolSize?: number
  offline?: boolean
}

export type PreparedUnkernelImage = Schema.Schema.Type<typeof PreparedUnkernelImageSchema>

export interface NormalizedHostOptions {
  flakeRef: string | undefined
  flakeDir: string | undefined
  flakeAttr: string
  distroFile: string | undefined
  cacheDir: string | undefined
  unkernelCacheDir: string | undefined
  hostBinary: string
  memoryMiB: number
  cpus: number
  user: string
  homeDir: string
  poolSize: number
  offline: boolean
}

const optionalString = (value: unknown, name: string): Effect.Effect<string | undefined, ValidationError> =>
  Predicate.isNullish(value)
    ? Effect.succeed(undefined)
    : decodeNonEmptyNulFreeString(value, `${name} must be a nonempty NUL-free string`)

const optionalPath = (
  pathService: Path.Path,
  value: unknown,
  name: string,
): Effect.Effect<string | undefined, ValidationError> =>
  optionalString(value, name).pipe(
    Effect.map((resolved) => (Predicate.isNullish(resolved) ? undefined : pathService.resolve(resolved))),
  )

const resolveImageSources = (
  pathService: Path.Path,
  options?: UnkernelOptions,
): Effect.Effect<
  { distroFile: string | undefined; flakeDir: string | undefined; flakeRef: string | undefined },
  ValidationError
> =>
  Effect.gen(function* () {
    const [flakeRef, distroFile, flakeDir] = yield* Effect.all([
      optionalString(options?.flakeRef, 'flakeRef'),
      optionalPath(pathService, options?.distroFile, 'distroFile'),
      optionalPath(pathService, options?.flakeDir, 'flakeDir'),
    ])
    const selectedSources = [flakeRef, distroFile, flakeDir].filter((value) => Predicate.isString(value))
    if (selectedSources.length > maxImageSources) {
      return yield* new ValidationError({ message: 'Specify at most one of flakeRef, flakeDir, or distroFile' })
    }
    return {
      distroFile,
      flakeDir,
      flakeRef: Array.isReadonlyArrayEmpty(selectedSources) ? defaultFlakeRef : flakeRef,
    }
  })

export const normalizeHostOptions = (
  pathService: Path.Path,
  options?: UnkernelOptions,
): Effect.Effect<NormalizedHostOptions, ValidationError> =>
  Effect.gen(function* () {
    const [sources, cacheDir, unkernelCacheDir, flakeAttr, homeDir, hostBinary, user, cpus, memoryMiB, poolSize] =
      yield* Effect.all([
        resolveImageSources(pathService, options),
        optionalPath(pathService, options?.cacheDir, 'cacheDir'),
        optionalPath(pathService, options?.unkernelCacheDir, 'unkernelCacheDir'),
        optionalString(options?.flakeAttr, 'flakeAttr'),
        optionalString(options?.homeDir, 'homeDir'),
        optionalString(options?.hostBinary, 'hostBinary'),
        optionalString(options?.user, 'user'),
        decodeNonNegativeInt(options?.cpus ?? defaultCpus, 'cpus must be a non-negative integer'),
        decodeNonNegativeInt(options?.memoryMiB ?? defaultMemoryMiB, 'memoryMiB must be a non-negative integer'),
        decodeNonNegativeInt(options?.poolSize ?? defaultPoolSize, 'poolSize must be a non-negative integer'),
      ])
    return {
      cacheDir,
      cpus,
      distroFile: sources.distroFile,
      flakeAttr: flakeAttr ?? defaultFlakeAttr,
      flakeDir: sources.flakeDir,
      flakeRef: sources.flakeRef,
      homeDir: homeDir ?? defaultHomeDir,
      hostBinary: hostBinary ?? defaultHostBinary,
      memoryMiB,
      offline: options?.offline ?? false,
      poolSize,
      unkernelCacheDir,
      user: user ?? defaultUser,
    }
  })

export const buildCommonCliArgs = (options: NormalizedHostOptions): Readonly<string[]> => [
  '--mem',
  String(options.memoryMiB),
  '--cpus',
  String(options.cpus),
  '--user',
  options.user,
  '--home',
  options.homeDir,
  ...(Predicate.isString(options.flakeRef) ? ['--flake-ref', options.flakeRef, '--flake-attr', options.flakeAttr] : []),
  ...(Predicate.isString(options.flakeDir) ? ['--flake-dir', options.flakeDir, '--flake-attr', options.flakeAttr] : []),
  ...(Predicate.isString(options.distroFile) ? ['--distro-file', options.distroFile] : []),
  ...(Predicate.isString(options.cacheDir) ? ['--cache-dir', options.cacheDir] : []),
  ...(Predicate.isString(options.unkernelCacheDir) ? ['--unkernel-cache-dir', options.unkernelCacheDir] : []),
  ...(options.offline ? ['--offline'] : []),
]
