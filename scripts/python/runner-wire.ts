// scripts/python/runner-wire.ts
// bounded jsonl control lines for the tape runner: a message over 16 KiB travels as a digest-checked spool file

import { createHash } from 'node:crypto'
import { mkdtemp, open, rename, rm, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// * a control line holds at most this many utf-8 bytes before its newline, both ways (python runner.py matches)
export const MAX_CONTROL_LINE_BYTES = 16 * 1024
// the largest spooled message either side writes or reads back
export const MAX_SPOOL_BYTES = 256 * 1024 * 1024

const DIGEST = /^[0-9a-f]{64}$/

// a refusal the client sees by code
export class RunnerError extends Error
{
  constructor(
    readonly code: string,
    message: string
  )
  {
    super(message)
  }
}

// a spooled message: its file is <spool>/<sha256>, named by the digest of its bytes
export interface SpoolRefV1
{
  sha256: string
  bytes: number
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export class Spool
{
  private constructor(
    readonly dir: string,
    private readonly owned: boolean
  )
  {}

  // the client's spool dir, or a private one this process makes & removes
  static async open(dir: string | null): Promise<Spool>
  {
    if (dir === null)
    {
      return new Spool(
        await mkdtemp(join(tmpdir(), 'scratch-agent-runner-')),
        true
      )
    }
    const info = await stat(dir).catch(() => null)
    if (!info?.isDirectory())
    {
      throw new RunnerError('bad_request', `Spool ${dir} is not a directory`)
    }
    return new Spool(dir, false)
  }

  // writes a message under its digest (temp file, then rename) & returns the ref its control line carries
  async write(text: string): Promise<SpoolRefV1>
  {
    const bytes = Buffer.from(text, 'utf8')
    if (bytes.length > MAX_SPOOL_BYTES)
    {
      throw new RunnerError(
        'too_large',
        `A message is at most ${MAX_SPOOL_BYTES} bytes; this one is ${bytes.length}`
      )
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const path = join(this.dir, sha256)
    const temporary = `${path}.${process.pid}.tmp`
    const file = await open(temporary, 'w', 0o600)
    try
    {
      await file.writeFile(bytes)
    }
    finally
    {
      await file.close()
    }
    await rename(temporary, path)
    return { sha256, bytes: bytes.length }
  }

  // reads the message a ref names, checks its size & digest, then removes it; any mismatch refuses it
  async take(ref: unknown): Promise<string>
  {
    if (
      !isObject(ref) ||
      typeof ref.sha256 !== 'string' ||
      !DIGEST.test(ref.sha256) ||
      !Number.isInteger(ref.bytes) ||
      (ref.bytes as number) < 0 ||
      (ref.bytes as number) > MAX_SPOOL_BYTES
    )
    {
      throw new RunnerError(
        'bad_ref',
        `A ref is {sha256: 64 hex, bytes: 0..${MAX_SPOOL_BYTES}}`
      )
    }
    const size = ref.bytes as number
    const path = join(this.dir, ref.sha256)
    try
    {
      const file = await open(path, 'r').catch(() =>
      {
        throw new RunnerError('bad_ref', `No spooled message ${ref.sha256}`)
      })
      let bytes: Buffer
      let filled = 0
      try
      {
        if ((await file.stat()).size !== size)
        {
          throw new RunnerError(
            'bad_ref',
            `Spooled message ${ref.sha256} is not ${size} bytes`
          )
        }
        bytes = Buffer.alloc(size)
        while (filled < size)
        {
          const { bytesRead } = await file.read(bytes, filled, size - filled)
          if (!bytesRead) break
          filled += bytesRead
        }
      }
      finally
      {
        await file.close()
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (filled !== size || digest !== ref.sha256)
      {
        throw new RunnerError(
          'bad_ref',
          `Spooled message ${ref.sha256} does not match its digest`
        )
      }
      return bytes.toString('utf8')
    }
    finally
    {
      await unlink(path).catch(() =>
      {})
    }
  }

  async close(): Promise<void>
  {
    if (this.owned) await rm(this.dir, { recursive: true, force: true })
  }
}

// input split at newlines, each line at most MAX_CONTROL_LINE_BYTES; a longer one yields null & is dropped to its newline
export async function* controlLines(
  input: AsyncIterable<Buffer | string>
): AsyncGenerator<string | null>
{
  let parts: Buffer[] = []
  let size = 0
  let overflow = false
  for await (const piece of input)
  {
    const chunk = typeof piece === 'string' ? Buffer.from(piece) : piece
    let start = 0
    while (start < chunk.length)
    {
      const at = chunk.indexOf(10, start)
      const end = at < 0 ? chunk.length : at
      if (!overflow)
      {
        size += end - start
        overflow = size > MAX_CONTROL_LINE_BYTES
        if (overflow) parts = []
        else parts.push(chunk.subarray(start, end))
      }
      if (at < 0) break
      yield overflow ? null : Buffer.concat(parts).toString('utf8')
      parts = []
      size = 0
      overflow = false
      start = at + 1
    }
  }
  if (overflow) yield null
  else if (size) yield Buffer.concat(parts).toString('utf8')
}
