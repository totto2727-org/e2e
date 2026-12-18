export type TerminalStatus =
  | Readonly<{ kind: 'running' }>
  | Readonly<{ kind: 'exited'; code: number }>
  | Readonly<{ kind: 'signaled'; signal: number }>

export type TerminalOutput = Readonly<{
  stdout: Uint8Array
  terminal: Uint8Array
}>

export type TerminalObservation = TerminalOutput &
  Readonly<{
    unreadInput: Uint8Array
    status: TerminalStatus
    termiosRestored: boolean
    initialTermios: Readonly<(number | Readonly<number[]>)[]>
    currentTermios: Readonly<(number | Readonly<number[]>)[]>
  }>
