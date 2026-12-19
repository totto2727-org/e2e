import { Array, Effect, Schema } from 'effect'

import { decodeDriverBytes, decodeDriverRecord, invokeDriver } from './driver.ts'
import type { DriverHost } from './driver.ts'
import type { DriverError } from './errors/driver-error.ts'
import type { DriverInstallationError } from './errors/driver-installation-error.ts'
import type { DriverJsonError } from './errors/driver-json-error.ts'
import { DriverProtocolError } from './errors/driver-protocol-error.ts'
import type { ExecutionError } from './errors/execution-error.ts'
import type { ValidationError } from './errors/validation-error.ts'
import { decodeNonEmptyNulFreeString } from './schema.ts'

export const FileStateSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('missing') }),
  Schema.Struct({ bytes: Schema.Uint8Array, kind: Schema.Literal('file') }),
  Schema.Struct({ kind: Schema.Literal('directory') }),
  Schema.Struct({ kind: Schema.Literal('symlink'), target: Schema.Uint8Array }),
])

export const SnapshotEntrySchema = Schema.Struct({
  path: Schema.String,
  state: FileStateSchema,
})

export const FilesystemSnapshotSchema = Schema.Struct({
  entries: Schema.Array(SnapshotEntrySchema),
})

export type FileState = Schema.Schema.Type<typeof FileStateSchema>
export type SnapshotEntry = Schema.Schema.Type<typeof SnapshotEntrySchema>
/** Plain captured state. File and link-target byte arrays are detached on every read. */
export type FilesystemSnapshot = Schema.Schema.Type<typeof FilesystemSnapshotSchema>

const emptyByteCount = 0

const copyState = (state: FileState): FileState => {
  if (state.kind === 'symlink') {
    return Object.freeze({ kind: 'symlink', target: new Uint8Array(state.target) })
  }
  return Object.freeze(state.kind === 'file' ? { bytes: new Uint8Array(state.bytes), kind: 'file' } : { ...state })
}

const makeSnapshot = (entries: SnapshotEntry[]): FilesystemSnapshot =>
  Object.freeze({
    get entries(): FilesystemSnapshot['entries'] {
      return Object.freeze(entries.map(({ path, state }) => Object.freeze({ path, state: copyState(state) })))
    },
  })

const checkEmptyPayload = (unexpectedLength: number, message: string): Effect.Effect<void, DriverProtocolError> =>
  unexpectedLength > emptyByteCount ? Effect.fail(new DriverProtocolError({ message })) : Effect.void

const decodeSnapshotState = (state: Record<string, unknown>): Effect.Effect<FileState, DriverProtocolError> =>
  Effect.gen(function* () {
    const data = yield* decodeDriverBytes(state['data'])
    const target = yield* decodeDriverBytes(state['target'])
    switch (state['kind']) {
      case 'missing':
      case 'directory': {
        yield* checkEmptyPayload(data.byteLength + target.byteLength, 'Invalid snapshot state payload')
        return { kind: state['kind'] }
      }
      case 'file': {
        yield* checkEmptyPayload(target.byteLength, 'Invalid regular file target')
        return { bytes: data, kind: 'file' }
      }
      case 'symlink': {
        yield* checkEmptyPayload(data.byteLength, 'Invalid symbolic link content')
        return { kind: 'symlink', target }
      }
      default: {
        return yield* new DriverProtocolError({ message: 'Unsupported snapshot state' })
      }
    }
  })

export const captureSnapshot = (
  host: DriverHost,
  paths: string[],
): Effect.Effect<
  FilesystemSnapshot,
  DriverError | DriverInstallationError | DriverJsonError | DriverProtocolError | ExecutionError | ValidationError
> =>
  Effect.gen(function* () {
    const ordered = [...new Set(paths)].toSorted()
    yield* Effect.forEach(ordered, (path) =>
      decodeNonEmptyNulFreeString(path, 'Snapshot paths must be nonempty NUL-free strings'),
    )
    if (Array.isReadonlyArrayEmpty(ordered)) {
      return makeSnapshot([])
    }
    const states = yield* invokeDriver(host, 'snapshot', { request: { paths: ordered } })
    if (!globalThis.Array.isArray(states) || states.length !== ordered.length) {
      return yield* new DriverProtocolError({ message: 'Invalid snapshot classification response' })
    }
    const entries = yield* Effect.forEach(ordered, (path, index) =>
      Effect.gen(function* () {
        const state = yield* decodeDriverRecord(states[index])
        if (state['path'] !== path) {
          return yield* new DriverProtocolError({ message: 'Invalid snapshot path' })
        }
        const decoded = yield* decodeSnapshotState(state)
        return { path, state: decoded }
      }),
    )
    return makeSnapshot(entries)
  })
