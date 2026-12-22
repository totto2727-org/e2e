import { Effect, Option, Predicate, String } from 'effect'

import { UnkernelError } from './errors/unkernel-error.ts'

const blockSize = 512
const nameMaxBytes = 100
const modeOffset = 100
const modeWidth = 8
const uidOffset = 108
const gidOffset = 116
const idWidth = 8
const sizeOffset = 124
const sizeWidth = 12
const mtimeOffset = 136
const mtimeWidth = 12
const checksumOffset = 148
const checksumEnd = 156
const checksumWidth = 6
const checksumNulOffset = 154
const checksumSpaceOffset = 155
const typeFlagOffset = 156
const ustarMagicOffset = 257
const ustarMagicWidth = 6
const ustarVersionOffset = 263
const ustarVersionWidth = 2
const endOfArchiveBlocks = 2
const octalRadix = 8
const byteMask = 0x80
const byteBase = 256
const asciiSpace = 32
const asciiZero = 48
const asciiPaxExtended = 120
const asciiPaxGlobal = 103
const asciiGnuLongName = 76
const paxMode = 0o644
const paxSizePrefix = 'size='
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const writeAscii = (target: Uint8Array, range: { length: number; offset: number }, value: string): void => {
  const encoded = textEncoder.encode(value)
  target.set(encoded.subarray(0, range.length), range.offset)
}

const writeOctal = (target: Uint8Array, range: { length: number; offset: number }, value: number): void => {
  const digitsWidth = range.length - 1
  const digits = value.toString(octalRadix).padStart(digitsWidth, '0')
  writeAscii(target, { length: digitsWidth, offset: range.offset }, digits)
  target[range.offset + digitsWidth] = 0
}

const checksumBlock = (header: Uint8Array): number =>
  header.reduce((sum, byte, index) => sum + (index >= checksumOffset && index < checksumEnd ? asciiSpace : byte), 0)

const buildHeader = (spec: { mode: number; name: string; size: number; typeFlag: string }): Uint8Array => {
  const header = new Uint8Array(blockSize)
  writeAscii(header, { length: nameMaxBytes, offset: 0 }, spec.name)
  writeOctal(header, { length: modeWidth, offset: modeOffset }, spec.mode)
  writeOctal(header, { length: idWidth, offset: uidOffset }, 0)
  writeOctal(header, { length: idWidth, offset: gidOffset }, 0)
  writeOctal(header, { length: sizeWidth, offset: sizeOffset }, spec.size)
  writeOctal(header, { length: mtimeWidth, offset: mtimeOffset }, 0)
  header.fill(asciiSpace, checksumOffset, checksumEnd)
  header[typeFlagOffset] = spec.typeFlag.codePointAt(0) ?? asciiZero
  writeAscii(header, { length: ustarMagicWidth, offset: ustarMagicOffset }, 'ustar\0')
  writeAscii(header, { length: ustarVersionWidth, offset: ustarVersionOffset }, '00')
  const checksumText = checksumBlock(header).toString(octalRadix).padStart(checksumWidth, '0')
  writeAscii(header, { length: checksumWidth, offset: checksumOffset }, checksumText)
  header[checksumNulOffset] = 0
  header[checksumSpaceOffset] = asciiSpace
  return header
}

const padToBlock = (bytes: Uint8Array): Uint8Array => {
  const remainder = bytes.byteLength % blockSize
  if (remainder === 0) {
    return bytes
  }
  const padded = new Uint8Array(bytes.byteLength + (blockSize - remainder))
  padded.set(bytes)
  return padded
}

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((acc, part) => acc + part.byteLength, 0)
  const output = new Uint8Array(total)
  const writePart = (index: number, offset: number): void => {
    const part = parts[index]
    if (Predicate.isNullish(part)) {
      return
    }
    output.set(part, offset)
    writePart(index + 1, offset + part.byteLength)
  }
  writePart(0, 0)
  return output
}

const computePaxRecordLength = (bodyLength: number, estimate: number): number => {
  const next = bodyLength + `${estimate}`.length
  return next === estimate ? estimate : computePaxRecordLength(bodyLength, next)
}

const encodePaxRecord = (key: string, value: string): Uint8Array => {
  const body = ` ${key}=${value}\n`
  const bodyLength = textEncoder.encode(body).byteLength
  const total = computePaxRecordLength(bodyLength, bodyLength + `${bodyLength}`.length)
  return textEncoder.encode(`${total}${body}`)
}

export const encodeSingleFileTar = (name: string, bytes: Uint8Array, mode: number): Uint8Array => {
  const nameBytes = textEncoder.encode(name)
  const paxParts =
    nameBytes.byteLength > nameMaxBytes
      ? (() => {
          const paxData = encodePaxRecord('path', name)
          return [
            buildHeader({ mode: paxMode, name: 'PaxHeaders.0/file', size: paxData.byteLength, typeFlag: 'x' }),
            padToBlock(paxData),
          ]
        })()
      : []
  const headerName = nameBytes.byteLength > nameMaxBytes ? name.slice(0, nameMaxBytes) : name
  const fileHeader = buildHeader({ mode, name: headerName, size: bytes.byteLength, typeFlag: '0' })
  return concatBytes([...paxParts, fileHeader, padToBlock(bytes), new Uint8Array(blockSize * endOfArchiveBlocks)])
}

const isZeroBlock = (block: Uint8Array): boolean => block.every((byte) => byte === 0)

const parseOctal = (slice: Uint8Array): number | undefined => {
  const raw = textDecoder.decode(slice).replaceAll('\0', '').trim()
  if (!raw) {
    return 0
  }
  return /^[0-7]+$/u.test(raw) ? Number.parseInt(raw, octalRadix) : undefined
}

const parseHeaderSize = (header: Uint8Array): number | undefined => {
  const first = header[sizeOffset] ?? 0
  if (first >= byteMask) {
    const size = header.subarray(sizeOffset + 1, sizeOffset + sizeWidth).reduce((acc, byte) => acc * byteBase + byte, 0)
    return Number.isSafeInteger(size) ? size : undefined
  }
  return parseOctal(header.subarray(sizeOffset, sizeOffset + sizeWidth))
}

const parsePaxSize = (payload: Uint8Array): number | undefined => {
  const match = textDecoder
    .decode(payload)
    .split('\n')
    .map((line) =>
      Option.match(String.indexOf(' ')(line), {
        onNone: () => '',
        onSome: (space) => line.slice(space + 1),
      }),
    )
    .find((entry) => entry.startsWith(paxSizePrefix))
  if (Predicate.isNullish(match)) {
    return undefined
  }
  const parsed = Number(match.slice(paxSizePrefix.length))
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

interface TarScanState {
  files: Uint8Array[]
  offset: number
  paxSizeOverride: number | undefined
}

interface ParsedTarEntry {
  nextOffset: number
  payload: Uint8Array
  typeFlag: number
}

const parseTarEntry = (
  archive: Uint8Array,
  input: { header: Uint8Array; paxSizeOverride: number | undefined; payloadOffset: number },
): ParsedTarEntry | undefined => {
  const { header, paxSizeOverride, payloadOffset } = input
  const expectedChecksum = parseOctal(header.subarray(checksumOffset, checksumEnd))
  const headerSize = parseHeaderSize(header)
  if (
    Predicate.isNullish(expectedChecksum) ||
    expectedChecksum !== checksumBlock(header) ||
    Predicate.isNullish(headerSize)
  ) {
    return undefined
  }
  const size = paxSizeOverride ?? headerSize
  const nextOffset = payloadOffset + Math.ceil(size / blockSize) * blockSize
  if (nextOffset > archive.byteLength) {
    return undefined
  }
  return {
    nextOffset,
    payload: archive.subarray(payloadOffset, payloadOffset + size),
    typeFlag: header[typeFlagOffset] ?? 0,
  }
}

const scanTarEntries = (
  archive: Uint8Array,
  state: TarScanState,
  invalidMessage: string,
): Effect.Effect<Uint8Array[], UnkernelError> => {
  if (state.offset + blockSize > archive.byteLength) {
    return Effect.succeed(state.files)
  }
  const header = archive.subarray(state.offset, state.offset + blockSize)
  if (isZeroBlock(header)) {
    return Effect.succeed(state.files)
  }
  const entry = parseTarEntry(archive, {
    header,
    paxSizeOverride: state.paxSizeOverride,
    payloadOffset: state.offset + blockSize,
  })
  if (Predicate.isNullish(entry)) {
    return Effect.fail(new UnkernelError({ message: invalidMessage }))
  }
  if (entry.typeFlag === asciiPaxExtended || entry.typeFlag === asciiPaxGlobal) {
    return scanTarEntries(
      archive,
      { files: state.files, offset: entry.nextOffset, paxSizeOverride: parsePaxSize(entry.payload) },
      invalidMessage,
    )
  }
  if (entry.typeFlag === asciiGnuLongName) {
    return scanTarEntries(
      archive,
      { files: state.files, offset: entry.nextOffset, paxSizeOverride: undefined },
      invalidMessage,
    )
  }
  if (entry.typeFlag !== asciiZero && entry.typeFlag !== 0) {
    return Effect.fail(new UnkernelError({ message: invalidMessage }))
  }
  return scanTarEntries(
    archive,
    { files: [...state.files, new Uint8Array(entry.payload)], offset: entry.nextOffset, paxSizeOverride: undefined },
    invalidMessage,
  )
}

export const decodeSingleFileTar = (
  archive: Uint8Array,
  invalidMessage = 'Expected one regular file in guest archive',
): Effect.Effect<Uint8Array, UnkernelError> =>
  Effect.gen(function* () {
    if (archive.byteLength < blockSize || archive.byteLength % blockSize !== 0) {
      return yield* new UnkernelError({ message: invalidMessage })
    }
    const files = yield* scanTarEntries(archive, { files: [], offset: 0, paxSizeOverride: undefined }, invalidMessage)
    const [file] = files
    if (files.length !== 1 || Predicate.isNullish(file)) {
      return yield* new UnkernelError({ message: invalidMessage })
    }
    return file
  })
