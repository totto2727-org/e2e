import { pipeline } from 'node:stream/promises'

import tar from 'tar-stream'

export async function readFileArchive(
  archive: NodeJS.ReadableStream,
  signal: AbortSignal,
  ArchiveError: new (message: string) => Error = Error,
  invalidArchive = 'Expected one regular file in guest archive',
): Promise<Buffer> {
  const extract = tar.extract()
  const files: Buffer[] = []
  let invalid = false
  extract.on('entry', (header, stream, next) => {
    if (header.type !== 'file') invalid = true
    const chunks: Buffer[] = []
    stream.on('data', (chunk: unknown) => {
      if (!(chunk instanceof Uint8Array)) {
        extract.destroy(new ArchiveError('Expected archive byte stream'))
        return
      }
      chunks.push(Buffer.from(chunk))
    })
    stream.on('error', (error: Error) => extract.destroy(error))
    stream.on('end', () => {
      files.push(Buffer.concat(chunks))
      next()
    })
  })
  try {
    await pipeline(archive, extract, { signal })
    if (invalid || files.length !== 1) throw new ArchiveError(invalidArchive)
    return files[0]!
  } catch (cause) {
    throw signal.aborted ? signal.reason : cause
  }
}
