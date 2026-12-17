// packages/sb3/src/io/pack.ts
// zip project.json + assets into a deterministic .sb3 (stable order, fixed dates)

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { crc32 } from 'node:zlib'

import JSZip from 'jszip'

import type { Asset } from './unpack.js'
import { normalizeAssetsByPath } from '../media/assets.js'

// fixed epoch & default deflate level so identical inputs produce byte-identical archives
const FIXED_DATE = new Date(0)
const DEFAULT_COMPRESSION_LEVEL = 6

export interface PackSb3Options
{
  // default timestamp for every entry unless overridden per kind (defaults to epoch 0)
  date?: Date
  // timestamp for project.json (defaults to date ?? epoch 0)
  projectJsonDate?: Date
  // timestamp for asset entries (defaults to date ?? epoch 0)
  assetDate?: Date
  // default compression level 0..9 unless overridden (0 = STORE, 1..9 = DEFLATE, defaults to 6)
  compressionLevel?: number
  // compression level 0..9 for project.json (0 = STORE, defaults to compressionLevel ?? 6)
  projectJsonCompressionLevel?: number
  // compression level 0..9 for asset entries (0 = STORE, defaults to compressionLevel ?? 6)
  assetCompressionLevel?: number
}

// jszip's carrier for an entry it already compressed: generateAsync copies its bytes, crc & sizes into the archive as
// they are instead of deflating again when its compression is the archive's (lib/zipObject.js _compressWorker); jszip
// 3.10.1 is the final release & exports no entry point for it
const jszipRequire = createRequire(
  createRequire(import.meta.url).resolve('jszip')
)
const CompressedObject = jszipRequire('./compressedObject') as new (
  compressedSize: number,
  uncompressedSize: number,
  crc32: number,
  compression: unknown,
  data: Uint8Array
) => object
const DEFLATE = (jszipRequire('./compressions') as { DEFLATE: unknown }).DEFLATE

interface DeflatedEntry
{
  crc32: number
  uncompressedSize: number
  data: Uint8Array
}

interface DeflatedSlice
{
  crc32: number
  uncompressedSize: number
  start: number
  compressedSize: number
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// * jszip deflates each entry w/ a fresh pako stream fed fixed-size chunks under its deflate level, so its bytes, crc
// & sizes depend only on the payload & level; a payload packed before at that level reuses the exact entry jszip wrote,
// least recently used dropped past a budget of several times the largest archive a build packs
const DEFLATED_ENTRY_BUDGET_BYTES = 512 * 1024 * 1024
const deflatedEntries = new Map<string, DeflatedEntry>()
let deflatedEntryBytes = 0

function payloadKey(bytes: Uint8Array, level: number): string
{
  return `${level}:${createHash('sha256').update(bytes).digest('hex')}`
}

function compressionOptionsForLevel(
  level: number
):
  | { compression: 'STORE' }
  | { compression: 'DEFLATE'; compressionOptions: { level: number } }
  {
  return level === 0
    ? { compression: 'STORE' }
    : { compression: 'DEFLATE', compressionOptions: { level } }
}

// exact UTF-8 wire bytes keyed as latin1; non-round-tripping names (e.g. lone surrogates) return undefined
function encodedNameKey(name: string): string | undefined
{
  const encoded = Buffer.from(name, 'utf8')
  try
  {
    if (utf8Strict.decode(encoded) !== name) return undefined
  }
  catch
  {
    return undefined
  }
  return encoded.toString('latin1')
}

function rawBytesKey(bytes: Uint8Array): string
{
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(
    'latin1'
  )
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean
{
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index++)
  {
    if (left[index] !== right[index]) return false
  }
  return true
}

function resolveDate(
  value: Date | undefined,
  fallback: Date,
  name: string
): Date
{
  if (value === undefined) return fallback
  if (!(value instanceof Date) || Number.isNaN(value.getTime()))
    throw new RangeError(`${name} must be a valid Date`)
  return value
}

function resolveCompressionLevel(
  value: number | undefined,
  fallback: number,
  name: string
): number
{
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 0 || value > 9)
    throw new RangeError(`${name} must be an integer between 0 and 9`)
  return value
}

function remember(key: string, entry: DeflatedEntry): void
{
  if (
    deflatedEntries.has(key) ||
    entry.data.byteLength > DEFLATED_ENTRY_BUDGET_BYTES
  )
  {
    return
  }
  deflatedEntries.set(key, entry)
  deflatedEntryBytes += entry.data.byteLength
  for (const [oldest, old] of deflatedEntries)
  {
    if (deflatedEntryBytes <= DEFLATED_ENTRY_BUDGET_BYTES) break
    deflatedEntries.delete(oldest)
    deflatedEntryBytes -= old.data.byteLength
  }
}

// locate fresh deflated entries by exact encoded ZIP name bytes, skipping ambiguous or unrecognized layouts
// * the walk follows the central directory's signatures, since jszip writes only the low 16 bits of the entry count
function deflatedSlicesOf(
  archive: Uint8Array,
  wantedNames: ReadonlyMap<string, unknown>
): Map<string, DeflatedSlice>
{
  const slices = new Map<string, DeflatedSlice>()
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength
  )
  const end = archive.byteLength - 22
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) return slices
  const centralSize = view.getUint32(end + 12, true)
  const centralOffset = view.getUint32(end + 16, true)
  if (centralOffset + centralSize !== end) return slices
  const seenNames = new Set<string>()
  const ambiguous = new Set<string>()
  let offset = centralOffset
  while (offset < end)
  {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50)
    {
      return new Map()
    }
    const bitflag = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const entryCrc32 = view.getUint32(offset + 16, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const local = view.getUint32(offset + 42, true)
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength
    if (recordEnd > end) return new Map()
    const nameBytes = archive.subarray(offset + 46, offset + 46 + nameLength)
    const rawName = rawBytesKey(nameBytes)
    if (seenNames.has(rawName))
    {
      ambiguous.add(rawName)
      slices.delete(rawName)
    }
    else
    {
      seenNames.add(rawName)
      if (
        wantedNames.has(rawName) &&
        !ambiguous.has(rawName) &&
        (bitflag & 0x0008) === 0 &&
        method === 8 &&
        local + 30 <= centralOffset &&
        view.getUint32(local, true) === 0x04034b50
      )
      {
        const localNameLength = view.getUint16(local + 26, true)
        const localExtraLength = view.getUint16(local + 28, true)
        const start = local + 30 + localNameLength + localExtraLength
        const localNameBytes = archive.subarray(
          local + 30,
          local + 30 + localNameLength
        )
        if (
          localNameLength === nameLength &&
          start + compressedSize <= centralOffset &&
          bytesEqual(nameBytes, localNameBytes) &&
          view.getUint16(local + 8, true) === method &&
          view.getUint32(local + 14, true) === entryCrc32 &&
          view.getUint32(local + 18, true) === compressedSize &&
          view.getUint32(local + 22, true) === uncompressedSize
        )
        {
          slices.set(rawName, {
            crc32: entryCrc32,
            uncompressedSize,
            start,
            compressedSize,
          })
        }
      }
    }
    offset = recordEnd
  }
  return offset === end ? slices : new Map()
}

// an archive jszip wrote w/ 65,535 entries or more, plus the zip64 end record & locator its count needs (jszip writes
// only the low 16 bits); the end record's counts read 0xffff, & the 32-bit central directory size & offset stay
// * an archive w/ fewer entries comes back unchanged, so its bytes are jszip's
function withZip64End(archive: Uint8Array): Uint8Array
{
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength
  )
  const end = archive.byteLength - 22
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) return archive
  const centralBytes = view.getUint32(end + 12, true)
  const centralOffset = view.getUint32(end + 16, true)
  let count = 0
  for (
    let offset = centralOffset;
    offset < centralOffset + centralBytes;
    count++
  )
  {
    if (view.getUint32(offset, true) !== 0x02014b50)
      throw new Error('jszip wrote an unexpected central directory')
    offset +=
      46 +
      view.getUint16(offset + 28, true) +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true)
  }
  if (count < 0xffff) return archive
  const tail = new Uint8Array(56 + 20 + 22)
  const out = new DataView(tail.buffer)
  // zip64 end of central directory record: its size after the size field (44), version 4.5 made & needed, disk 0
  out.setUint32(0, 0x06064b50, true)
  out.setBigUint64(4, 44n, true)
  out.setUint16(12, 45, true)
  out.setUint16(14, 45, true)
  out.setBigUint64(24, BigInt(count), true)
  out.setBigUint64(32, BigInt(count), true)
  out.setBigUint64(40, BigInt(centralBytes), true)
  out.setBigUint64(48, BigInt(centralOffset), true)
  // its locator: the record's offset & one disk
  out.setUint32(56, 0x07064b50, true)
  out.setBigUint64(64, BigInt(end), true)
  out.setUint32(72, 1, true)
  // the end record, both counts 0xffff
  tail.set(archive.subarray(end), 76)
  out.setUint16(76 + 8, 0xffff, true)
  out.setUint16(76 + 10, 0xffff, true)
  const result = new Uint8Array(end + tail.byteLength)
  result.set(archive.subarray(0, end))
  result.set(tail, end)
  return result
}

export async function packSb3(
  projectJsonText: string,
  assets: Asset[],
  options: PackSb3Options = {}
): Promise<Uint8Array>
{
  const defaultDate = resolveDate(options.date, FIXED_DATE, 'date')
  const projectJsonDate = resolveDate(
    options.projectJsonDate,
    defaultDate,
    'projectJsonDate'
  )
  const assetDate = resolveDate(options.assetDate, defaultDate, 'assetDate')
  const defaultLevel = resolveCompressionLevel(
    options.compressionLevel,
    DEFAULT_COMPRESSION_LEVEL,
    'compressionLevel'
  )
  const projectJsonLevel = resolveCompressionLevel(
    options.projectJsonCompressionLevel,
    defaultLevel,
    'projectJsonCompressionLevel'
  )
  const assetLevel = resolveCompressionLevel(
    options.assetCompressionLevel,
    defaultLevel,
    'assetCompressionLevel'
  )

  const zip = new JSZip()
  zip.file(
    'project.json',
    projectJsonText,
    projectJsonLevel === assetLevel
      ? { date: projectJsonDate }
      : {
          date: projectJsonDate,
          ...compressionOptionsForLevel(projectJsonLevel),
        }
  )

  // shared payload references dedupe only when their exact bytes agree
  const fresh = new Map<string, { key: string; bytes: Uint8Array }>()
  const ambiguousFreshNames = new Set<string>()
  for (const asset of normalizeAssetsByPath(assets))
  {
    // jszip stores level 0 & empty payloads uncompressed, so they stay out of deflate reuse
    const key =
      assetLevel > 0 &&
      asset.bytes instanceof Uint8Array &&
      asset.bytes.byteLength > 0
        ? payloadKey(asset.bytes, assetLevel)
        : undefined
    const known = key === undefined ? undefined : deflatedEntries.get(key)
    if (known)
    {
      deflatedEntries.delete(key!)
      deflatedEntries.set(key!, known)
      const compressed = new CompressedObject(
        known.data.byteLength,
        known.uncompressedSize,
        known.crc32,
        DEFLATE,
        known.data
      )
      // jszip's typings leave out the internal carrier its file() accepts
      zip.file(asset.path, compressed as Uint8Array, { date: assetDate })
      continue
    }
    if (key !== undefined)
    {
      const encodedName = encodedNameKey(asset.path)
      if (encodedName !== undefined)
      {
        if (fresh.has(encodedName) || ambiguousFreshNames.has(encodedName))
        {
          fresh.delete(encodedName)
          ambiguousFreshNames.add(encodedName)
        }
        else
        {
          fresh.set(encodedName, { key, bytes: asset.bytes })
        }
      }
    }
    zip.file(asset.path, asset.bytes, { date: assetDate })
  }

  const archive = await zip.generateAsync({
    type: 'uint8array',
    ...compressionOptionsForLevel(assetLevel),
  })
  if (fresh.size > 0)
  {
    // jszip reads each payload while it generates, so copy & cache only verified fresh entries
    for (const [encodedName, slice] of deflatedSlicesOf(archive, fresh))
    {
      const payload = fresh.get(encodedName)
      if (
        payload !== undefined &&
        !deflatedEntries.has(payload.key) &&
        slice.uncompressedSize === payload.bytes.byteLength &&
        slice.crc32 === crc32(payload.bytes) >>> 0 &&
        payloadKey(payload.bytes, assetLevel) === payload.key
      )
      {
        remember(payload.key, {
          crc32: slice.crc32,
          uncompressedSize: slice.uncompressedSize,
          data: archive.slice(slice.start, slice.start + slice.compressedSize),
        })
      }
    }
  }
  return withZip64End(archive)
}
