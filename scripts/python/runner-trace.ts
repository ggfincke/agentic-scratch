// scripts/python/runner-trace.ts
// streamed tape trace files: a header line, row lines & an end line in exact json, plus a lazy reader for replay

import { createHash, type Hash } from 'node:crypto'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'

import {
  exactJson,
  parseExactJson,
  type TapeRowV1,
  type TapeTraceEndV2,
  type TapeTraceHeaderV2,
} from '@scratch-agent/runner'

import { MAX_SPOOL_BYTES, RunnerError } from './runner-wire.js'

// * one trace line (the header & end carry the whole tape) is at most as large as a spooled message
export const MAX_TRACE_LINE_BYTES = MAX_SPOOL_BYTES
const CHUNK_BYTES = 1 << 20
const NEWLINE = 0x0a

// a fatal decoder, so a line that is not utf-8 is refused instead of read w/ replacement characters
const utf8 = new TextDecoder('utf-8', { fatal: true })
function decodeLine(bytes: Uint8Array, path: string): string
{
  try
  {
    return utf8.decode(bytes)
  }
  catch
  {
    throw new RunnerError(
      'bad_trace',
      `Trace ${path} holds a line that is not UTF-8`
    )
  }
}

// * traceSha256 hashes the exact json of the initial state, then each row, one per line, so a long trace hashes
//   while it streams & two traces of the same run share it whatever else their headers hold
export class TraceDigest
{
  private readonly hash: Hash = createHash('sha256')
  rows = 0
  lastTick = 0

  constructor(initial: TapeTraceHeaderV2['initial'])
  {
    this.hash.update(exactJson(initial) + '\n')
  }

  row(row: TapeRowV1): void
  {
    this.hash.update(exactJson(row) + '\n')
    this.rows++
    this.lastTick = row.t
  }

  digest(): string
  {
    return this.hash.copy().digest('hex')
  }
}

// appends a trace's lines as a run hands rows over, so a long run never holds its whole trace
export class TraceWriter
{
  // sha-256 of every byte written, which names a finished file in the runner's recording registry
  private readonly content: Hash = createHash('sha256')
  private begun = false
  private closed = false

  private constructor(
    readonly path: string,
    private readonly file: FileHandle
  )
  {}

  // * creates the file exclusively before a run starts, so an existing file (an archive, a source trace or any
  //   link to one) is refused untouched
  static async reserve(path: string): Promise<TraceWriter>
  {
    const file = await open(path, 'wx', 0o644).catch(
      (error: NodeJS.ErrnoException) =>
      {
        if (error.code === 'EEXIST')
          throw new RunnerError(
            'output_exists',
            `Trace output ${path} already exists; name a new file`
          )
        throw error
      }
    )
    return new TraceWriter(path, file)
  }

  // writes every byte, looping over short writes
  private async write(text: string): Promise<void>
  {
    const bytes = Buffer.from(text, 'utf8')
    let written = 0
    while (written < bytes.length)
    {
      const { bytesWritten } = await this.file.write(
        bytes,
        written,
        bytes.length - written
      )
      if (!bytesWritten)
        throw new Error(`Trace ${this.path} stopped accepting bytes`)
      written += bytesWritten
    }
    this.content.update(bytes)
  }

  private async line(value: unknown): Promise<void>
  {
    const text = exactJson(value) + '\n'
    if (Buffer.byteLength(text) > MAX_TRACE_LINE_BYTES)
      throw new RunnerError(
        'too_large',
        `A trace line is at most ${MAX_TRACE_LINE_BYTES} bytes`
      )
    await this.write(text)
  }

  async begin(header: TapeTraceHeaderV2): Promise<void>
  {
    await this.line(header)
    this.begun = true
  }

  async rows(rows: readonly TapeRowV1[]): Promise<void>
  {
    if (!rows.length) return
    await this.write(rows.map((row) => exactJson(row) + '\n').join(''))
  }

  // writes the end line, closes the file & returns its content sha-256
  async end(record: TapeTraceEndV2): Promise<string>
  {
    await this.line(record)
    this.closed = true
    await this.file.close()
    return this.content.digest('hex')
  }

  // closes the file; one still w/o its header was only reserved by this run, so it is removed
  async abandon(): Promise<void>
  {
    if (this.closed) return
    this.closed = true
    if (!this.begun)
    {
      // keep the descriptor open until cleanup so a replacement can't reuse this inode
      const owned = await this.file.stat({ bigint: true }).catch(() => null)
      const entry = await lstat(this.path, { bigint: true }).catch(() => null)
      if (owned && entry && owned.dev === entry.dev && owned.ino === entry.ino)
        await unlink(this.path).catch(() =>
        {})
    }
    await this.file.close().catch(() =>
    {})
  }
}

// reads exactly length bytes at position, refusing a file that shrank under the read
async function readAt(
  file: FileHandle,
  path: string,
  position: number,
  length: number
): Promise<Buffer>
{
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length)
  {
    const { bytesRead } = await file.read(
      buffer,
      filled,
      length - filled,
      position + filled
    )
    if (!bytesRead)
      throw new RunnerError(
        'bad_trace',
        `Trace ${path} changed while it was read`
      )
    filled += bytesRead
  }
  return buffer
}

// the byte offset the trace's last line starts at; every line ends in one newline, the last one included
async function lastLineStart(
  file: FileHandle,
  path: string,
  size: number
): Promise<number>
{
  if (size === 0 || (await readAt(file, path, size - 1, 1))[0] !== NEWLINE)
  {
    throw new RunnerError(
      'bad_trace',
      `Trace ${path} has no end line; its run did not finish`
    )
  }
  let end = size - 1
  while (end > 0)
  {
    const length = Math.min(CHUNK_BYTES, end)
    const chunk = await readAt(file, path, end - length, length)
    const at = chunk.lastIndexOf(NEWLINE)
    if (at >= 0) return end - length + at + 1
    end -= length
    if (size - 1 - end > MAX_TRACE_LINE_BYTES) break
  }
  if (end === 0) return 0
  throw new RunnerError(
    'too_large',
    `Trace ${path} ends in a line past ${MAX_TRACE_LINE_BYTES} bytes`
  )
}

// complete lines from start up to limit, each decoded once & bounded
async function* lines(
  file: FileHandle,
  path: string,
  start: number,
  limit: number
): AsyncGenerator<string>
{
  let parts: Buffer[] = []
  let size = 0
  let position = start
  while (position < limit)
  {
    const chunk = await readAt(
      file,
      path,
      position,
      Math.min(CHUNK_BYTES, limit - position)
    )
    position += chunk.length
    let from = 0
    while (from < chunk.length)
    {
      const at = chunk.indexOf(NEWLINE, from)
      const piece = chunk.subarray(from, at < 0 ? chunk.length : at)
      size += piece.length
      if (size > MAX_TRACE_LINE_BYTES)
        throw new RunnerError(
          'too_large',
          `Trace ${path} holds a line past ${MAX_TRACE_LINE_BYTES} bytes`
        )
      parts.push(piece)
      if (at < 0) break
      yield decodeLine(Buffer.concat(parts, size), path)
      parts = []
      size = 0
      from = at + 1
    }
  }
  if (size)
    throw new RunnerError('bad_trace', `Trace ${path} ends inside a line`)
}

function parseLine(text: string, path: string): unknown
{
  try
  {
    return parseExactJson(text)
  }
  catch
  {
    throw new RunnerError(
      'bad_trace',
      `Trace ${path} holds a line that is not JSON`
    )
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export interface TraceReader
{
  header: TapeTraceHeaderV2
  end: TapeTraceEndV2
  // the rows in order, read lazily from the one handle the header & end came from
  rows: AsyncIterator<TapeRowV1>
  // sha-256 of the file's bytes, read in one bounded pass
  contentSha256(): Promise<string>
  close(): Promise<void>
}

// opens a finished version 2 trace; a version 1 trace has no runtime identity, so it cannot replay exactly
export async function openTrace(path: string): Promise<TraceReader>
{
  const file = await open(path, 'r')
  try
  {
    const { size } = await file.stat()
    const endAt = await lastLineStart(file, path, size)
    const endLines = lines(file, path, endAt, size)
    const end = parseLine((await endLines.next()).value ?? '', path)
    if (!isObject(end) || end.kind !== 'end')
      throw new RunnerError(
        'bad_trace',
        `Trace ${path} has no end line; its run did not finish`
      )
    const body = lines(file, path, 0, endAt)
    const first = await body.next()
    const header = first.done ? null : parseLine(first.value, path)
    if (!isObject(header) || header.kind !== 'header')
      throw new RunnerError(
        'bad_trace',
        `Trace ${path} does not start with a header`
      )
    if (header.version !== 2)
    {
      throw new RunnerError(
        'trace_version',
        `Trace ${path} is version ${String(header.version)}; only a version 2 trace binds the runtime that exact replay needs, so record it again`
      )
    }
    const identity = header.identity
    const digest = (value: unknown) =>
      typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
    if (
      !isObject(header.archive) ||
      !digest(header.archive.sha256) ||
      !isObject(identity) ||
      !digest(identity.config) ||
      !digest(identity.page) ||
      typeof identity.browser !== 'string' ||
      !identity.browser ||
      !isObject(identity.extensions) ||
      !Object.values(identity.extensions).every(digest) ||
      !Number.isSafeInteger(end.endpoint) ||
      Number(end.endpoint) < 0
    )
      throw new RunnerError(
        'bad_trace',
        `Trace ${path} lacks its identity or endpoint`
      )
    const rows: AsyncIterator<TapeRowV1> = {
      async next()
      {
        const line = await body.next()
        if (line.done) return { done: true, value: undefined }
        const value = parseLine(line.value, path)
        if (!isObject(value) || 'kind' in value)
          throw new RunnerError(
            'bad_trace',
            `Trace ${path} holds a line that is not a row before its end`
          )
        return { done: false, value: value as unknown as TapeRowV1 }
      },
    }
    const contentSha256 = async () =>
    {
      const hash = createHash('sha256')
      for (let at = 0; at < size; at += CHUNK_BYTES)
        hash.update(
          await readAt(file, path, at, Math.min(CHUNK_BYTES, size - at))
        )
      return hash.digest('hex')
    }
    return {
      header: header as unknown as TapeTraceHeaderV2,
      end: end as unknown as TapeTraceEndV2,
      rows,
      contentSha256,
      close: () => file.close().catch(() =>
      {}),
    }
  }
  catch (error)
  {
    await file.close().catch(() =>
    {})
    throw error
  }
}
