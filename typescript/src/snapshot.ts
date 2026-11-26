import { invokeDriver, driverRecord, driverBytes } from './driver.ts'
import type { Environment } from './environment.ts'

export type FileState =
  | Readonly<{ kind: 'missing' }>
  | Readonly<{ kind: 'file'; bytes: Buffer }>
  | Readonly<{ kind: 'directory' }>
  | Readonly<{ kind: 'symlink'; target: Buffer }>

export interface SnapshotEntry {
  readonly path: string
  readonly state: FileState
}

/** Plain captured state. File and link-target buffers are detached on every read. */
export interface FilesystemSnapshot {
  readonly entries: Readonly<SnapshotEntry[]>
}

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

const decodeSnapshotState = (state: Record<string, unknown>): FileState => {
  const data = driverBytes(state['data'])
  const target = driverBytes(state['target'])
  switch (state['kind']) {
    case 'missing':
    case 'directory': {
      if (data.length || target.length) {
        throw new Error('Invalid snapshot state payload')
      }
      return { kind: state['kind'] }
    }
    case 'file': {
      if (target.length) {
        throw new Error('Invalid regular file target')
      }
      return { bytes: data, kind: 'file' }
    }
    case 'symlink': {
      if (data.length) {
        throw new Error('Invalid symbolic link content')
      }
      return { kind: 'symlink', target }
    }
    default: {
      throw new Error('Unsupported snapshot state')
    }
  }
}

export const captureSnapshot = async (
  environment: Environment,
  paths: Readonly<string[]>,
): Promise<FilesystemSnapshot> => {
  const ordered = [...new Set(paths)].toSorted()
  ordered.forEach((path) => {
    if (typeof path !== 'string' || !path || path.includes('\0')) {
      throw new TypeError('Snapshot paths must be nonempty NUL-free strings')
    }
  })
  if (!ordered.length) {
    return snapshot([])
  }
  const states = await invokeDriver(environment, 'snapshot', { request: { paths: ordered } })
  if (!Array.isArray(states) || states.length !== ordered.length) {
    throw new Error('Invalid snapshot classification response')
  }
  const entries = ordered.map((path, index): SnapshotEntry => {
    const state = driverRecord(states[index])
    if (state['path'] !== path) {
      throw new Error('Invalid snapshot path')
    }
    return { path, state: decodeSnapshotState(state) }
  })
  return snapshot(entries)
}
