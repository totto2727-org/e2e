import { Predicate } from 'effect'

import { DriverProtocolError } from './driver-protocol-error.ts'
import { invokeDriver, driverRecord, driverBytes } from './driver.ts'
import type { Environment } from './environment.ts'

export type FileState =
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'file'; bytes: Buffer }>
  | Readonly<{ kind: 'directory' }>
  | Readonly<{ kind: 'symlink'; target: Buffer }>

export type SnapshotEntry = Readonly<{
  path: string
  state: FileState
}>

/** Plain captured state. File and link-target buffers are detached on every read. */
export type FilesystemSnapshot = Readonly<{
  entries: Readonly<SnapshotEntry[]>
}>

const copyState = (state: FileState): FileState => {
  if (state.kind === 'symlink') {
    return Object.freeze({ kind: 'symlink', target: Buffer.from(state.target) })
  }
  return Object.freeze(state.kind === 'file' ? { bytes: Buffer.from(state.bytes), kind: 'file' } : { ...state })
}

const snapshot = (entries: FilesystemSnapshot['entries']): FilesystemSnapshot =>
  Object.freeze({
    get entries(): FilesystemSnapshot['entries'] {
      return Object.freeze(entries.map(({ path, state }) => Object.freeze({ path, state: copyState(state) })))
    },
  })

const checkEmptyPayload = (unexpectedLength: number, message: string): void => {
  if (unexpectedLength) {
    throw new DriverProtocolError({ message })
  }
}

const decodeSnapshotState = (state: Record<string, unknown>): FileState => {
  const data = driverBytes(state['data'])
  const target = driverBytes(state['target'])
  switch (state['kind']) {
    case 'missing':
    case 'directory': {
      checkEmptyPayload(data.length || target.length, 'Invalid snapshot state payload')
      return { kind: state['kind'] }
    }
    case 'file': {
      checkEmptyPayload(target.length, 'Invalid regular file target')
      return { bytes: data, kind: 'file' }
    }
    case 'symlink': {
      checkEmptyPayload(data.length, 'Invalid symbolic link content')
      return { kind: 'symlink', target }
    }
    default: {
      throw new DriverProtocolError({ message: 'Unsupported snapshot state' })
    }
  }
}

export const captureSnapshot = async (
  environment: Environment,
  paths: Readonly<string[]>,
): Promise<FilesystemSnapshot> => {
  const ordered = [...new Set(paths)].toSorted()
  ordered.forEach((path) => {
    if (!Predicate.isString(path) || !path || path.includes('\0')) {
      // oxlint-disable-next-line rules/require-tagged-error -- The public snapshot API rejects invalid paths with TypeError before invoking the driver.
      throw new TypeError('Snapshot paths must be nonempty NUL-free strings')
    }
  })
  if (!ordered.length) {
    return snapshot([])
  }
  const states = await invokeDriver(environment, 'snapshot', { request: { paths: ordered } })
  if (!Array.isArray(states) || states.length !== ordered.length) {
    throw new DriverProtocolError({ message: 'Invalid snapshot classification response' })
  }
  const entries = ordered.map((path, index): SnapshotEntry => {
    const state = driverRecord(states[index])
    if (state['path'] !== path) {
      throw new DriverProtocolError({ message: 'Invalid snapshot path' })
    }
    return { path, state: decodeSnapshotState(state) }
  })
  return snapshot(entries)
}
