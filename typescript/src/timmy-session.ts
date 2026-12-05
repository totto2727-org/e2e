import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import { untilCancelled } from './cancellation.js'
import { driverRecord } from './driver.js'
import { budget } from './scope.js'

type Operation =
  | { op: 'run'; argv: readonly string[]; env: Record<string, string>; cwd?: string }
  | { op: 'kind' | 'read' | 'readlink'; path: string }
  | { op: 'write'; path: string; mode: number; data: string }

type Reply = Pick<PromiseWithResolvers<unknown>, 'resolve' | 'reject'>
const frameLimit = 64 * 1024 * 1024

export class TimmyOperationError extends Error {
  readonly partial: unknown

  constructor(message: string, partial: unknown) {
    super(message)
    this.partial = partial
  }
}

export class TimmySession {
  private readonly handshake = Promise.withResolvers<void>()
  readonly ready = this.handshake.promise
  private readonly failure = new AbortController()
  readonly signal = this.failure.signal
  private readonly process: ChildProcessWithoutNullStreams
  private readonly closed = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>()
  private readonly pending = new Map<number, Reply>()
  private readonly line: Buffer[] = []
  private lineSize = 0
  private sequence = 0
  private stderr = Buffer.alloc(0)
  private started = false
  private stopping = false

  constructor(executable: string, args: readonly string[]) {
    this.process = spawn(executable, args, { stdio: 'pipe', windowsHide: true })
    this.process.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    this.process.stderr.on('data', (chunk: Buffer) => {
      const limit = 16 * 1024
      this.stderr = Buffer.concat([this.stderr, chunk.subarray(-limit)]).subarray(-limit)
    })
    this.process.stdin.on('error', (cause) => this.fail(this.processError('Timmy input failed', cause)))
    this.process.on('error', (cause) => this.fail(this.processError('Timmy process failed', cause)))
    this.process.once('close', (code, signal) => {
      this.closed.resolve({ code, signal })
      if (!this.stopping) this.fail(this.processError(`Timmy exited before scope cleanup (${signal ?? code})`))
    })
  }

  async request(operation: Operation, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted()
    this.signal.throwIfAborted()
    const id = ++this.sequence
    const line = `${JSON.stringify({ id, ...operation })}\n`
    if (Buffer.byteLength(line) > frameLimit) throw new Error('Timmy driver request exceeds 64 MiB')
    const reply = Promise.withResolvers<unknown>()
    this.pending.set(id, reply)
    this.process.stdin.write(line, (cause) => {
      if (cause) this.fail(this.processError('Timmy request write failed', cause))
    })
    // A cancelled caller stops waiting, but the frame must still be consumed if the guest replies.
    return untilCancelled(reply.promise, signal)
  }

  async stop(allowInterruptedExit: boolean): Promise<void> {
    this.stopping = true
    this.fail(new Error('Timmy environment has closed'))
    this.process.stdin.end()
    let forced = false
    const interrupted = setTimeout(() => this.process.kill('SIGTERM'), this.started ? 2_000 : 0)
    const killed = setTimeout(() => {
      forced = this.process.kill('SIGKILL')
    }, 5_000)
    const cleanup = budget(30_000)
    try {
      const { code, signal } = await untilCancelled(this.closed.promise, cleanup.signal)
      if (forced || (!allowInterruptedExit && code !== 0))
        throw this.processError(`Timmy cleanup failed (${signal ?? code})`)
    } finally {
      clearTimeout(interrupted)
      clearTimeout(killed)
      cleanup.close()
    }
  }

  private processError(message: string, cause?: unknown): Error {
    const diagnostic = this.stderr.toString('utf8').trim()
    return new Error(diagnostic ? `${message}: ${diagnostic}` : message, { cause })
  }

  private fail(error: Error): void {
    if (this.signal.aborted) return
    this.failure.abort(error)
    this.handshake.reject(error)
    for (const reply of this.pending.values()) reply.reject(error)
    this.pending.clear()
    this.line.length = 0
  }

  private receive(chunk: Buffer): void {
    if (this.signal.aborted) return
    try {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start)
        const end = newline < 0 ? chunk.length : newline
        const fragment = chunk.subarray(start, end)
        this.lineSize += fragment.length
        if (this.lineSize >= frameLimit) throw new Error('Timmy driver reply exceeds 64 MiB')
        this.line.push(fragment)
        if (newline < 0) return
        const frame = Buffer.concat(this.line, this.lineSize).toString('utf8')
        this.line.length = 0
        this.lineSize = 0
        this.dispatch(driverRecord(JSON.parse(frame)))
        start = end + 1
      }
    } catch (cause) {
      this.fail(this.processError('Invalid Timmy driver stream', cause))
    }
  }

  private dispatch(frame: Record<string, unknown>): void {
    if (!this.started) {
      if (frame['ready'] !== 1) throw new Error('Missing Timmy driver readiness frame')
      this.started = true
      this.handshake.resolve()
      return
    }
    const id = frame['id']
    if (typeof id !== 'number') throw new Error('Missing Timmy driver reply ID')
    const reply = this.pending.get(id)
    if (!reply) throw new Error('Unknown Timmy driver reply ID')
    if (frame['ok'] === true && 'value' in frame) reply.resolve(frame['value'])
    else if (frame['ok'] === false && typeof frame['error'] === 'string')
      reply.reject(new TimmyOperationError(frame['error'], frame['partial']))
    else throw new Error('Invalid Timmy driver reply')
    this.pending.delete(id)
  }
}
