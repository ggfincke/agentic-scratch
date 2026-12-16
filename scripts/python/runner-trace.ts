// scripts/python/runner-trace.ts
// streamed tape trace files: a header line, row lines & an end line in exact json, plus a lazy reader for replay

import { createHash, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { createInterface } from 'node:readline'

import {
  exactJson,
  parseExactJson,
  type TapeRowV1,
  type TapeTraceEndV1,
  type TapeTraceHeaderV1,
} from '@scratch-agent/runner'

// * traceSha256 hashes the exact json of the initial state, then each row, one per line, so a long trace hashes
//   while it streams & two traces of the same run share it whatever else their headers hold
export class TraceDigest
{
  private readonly hash: Hash = createHash('sha256')
  rows = 0
  lastTick = 0

  constructor(initial: TapeTraceHeaderV1['initial'])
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
  private constructor(
    readonly path: string,
    private readonly file: FileHandle
  )
  {}

  static async create(
    path: string,
    header: TapeTraceHeaderV1
  ): Promise<TraceWriter>
  {
    const file = await open(path, 'w')
    const writer = new TraceWriter(path, file)
    await writer.line(header)
    return writer
  }

  private async line(value: unknown): Promise<void>
  {
    await this.file.write(exactJson(value) + '\n')
  }

  async rows(rows: readonly TapeRowV1[]): Promise<void>
  {
    if (!rows.length) return
    await this.file.write(rows.map((row) => exactJson(row) + '\n').join(''))
  }

  async end(record: TapeTraceEndV1): Promise<void>
  {
    await this.line(record)
    await this.file.close()
  }

  async abandon(): Promise<void>
  {
    await this.file.close().catch(() =>
    {})
  }
}

// the trace's last line, read from the tail, so replay finds the run's effective tape before streaming rows
async function lastLine(path: string): Promise<string>
{
  const file = await open(path, 'r')
  try
  {
    const { size } = await file.stat()
    let end = size
    let tail = ''
    while (end > 0)
    {
      const length = Math.min(1 << 20, end)
      const buffer = Buffer.alloc(length)
      await file.read(buffer, 0, length, end - length)
      end -= length
      tail = buffer.toString('utf8') + tail
      const trimmed = tail.replace(/\n+$/, '')
      const at = trimmed.lastIndexOf('\n')
      if (at >= 0) return trimmed.slice(at + 1)
      if (end === 0) return trimmed
    }
    return ''
  }
  finally
  {
    await file.close()
  }
}

export interface TraceReader
{
  header: TapeTraceHeaderV1
  end: TapeTraceEndV1
  // the rows in order, read lazily
  rows: AsyncIterator<TapeRowV1>
  close(): void
}

export async function openTrace(path: string): Promise<TraceReader>
{
  const end = parseExactJson(await lastLine(path)) as TapeTraceEndV1
  if (end?.kind !== 'end')
  {
    throw new Error(`Trace ${path} has no end line; its run did not finish`)
  }
  const stream = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]()
  const first = await lines.next()
  const header = (
    first.done ? null : parseExactJson(first.value)
  ) as TapeTraceHeaderV1 | null
  if (header?.kind !== 'header' || header.version !== 1)
  {
    stream.destroy()
    throw new Error(`Trace ${path} does not start with a version 1 header`)
  }
  const rows: AsyncIterator<TapeRowV1> = {
    async next()
    {
      const line = await lines.next()
      if (line.done) return { done: true, value: undefined }
      const value = parseExactJson(line.value) as TapeRowV1 | TapeTraceEndV1
      if ('kind' in value) return { done: true, value: undefined }
      return { done: false, value }
    },
  }
  return { header, end, rows, close: () => stream.destroy() }
}
