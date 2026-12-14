#!/usr/bin/env node
// oxlint-disable-next-line rules/no-node-imports -- Mock host reads NDJSON requests from stdin.
import { createInterface } from 'node:readline'

import { Predicate } from 'effect'

const argvOffset = 2
const notFoundIndex = -1
const nextArgOffset = 1
const slowDelayMs = 150
const immediateDelayMs = 0
const exitCodeOk = 0
const exitCodeCrash = 42
const hashLength = 64
const killSignal = 9
const initialVm = 1
const vmStep = 1

const args = process.argv.slice(argvOffset)
const attrIndex = args.indexOf('--flake-attr')
const mode = attrIndex > notFoundIndex ? (args[attrIndex + nextArgOffset] ?? 'ok') : 'ok'

const writeLine = (payload: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const sendReady = (): void => {
  writeLine({
    defaultHome: '/home/user',
    defaultUser: 'user',
    prepared: {
      erofsCacheHit: true,
      erofsHash: '0'.repeat(hashLength),
      erofsPath: '/tmp/mock.erofs',
      snapshotCacheHit: true,
      snapshotHash: '1'.repeat(hashLength),
      snapshotPath: '/tmp/mock.ukram',
    },
    ready: true,
  })
}

setTimeout(sendReady, mode === 'slow-ready' ? slowDelayMs : immediateDelayMs)

const state = { nextVm: initialVm }

const handleExec = (id: number): void => {
  if (mode === 'corrupt-json') {
    process.stdout.write('NOT_JSON_LINE\n')
    return
  }
  if (mode === 'crash-exec') {
    process.stderr.write('simulated daemon crash\n')
    // oxlint-disable-next-line node/no-process-exit -- Mock host intentionally simulates abnormal daemon exit.
    process.exit(exitCodeCrash)
  }
  if (mode === 'signal-exec') {
    writeLine({
      id,
      ok: true,
      signal: killSignal,
      stderrBase64: Buffer.from('partial err').toString('base64'),
      stdoutBase64: Buffer.from('partial out').toString('base64'),
    })
    return
  }
  const stdoutText = mode === 'bad-archive' ? 'not a valid tar archive' : 'ok\n'
  writeLine({
    exitCode: exitCodeOk,
    id,
    ok: true,
    stderrBase64: '',
    stdoutBase64: Buffer.from(stdoutText).toString('base64'),
  })
}

const handleRequest = (req: Record<string, unknown>): void => {
  const { id } = req
  const { op } = req
  if (!Predicate.isNumber(id) || !Predicate.isString(op)) {
    return
  }
  if (op === 'shutdown') {
    writeLine({ id, ok: true })
    // oxlint-disable-next-line node/no-process-exit -- Mock host exits cleanly upon shutdown command.
    process.exit(exitCodeOk)
  }
  if (op === 'open') {
    const vmId = `vm-${String(state.nextVm)}`
    state.nextVm += vmStep
    writeLine({ id, ok: true, restoreMs: vmStep, vmId })
    return
  }
  if (op === 'close') {
    writeLine(mode === 'fail-close' ? { error: 'close failed', id, ok: false } : { id, ok: true })
    return
  }
  if (op === 'exec') {
    handleExec(id)
  }
}

const lines = createInterface({ input: process.stdin })
lines.on('line', (raw) => {
  const parsed: unknown = JSON.parse(raw)
  if (Predicate.isObject(parsed)) {
    handleRequest(parsed)
  }
})
