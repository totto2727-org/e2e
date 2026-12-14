// oxlint-disable-next-line rules/no-node-imports -- Spawning the native Rust unkernel-rs host daemon requires node:child_process.
import { spawn } from 'node:child_process'
// oxlint-disable-next-line rules/no-node-imports -- Resolving caller-supplied flake and distro paths requires node:path.
import nodePath from 'node:path'
// oxlint-disable-next-line rules/no-node-imports -- Reading NDJSON lines from the host daemon stdout requires node:readline.
import { createInterface } from 'node:readline'

import { Predicate } from 'effect'

import { untilCancelled } from './cancellation.ts'
import { UnkernelError } from './unkernel-error.ts'

const defaultMemoryMiB = 128
const defaultCpus = 1
const defaultUser = 'user'
const defaultHomeDir = '/home/user'
const defaultFlakeRef = 'github:totto2727-org/unkernel-nixos/a42037596628c8487d413bf12d46b7b68cbb2034'
const defaultFlakeAttr = 'nixos-kw-init-slim'
const defaultHostBinary = 'caseyard-unkernel'
const defaultPoolSize = 0
const minMemoryMiB = 48
const maxMemoryMiB = 2048
const minCpus = 1
const maxCpus = 16
const minPoolSize = 0
const maxPoolSize = 64
const initialRequestId = 1
const requestIdStep = 1
const lastLineIndex = -1
const shutdownTimeoutMs = 5000
const prepareKillGraceMs = 1000
const maxStderrChars = 16_384
const exitCodeOk = 0

export interface UnkernelHostOptions {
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

export interface PreparedUnkernelImage {
  erofsHash: string
  snapshotHash: string
  erofsPath: string
  snapshotPath: string
  erofsCacheHit: boolean
  snapshotCacheHit: boolean
}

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

export interface HostExecResult {
  exitCode: number | undefined
  signal: number | undefined
  stdout: Buffer
  stderr: Buffer
}

const validateStringOption = (value: unknown, name: string): string => {
  if (!Predicate.isString(value) || !value || value.includes('\0')) {
    // oxlint-disable-next-line rules/require-tagged-error -- Public option validation rejects malformed strings with TypeError.
    throw new TypeError(`${name} must be a nonempty NUL-free string`)
  }
  return value
}

const optionalStringOption = (value: string | undefined, name: string): string | undefined =>
  Predicate.isNotNullish(value) ? validateStringOption(value, name) : undefined

const optionalPathOption = (value: string | undefined, name: string): string | undefined =>
  Predicate.isNotNullish(value) ? nodePath.resolve(validateStringOption(value, name)) : undefined

const validateIntRange = (value: number, bounds: { max: number; min: number; name: string }): number => {
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    // oxlint-disable-next-line rules/require-tagged-error -- Public option validation rejects out-of-range integers with TypeError.
    throw new TypeError(`${bounds.name} must be an integer between ${String(bounds.min)} and ${String(bounds.max)}`)
  }
  return value
}

const resolveImageSource = (
  options?: UnkernelHostOptions,
): { distroFile: string | undefined; flakeDir: string | undefined; flakeRef: string | undefined } => {
  const flakeRef = optionalStringOption(options?.flakeRef, 'flakeRef')
  const distroFile = optionalPathOption(options?.distroFile, 'distroFile')
  const flakeDir = optionalPathOption(options?.flakeDir, 'flakeDir')
  const selected = [flakeRef, distroFile, flakeDir].filter((value) => Predicate.isString(value))
  if (selected.length > requestIdStep) {
    // oxlint-disable-next-line rules/require-tagged-error -- Public option validation rejects mutually exclusive image sources with TypeError.
    throw new TypeError('Specify at most one of flakeRef, flakeDir, or distroFile')
  }
  if (!selected.length) {
    return { distroFile: undefined, flakeDir: undefined, flakeRef: defaultFlakeRef }
  }
  return { distroFile, flakeDir, flakeRef }
}

export const normalizeHostOptions = (options?: UnkernelHostOptions): NormalizedHostOptions => {
  const { distroFile, flakeDir, flakeRef } = resolveImageSource(options)
  return {
    cacheDir: optionalPathOption(options?.cacheDir, 'cacheDir'),
    cpus: validateIntRange(options?.cpus ?? defaultCpus, { max: maxCpus, min: minCpus, name: 'cpus' }),
    distroFile,
    flakeAttr: optionalStringOption(options?.flakeAttr, 'flakeAttr') ?? defaultFlakeAttr,
    flakeDir,
    flakeRef,
    homeDir: optionalStringOption(options?.homeDir, 'homeDir') ?? defaultHomeDir,
    hostBinary: optionalStringOption(options?.hostBinary, 'hostBinary') ?? defaultHostBinary,
    memoryMiB: validateIntRange(options?.memoryMiB ?? defaultMemoryMiB, {
      max: maxMemoryMiB,
      min: minMemoryMiB,
      name: 'memoryMiB',
    }),
    offline: options?.offline ?? false,
    poolSize: validateIntRange(options?.poolSize ?? defaultPoolSize, {
      max: maxPoolSize,
      min: minPoolSize,
      name: 'poolSize',
    }),
    unkernelCacheDir: optionalPathOption(options?.unkernelCacheDir, 'unkernelCacheDir'),
    user: optionalStringOption(options?.user, 'user') ?? defaultUser,
  }
}

const buildCommonCliArgs = (options: NormalizedHostOptions): string[] => {
  const args: string[] = [
    '--mem',
    String(options.memoryMiB),
    '--cpus',
    String(options.cpus),
    '--user',
    options.user,
    '--home',
    options.homeDir,
  ]
  if (Predicate.isString(options.flakeRef)) {
    args.push('--flake-ref', options.flakeRef, '--flake-attr', options.flakeAttr)
  }
  if (Predicate.isString(options.flakeDir)) {
    args.push('--flake-dir', options.flakeDir, '--flake-attr', options.flakeAttr)
  }
  if (Predicate.isString(options.distroFile)) {
    args.push('--distro-file', options.distroFile)
  }
  if (Predicate.isString(options.cacheDir)) {
    args.push('--cache-dir', options.cacheDir)
  }
  if (Predicate.isString(options.unkernelCacheDir)) {
    args.push('--unkernel-cache-dir', options.unkernelCacheDir)
  }
  if (options.offline) {
    args.push('--offline')
  }
  return args
}

const parsePreparedImage = (value: unknown): PreparedUnkernelImage => {
  if (!Predicate.isObject(value)) {
    throw new UnkernelError('Invalid prepared image payload from caseyard-unkernel')
  }
  const { erofsHash } = value
  const { snapshotHash } = value
  const { erofsPath } = value
  const { snapshotPath } = value
  const { erofsCacheHit } = value
  const { snapshotCacheHit } = value
  if (
    !Predicate.isString(erofsHash) ||
    !Predicate.isString(snapshotHash) ||
    !Predicate.isString(erofsPath) ||
    !Predicate.isString(snapshotPath) ||
    !Predicate.isBoolean(erofsCacheHit) ||
    !Predicate.isBoolean(snapshotCacheHit)
  ) {
    throw new UnkernelError('Malformed prepared image fields from caseyard-unkernel')
  }
  return { erofsCacheHit, erofsHash, erofsPath, snapshotCacheHit, snapshotHash, snapshotPath }
}

const appendBoundedTail = (current: string, chunk: string): string => {
  const combined = `${current}${chunk}`
  return combined.length > maxStderrChars ? combined.slice(-maxStderrChars) : combined
}

const terminateGracefully = (child: ReturnType<typeof spawn>): void => {
  if (!Predicate.isNullish(child.exitCode) || child.killed) {
    return
  }
  child.kill('SIGTERM')
  const timer = setTimeout(() => {
    if (Predicate.isNullish(child.exitCode) && !child.killed) {
      child.kill('SIGKILL')
    }
  }, prepareKillGraceMs)
  timer.unref()
}

const spawnCollectOutput = async (
  binary: string,
  args: Readonly<string[]>,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; code: number | null }> => {
  const child = spawn(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  const stdoutChunks: string[] = []
  const stderrState = { tail: '' }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    stdoutChunks.push(chunk)
  })
  child.stderr.on('data', (chunk: string) => {
    stderrState.tail = appendBoundedTail(stderrState.tail, chunk)
  })
  const completed = Promise.withResolvers<{ stdout: string; stderr: string; code: number | null }>()
  child.on('error', (error) => {
    completed.reject(error)
  })
  child.on('close', (code) => {
    completed.resolve({ code, stderr: stderrState.tail, stdout: stdoutChunks.join('') })
  })
  if (Predicate.isNullish(signal)) {
    return completed.promise
  }
  try {
    return await untilCancelled(completed.promise, signal)
  } catch (error) {
    terminateGracefully(child)
    throw error
  }
}

export const runPrepareHost = async (
  options: NormalizedHostOptions,
  signal?: AbortSignal,
): Promise<PreparedUnkernelImage> => {
  signal?.throwIfAborted()
  const args = ['prepare', ...buildCommonCliArgs(options)]
  try {
    const { code, stderr, stdout } = await spawnCollectOutput(options.hostBinary, args, signal)
    if (code !== exitCodeOk) {
      throw new UnkernelError(`caseyard-unkernel prepare exited ${String(code)}: ${stderr.trim()}`)
    }
    const line = stdout.trim().split('\n').at(lastLineIndex) ?? ''
    return parsePreparedImage(JSON.parse(line))
  } catch (error) {
    if (signal?.aborted === true) {
      throw signal.reason
    }
    if (error instanceof UnkernelError) {
      throw error
    }
    throw new UnkernelError(`caseyard-unkernel prepare failed: ${String(error)}`, { cause: error })
  }
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void
  reject: (reason: unknown) => void
}

interface ReadyState {
  done: boolean
  resolve: (value: undefined) => void
  reject: (err: unknown) => void
}

const parseJsonLine = (line: string): { ok: true; value: unknown } | { ok: false; error: unknown } => {
  try {
    return { ok: true, value: JSON.parse(line) }
  } catch (error) {
    return { error, ok: false }
  }
}

const liveClients = new Set<UnkernelHostClient>()

export class UnkernelHostClient {
  private child: ReturnType<typeof spawn>
  private pending = new Map<number, PendingRequest>()
  private stderrTail = ''
  private nextId = initialRequestId
  private closed = false

  private constructor(child: ReturnType<typeof spawn>) {
    this.child = child
  }

  private failAll(reason: unknown, readyState: ReadyState): void {
    this.closed = true
    liveClients.delete(this)
    if (!readyState.done) {
      readyState.done = true
      readyState.reject(reason)
    }
    ;[...this.pending.values()].forEach((entry) => {
      entry.reject(reason)
    })
    this.pending.clear()
  }

  private dispatchObject(payload: Record<string, unknown>, readyState: ReadyState): void {
    if (!readyState.done && payload['ready'] === true) {
      readyState.done = true
      readyState.resolve(undefined)
      return
    }
    const { id } = payload
    if (!Predicate.isNumber(id)) {
      return
    }
    const entry = this.pending.get(id)
    if (!entry) {
      return
    }
    this.pending.delete(id)
    entry.resolve(payload)
  }

  private handleLine(line: string, readyState: ReadyState): void {
    const trimmed = line.trim()
    if (!trimmed) {
      return
    }
    const parsed = parseJsonLine(trimmed)
    if (!parsed.ok) {
      this.failAll(new UnkernelError(`Invalid host JSON: ${trimmed}`, { cause: parsed.error }), readyState)
      this.kill()
      return
    }
    if (!Predicate.isObject(parsed.value)) {
      this.failAll(new UnkernelError(`Invalid host message: ${trimmed}`), readyState)
      this.kill()
      return
    }
    this.dispatchObject(parsed.value, readyState)
  }

  public static async start(options: NormalizedHostOptions): Promise<UnkernelHostClient> {
    const args = ['serve', ...buildCommonCliArgs(options), '--pool-size', String(options.poolSize)]
    const child = spawn(options.hostBinary, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const client = new UnkernelHostClient(child)
    liveClients.add(client)
    const ready = Promise.withResolvers<undefined>()
    const readyState: ReadyState = { done: false, reject: ready.reject, resolve: ready.resolve }

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      client.stderrTail = appendBoundedTail(client.stderrTail, chunk)
    })

    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      client.handleLine(line, readyState)
    })

    child.on('error', (error) => {
      client.failAll(new UnkernelError(`caseyard-unkernel host error: ${error.message}`, { cause: error }), readyState)
    })
    child.on('exit', (code, exitSignal) => {
      const stderr = client.stderrTail.trim()
      const detail = stderr ? `: ${stderr}` : ''
      client.failAll(
        new UnkernelError(
          `caseyard-unkernel host exited (code=${String(code)}, signal=${String(exitSignal)})${detail}`,
        ),
        readyState,
      )
    })

    await ready.promise
    return client
  }

  public isAlive(): boolean {
    return !this.closed && Predicate.isNullish(this.child.exitCode) && !this.child.killed
  }

  private async request(payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    signal.throwIfAborted()
    if (!this.isAlive() || Predicate.isNullish(this.child.stdin)) {
      throw new UnkernelError('caseyard-unkernel host is not running')
    }
    const id = this.nextId
    this.nextId += requestIdStep
    const deferred = Promise.withResolvers<Record<string, unknown>>()
    this.pending.set(id, deferred)
    const line = `${JSON.stringify({ ...payload, id })}\n`
    const written = this.child.stdin.write(line)
    if (!written) {
      // Backpressure is handled by Node's internal stream buffer.
    }
    try {
      const response = await untilCancelled(deferred.promise, signal)
      if (response['ok'] !== true) {
        const message = Predicate.isString(response['error']) ? response['error'] : 'Host request failed'
        throw new UnkernelError(message)
      }
      return response
    } catch (error) {
      this.pending.delete(id)
      throw error
    }
  }

  public async open(signal: AbortSignal): Promise<{ vmId: string; restoreMs: number }> {
    const response = await this.request({ op: 'open' }, signal)
    const { vmId } = response
    const { restoreMs } = response
    if (!Predicate.isString(vmId) || !Predicate.isNumber(restoreMs)) {
      throw new UnkernelError('Invalid open response from caseyard-unkernel')
    }
    return { restoreMs, vmId }
  }

  public async exec(
    vmId: string,
    params: {
      args: Readonly<string[]>
      cwd?: string
      user?: string
      env?: Record<string, string>
      stdin?: Uint8Array
      timeoutMs?: number
    },
    signal: AbortSignal,
  ): Promise<HostExecResult> {
    const response = await this.request(
      {
        args: [...params.args],
        ...(Predicate.isString(params.cwd) ? { cwd: params.cwd } : undefined),
        ...(Predicate.isNotNullish(params.env) ? { env: params.env } : undefined),
        op: 'exec',
        ...(Predicate.isNotNullish(params.stdin)
          ? { stdinBase64: Buffer.from(params.stdin).toString('base64') }
          : undefined),
        ...(Predicate.isNumber(params.timeoutMs) ? { timeoutMs: params.timeoutMs } : undefined),
        ...(Predicate.isString(params.user) ? { user: params.user } : undefined),
        vmId,
      },
      signal,
    )
    const { stdoutBase64 } = response
    const { stderrBase64 } = response
    if (!Predicate.isString(stdoutBase64) || !Predicate.isString(stderrBase64)) {
      throw new UnkernelError('Invalid exec response from caseyard-unkernel')
    }
    const exitCode = Predicate.isNumber(response['exitCode']) ? response['exitCode'] : undefined
    const guestSignal = Predicate.isNumber(response['signal']) ? response['signal'] : undefined
    return {
      exitCode,
      signal: guestSignal,
      stderr: Buffer.from(stderrBase64, 'base64'),
      stdout: Buffer.from(stdoutBase64, 'base64'),
    }
  }

  public async closeVm(vmId: string, signal: AbortSignal): Promise<void> {
    if (!this.isAlive()) {
      return
    }
    await this.request({ op: 'close', vmId }, signal)
  }

  public async shutdown(): Promise<void> {
    if (!this.isAlive()) {
      return
    }
    try {
      await this.request({ op: 'shutdown' }, AbortSignal.timeout(shutdownTimeoutMs))
    } catch {
      this.kill()
    }
  }

  public kill(): void {
    this.closed = true
    liveClients.delete(this)
    if (Predicate.isNullish(this.child.exitCode) && !this.child.killed) {
      this.child.kill('SIGKILL')
    }
  }
}

const hostPool = new Map<string, Promise<UnkernelHostClient>>()
const exitHookState = { registered: false }

const registerExitHook = (): void => {
  if (exitHookState.registered) {
    return
  }
  exitHookState.registered = true
  process.once('exit', () => {
    ;[...liveClients].forEach((client) => {
      client.kill()
    })
    hostPool.clear()
  })
}

const deleteIfSame = (key: string, pending: Promise<UnkernelHostClient>): void => {
  if (hostPool.get(key) === pending) {
    hostPool.delete(key)
  }
}

const startPooledHost = async (key: string, options: NormalizedHostOptions): Promise<UnkernelHostClient> => {
  const starting = UnkernelHostClient.start(options)
  hostPool.set(key, starting)
  return starting
}

export const acquireHostClient = async (
  options: NormalizedHostOptions,
  signal: AbortSignal,
): Promise<UnkernelHostClient> => {
  registerExitHook()
  signal.throwIfAborted()
  const key = JSON.stringify(options)
  const existing = hostPool.get(key)
  const pending = existing ?? startPooledHost(key, options)
  try {
    const client = await untilCancelled(pending, signal)
    if (client.isAlive()) {
      return client
    }
    deleteIfSame(key, pending)
    const restarted = startPooledHost(key, options)
    return await untilCancelled(restarted, signal)
  } catch (error) {
    if (!signal.aborted) {
      deleteIfSame(key, pending)
    }
    throw error
  }
}

export const closeAllHostClients = async (): Promise<void> => {
  const entries = [...hostPool.values()]
  hostPool.clear()
  await Promise.all(
    entries.map(async (pending) => {
      try {
        const client = await pending
        await client.shutdown()
      } catch {
        // Ignore startup failures during global teardown.
      }
    }),
  )
}
