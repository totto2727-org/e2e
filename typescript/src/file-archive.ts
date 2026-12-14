// oxlint-disable-next-line rules/no-node-imports -- The abortable pipeline connects archive streams to tar-stream and forwards native stream errors.
import { pipeline } from 'node:stream/promises'

import { Predicate } from 'effect'
import tar from 'tar-stream'

const expectedArchiveFileCount = 1

const observeArchiveEntries = (
  extract: ReturnType<typeof tar.extract>,
  makeError: (message: string) => Error,
): { files: Buffer[]; invalid: boolean } => {
  const observation: { files: Buffer[]; invalid: boolean } = { files: [], invalid: false }
  extract.on('entry', (header, stream, next) => {
    if (header.type !== 'file') {
      observation.invalid = true
    }
    const chunks: Buffer[] = []
    stream.on('data', (chunk: unknown) => {
      if (!(chunk instanceof Uint8Array)) {
        extract.destroy(makeError('Expected archive byte stream'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    stream.on('error', (error: Error) => {
      extract.destroy(error)
    })
    stream.on('end', () => {
      observation.files.push(Buffer.concat(chunks))
      next()
    })
  })
  return observation
}

export const readArchiveFile = async (
  archive: NodeJS.ReadableStream,
  signal: AbortSignal,
  options: { makeError: (message: string) => Error; invalidMessage: string },
): Promise<Buffer> => {
  const { makeError, invalidMessage } = options
  const extract = tar.extract()
  const observation = observeArchiveEntries(extract, makeError)
  try {
    await pipeline(archive, extract, { signal })
    const [file] = observation.files
    if (observation.invalid || observation.files.length !== expectedArchiveFileCount || Predicate.isNullish(file)) {
      throw makeError(invalidMessage)
    }
    return file
  } catch (error) {
    signal.throwIfAborted()
    throw error
  }
}
