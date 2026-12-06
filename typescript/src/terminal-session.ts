import type { TerminalObservation, TerminalSession, TerminalSignal } from './terminal.ts'

const maxTimeoutSeconds = 60
const timeoutLowerBoundSeconds = 0
const minDimension = 1
const maxDimension = 65_535

export const duration = (value: number): number => {
  if (!Number.isFinite(value) || value <= timeoutLowerBoundSeconds || value > maxTimeoutSeconds) {
    // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.wait and expect reject invalid timeouts with TypeError.
    throw new TypeError('Terminal timeout must be in (0, 60] seconds')
  }
  return value
}

export const geometry = (rows: number, columns: number): void => {
  if (![rows, columns].every((value) => Number.isInteger(value) && value >= minDimension && value <= maxDimension)) {
    // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.resize rejects invalid dimensions with TypeError.
    throw new TypeError('Terminal rows and columns must be integers in 1..65535')
  }
}

type TerminalRequest = (operation: string, fields?: object) => Promise<TerminalObservation>

export const createTerminalSession = (request: TerminalRequest, pipeInput: boolean, timeout: number): TerminalSession =>
  Object.freeze({
    async expect(channel: unknown, data: Uint8Array, seconds = timeout) {
      if (channel !== 'stdout' && channel !== 'terminal') {
        // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.expect rejects unknown channels with TypeError.
        throw new TypeError('Invalid terminal channel')
      }
      if (!(data instanceof Uint8Array) || !data.length) {
        // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.expect rejects empty input with TypeError before issuing a driver request.
        throw new TypeError('Expected nonempty bytes')
      }
      return request('expect', { channel, data: [...data], timeout: duration(seconds) })
    },
    observe: async () => request('observe'),
    async resize(height: number, width: number) {
      geometry(height, width)
      return request('resize', { columns: width, rows: height })
    },
    async send(data: Uint8Array) {
      if (!(data instanceof Uint8Array)) {
        // oxlint-disable-next-line rules/require-tagged-error -- The public terminal API rejects invalid input with TypeError before sending bytes.
        throw new TypeError('Terminal input must be bytes')
      }
      if (pipeInput) {
        // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.send rejects writes when stdin is attached to a pipe with TypeError.
        throw new TypeError('Cannot send terminal input when stdin is a pipe')
      }
      return request('send', { data: [...data] })
    },
    async signal(name: TerminalSignal) {
      if (!['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGKILL', 'SIGUSR1', 'SIGUSR2'].includes(name)) {
        // oxlint-disable-next-line rules/require-tagged-error -- TerminalSession.signal rejects unsupported signal names with TypeError.
        throw new TypeError('Unsupported terminal signal')
      }
      return request('signal', { name })
    },
    wait: async (seconds = timeout) => request('wait', { timeout: duration(seconds) }),
  })
