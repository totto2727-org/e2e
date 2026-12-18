import { Effect, Predicate } from 'effect'

import { UnkernelError } from './errors/unkernel-error.ts'

const blockSize = 512
const nameOffset = 0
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
const expectedFileCount = 1
const singleByteOffset = 1
const octalRadix = 8
const byteMask = 0x80
const byteBase = 256
const asciiSpace = 32
const asciiZero = 48
const asciiNul = 0
const asciiPaxExtended = 120
const asciiPaxGlobal = 103
const asciiGnuLongName = 76
const paxMode = 0o644
const paxSizePrefix = 'size='
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const writeAscii = (target: Uint8Array, range: { length: number; offset: number }, value: string): void => {
  const encoded = textEncoder.encode(value)
  target.set(encoded.subarray(nameOffset, range.length), range.offset)
}

const writeOctal = (target: Uint8Array, range: { length: number; offset: number }, value: number): void => {
  const digitsWidth = range.length - singleByteOffset
  const digits = value.toString(octalRadix).padStart(digitsWidth, '0')
  writeAscii(target, { length: digitsWidth, offset: range.offset }, digits)
  target[range.offset + digitsWidth] = asciiNul
}

const checksumBlock = (header: Uint8Array): number =>
  header.reduce(
    (sum, byte, index) => sum + (index >= checksumOffset && index < checksumEnd ? asciiSpace : byte),
    asciiNul,
  )

const buildHeader = (spec: { mode: number; name: string; size: number; typeFlag: string }): Uint8Array => {
  const header = new Uint8Array(blockSize)
  writeAscii(header, { length: nameMaxBytes, offset: nameOffset }, spec.name)
  writeOctal(header, { length: modeWidth, offset: modeOffset }, spec.mode)
  writeOctal(header, { length: idWidth, offset: uidOffset }, asciiNul)
  writeOctal(header, { length: idWidth, offset: gidOffset }, asciiNul)
  writeOctal(header, { length: sizeWidth, offset: sizeOffset }, spec.size)
  writeOctal(header, { length: mtimeWidth, offset: mtimeOffset }, asciiNul)
  header.fill(asciiSpace, checksumOffset, checksumEnd)
  header[typeFlagOffset] = spec.typeFlag.codePointAt(nameOffset) ?? asciiZero
  writeAscii(header, { length: ustarMagicWidth, offset: ustarMagicOffset }, 'ustar\0')
  writeAscii(header, { length: ustarVersionWidth, offset: ustarVersionOffset }, '00')
  const checksumText = checksumBlock(header).toString(octalRadix).padStart(checksumWidth, '0')
  writeAscii(header, { length: checksumWidth, offset: checksumOffset }, checksumText)
  header[checksumNulOffset] = asciiNul
  header[checksumSpaceOffset] = asciiSpace
  return header
}

const padToBlock = (bytes: Uint8Array): Uint8Array => {
  const remainder = bytes.byteLength % blockSize
  if (remainder === asciiNul) {
    return bytes
  }
  const padded = new Uint8Array(bytes.byteLength + (blockSize - remainder))
  padded.set(bytes)
  return padded
}

const concatBytes = (parts: Readonly<Uint8Array[]>): Uint8Array => {
  const total = parts.reduce((acc, part) => acc + part.byteLength, asciiNul)
  const output = new Uint8Array(total)
  const writePart = (index: number, offset: number): void => {
    const part = parts[index]
    if (Predicate.isNullish(part)) {
      return
    }
    output.set(part, offset)
    writePart(index + singleByteOffset, offset + part.byteLength)
  }
  writePart(nameOffset, nameOffset)
  return output
}

const computePaxRecordLength = (bodyLength: number, estimate: number): number => {
  const next = bodyLength + String(estimate).length
  return next === estimate ? estimate : computePaxRecordLength(bodyLength, next)
}

const encodePaxRecord = (key: string, value: string): Uint8Array => {
  const body = ` ${key}=${value}\n`
  const bodyLength = textEncoder.encode(body).byteLength
  const total = computePaxRecordLength(bodyLength, bodyLength + String(bodyLength).length)
  return textEncoder.encode(`${String(total)}${body}`)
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
  const headerName = nameBytes.byteLength > nameMaxBytes ? name.slice(nameOffset, nameMaxBytes) : name
  const fileHeader = buildHeader({ mode, name: headerName, size: bytes.byteLength, typeFlag: '0' })
  return concatBytes([...paxParts, fileHeader, padToBlock(bytes), new Uint8Array(blockSize * endOfArchiveBlocks)])
}

const isZeroBlock = (block: Uint8Array): boolean => block.every((byte) => byte === asciiNul)

const parseOctal = (slice: Uint8Array): number | undefined => {
  const raw = textDecoder.decode(slice).replaceAll('\0', '').trim()
  if (!raw) {
    return asciiNul
  }
  return /^[0-7]+$/u.test(raw) ? Number.parseInt(raw, octalRadix) : undefined
}

const parseHeaderSize = (header: Uint8Array): number | undefined => {
  const first = header[sizeOffset] ?? asciiNul
  if (first >= byteMask) {
    const size = header
      .subarray(sizeOffset + singleByteOffset, sizeOffset + sizeWidth)
      .reduce((acc, byte) => acc * byteBase + byte, asciiNul)
    return Number.isSafeInteger(size) ? size : undefined
  }
  return parseOctal(header.subarray(sizeOffset, sizeOffset + sizeWidth))
}

const parsePaxSize = (payload: Uint8Array): number | undefined => {
  const match = textDecoder
    .decode(payload)
    .split('\n')
    .map((line) => {
      const space = line.indexOf(' ')
      return space >= asciiNul ? line.slice(space + singleByteOffset) : ''
    })
    .find((entry) => entry.startsWith(paxSizePrefix))
  if (Predicate.isNullish(match)) {
    return undefined
  }
  const parsed = Number(match.slice(paxSizePrefix.length))
  return Number.isSafeInteger(parsed) && parsed >= asciiNul ? parsed : undefined
}

interface TarScanState {
  files: Readonly<Uint8Array[]>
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
    typeFlag: header[typeFlagOffset] ?? asciiNul,
  }
}

const scanTarEntries = (
  archive: Uint8Array,
  state: TarScanState,
  invalidMessage: string,
): Effect.Effect<Readonly<Uint8Array[]>, UnkernelError> => {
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
  if (entry.typeFlag !== asciiZero && entry.typeFlag !== asciiNul) {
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
    if (archive.byteLength < blockSize || archive.byteLength % blockSize !== asciiNul) {
      return yield* new UnkernelError({ message: invalidMessage })
    }
    const files = yield* scanTarEntries(
      archive,
      { files: [], offset: nameOffset, paxSizeOverride: undefined },
      invalidMessage,
    )
    const [file] = files
    if (files.length !== expectedFileCount || Predicate.isNullish(file)) {
      return yield* new UnkernelError({ message: invalidMessage })
    }
    return file
  })
