// packages/sb3/src/media/png-batch.ts
// public PNG pipeline identity, bounded parallel batching & verified frame cache

import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

import { DEFAULT_SB3_LIMITS } from '../admission/limits.js'
import { DEFAULT_EDIT_ADMISSION_LIMITS } from '../edit-admission/edit-admission-limits.js'
import {
  ASSET_PIPELINE_CODES_V2,
  AssetPipelineErrorV2,
  AssetPipelineJobV2,
  AssetPreprocessingBudgetV2,
  PNG_CANONICAL_ENCODING_V3,
  PNG_PIPELINE_TAG_V3,
  type AssetPipelineLimitsV2,
  type PngPivotV2,
  type PngRectangleV2,
  type PngRgbV2,
  type PngTransformV2,
  type PreparePngFrameInputV2,
} from './asset-pipeline.js'
import { md5Hex } from './media.js'
import type {
  PngBatchWorkerFrameV1,
  PngBatchWorkerRequestV1,
  PngBatchWorkerResponseV1,
} from './png-batch-worker.js'

export {
  PNG_CANONICAL_ENCODING_V3,
  PNG_PIPELINE_TAG_V3,
} from './asset-pipeline.js'
export const PNG_FRAME_CACHE_VERSION = 1
export const MAX_PNG_BATCH_WORKERS = 32

export type PngBitmapResolutionV1 = 1 | 2

export interface PngPipelineModuleDigestV1
{
  readonly path: string
  readonly sha256: string
}

export interface PngPipelineIdentityV1
{
  readonly pipelineTag: typeof PNG_PIPELINE_TAG_V3
  readonly canonicalEncoding: typeof PNG_CANONICAL_ENCODING_V3
  readonly pngjsVersion: string
  readonly zlibVersion: string
  readonly nodeVersion: string
  readonly moduleDigests: readonly Readonly<PngPipelineModuleDigestV1>[]
  readonly identitySha256: string
}

export interface PngFrameKeyInputV1
{
  sourceSha256: string
  pivot?: PngPivotV2
  slice?: PngRectangleV2
  transforms?: readonly PngTransformV2[]
  bitmapResolution?: PngBitmapResolutionV1
}

export interface PngBatchFrameInputV1 extends PreparePngFrameInputV2
{
  bitmapResolution?: PngBitmapResolutionV1
}

export interface PreparedPngBatchFrameCostsV1
{
  readonly pixelVisits: number
  readonly outputBytes: number
  readonly peakDecodedBytes: number
}

export interface PreparedPngBatchFrameV1
{
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  readonly pivot: Readonly<PngPivotV2>
  readonly sourceSha256: string
  readonly transformSha256: string
  readonly outputSha256: string
  readonly md5ext: string
  readonly dataFormat: 'png'
  readonly bitmapResolution: PngBitmapResolutionV1
  readonly costs: Readonly<PreparedPngBatchFrameCostsV1>
  readonly cacheHit: boolean
}

export interface PngBatchBudgetUsageV1
{
  readonly preparedFrames: number
  readonly pixelVisits: number
  readonly outputBytes: number
  readonly peakDecodedBytes: number
}

export interface PngFrameCacheOptionsV1
{
  cacheDir?: string
  workers?: number
  limits?: Partial<AssetPipelineLimitsV2>
}

export interface PngFrameCacheV1
{
  readonly identity: Readonly<PngPipelineIdentityV1>
  key(input: PngFrameKeyInputV1): string
  get(
    input: PngBatchFrameInputV1,
    expectedKey?: string
  ): Promise<PreparedPngBatchFrameV1>
  close(): Promise<void>
}

export interface PngBatchOptionsV1
{
  workers?: number
  cache?: PngFrameCacheV1
  cacheDir?: string
  limits?: Partial<AssetPipelineLimitsV2>
}

export interface PngBatchResultV1
{
  readonly identity: Readonly<PngPipelineIdentityV1>
  readonly frames: readonly PreparedPngBatchFrameV1[]
  readonly usage: Readonly<PngBatchBudgetUsageV1>
  readonly cacheHits: number
  readonly cacheMisses: number
}

interface StoredPngFrameRecordV1
{
  cacheVersion: number
  key: string
  pipelineSha256: string
  sourceSha256: string
  width: number
  height: number
  pivot: PngPivotV2
  transformSha256: string
  outputSha256: string
  md5ext: string
  dataFormat: 'png'
  bitmapResolution: PngBitmapResolutionV1
  costs: {
    pixelVisits: number
    outputBytes: number
    peakDecodedBytes: number
  }
}

interface QueuedWorkerJob
{
  id: number
  input: PreparePngFrameInputV2
  limits: Readonly<AssetPipelineLimitsV2>
  resolve: (frame: PngBatchWorkerFrameV1) => void
  reject: (error: Error) => void
}

const SHA256_RE = /^[a-f0-9]{64}$/u
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const MAX_FRAMES = DEFAULT_EDIT_ADMISSION_LIMITS.maxCostumeRecords
const MAX_PALETTE_MAPPINGS = 256
const RELATIVE_IMPORT_RE = /(?:from|import)\s*['"](\.[^'"]+)['"]/g

let cachedPipelineIdentity: Promise<Readonly<PngPipelineIdentityV1>> | null =
  null

function invalid(message: string): never
{
  throw new AssetPipelineErrorV2(ASSET_PIPELINE_CODES_V2.invalidInput, message)
}

function sha256Hex(value: Uint8Array | string): string
{
  return createHash('sha256').update(value).digest('hex')
}

function parseBitmapResolution(
  value: PngBitmapResolutionV1 | undefined
): PngBitmapResolutionV1
{
  if (value === undefined) return 1
  if (value !== 1 && value !== 2)
  {
    return invalid('bitmapResolution must be 1 or 2')
  }
  return value
}

function parseWorkers(workers: number | undefined): number
{
  if (workers === undefined) return 1
  if (
    !Number.isSafeInteger(workers) ||
    workers < 1 ||
    workers > MAX_PNG_BATCH_WORKERS
  )
  {
    return invalid(
      `PNG batch workers must be a safe integer from 1 to ${MAX_PNG_BATCH_WORKERS}`
    )
  }
  return workers
}

function validateSafeInteger(value: number, name: string, minimum = 0): number
{
  if (!Number.isSafeInteger(value) || value < minimum)
  {
    return invalid(`${name} must be a safe integer at least ${minimum}`)
  }
  return value
}

function validateDimensions(width: number, height: number): void
{
  validateSafeInteger(width, 'width', 1)
  validateSafeInteger(height, 'height', 1)
  if (
    width > DEFAULT_EDIT_ADMISSION_LIMITS.maxPngWidth ||
    height > DEFAULT_EDIT_ADMISSION_LIMITS.maxPngHeight ||
    width * height > DEFAULT_EDIT_ADMISSION_LIMITS.maxPngCanvasPixels
  )
  {
    invalid('PNG dimensions exceed the existing edit admission profile')
  }
}

function canonicalPivot(pivot: PngPivotV2): PngPivotV2
{
  if (
    !pivot ||
    typeof pivot !== 'object' ||
    !Number.isFinite(pivot.x) ||
    !Number.isFinite(pivot.y) ||
    Math.abs(pivot.x) > Number.MAX_SAFE_INTEGER ||
    Math.abs(pivot.y) > Number.MAX_SAFE_INTEGER
  )
  {
    return invalid(
      'pivot coordinates must be finite, safely representable numbers'
    )
  }
  return { x: pivot.x === 0 ? 0 : pivot.x, y: pivot.y === 0 ? 0 : pivot.y }
}

function canonicalRectangle(rect: PngRectangleV2): PngRectangleV2
{
  if (!rect || typeof rect !== 'object')
  {
    return invalid('a slicing rectangle is required')
  }
  validateSafeInteger(rect.x, 'rectangle x')
  validateSafeInteger(rect.y, 'rectangle y')
  validateDimensions(rect.width, rect.height)
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

function canonicalRgb(rgb: PngRgbV2): [number, number, number]
{
  if (
    !Array.isArray(rgb) ||
    rgb.length !== 3 ||
    [0, 1, 2].some(
      (index) =>
        !Number.isInteger(rgb[index]) || rgb[index]! < 0 || rgb[index]! > 255
    )
  )
  {
    return invalid('palette colors must contain exactly three 8-bit RGB values')
  }
  return [rgb[0]!, rgb[1]!, rgb[2]!]
}

function canonicalTransform(transform: PngTransformV2): PngTransformV2
{
  if (!transform || typeof transform !== 'object')
  {
    return invalid('a transform is required')
  }
  switch (transform.kind)
  {
    case 'crop':
      return { kind: 'crop', ...canonicalRectangle(transform) }
    case 'resizeNearest':
      validateDimensions(transform.width, transform.height)
      return {
        kind: 'resizeNearest',
        width: transform.width,
        height: transform.height,
      }
    case 'flip':
      if (
        typeof transform.horizontal !== 'boolean' ||
        typeof transform.vertical !== 'boolean'
      )
      {
        return invalid('flip must explicitly select horizontal & vertical axes')
      }
      return {
        kind: 'flip',
        horizontal: transform.horizontal,
        vertical: transform.vertical,
      }
    case 'paletteMap':
    {
      if (
        !Array.isArray(transform.mappings) ||
        transform.mappings.length > MAX_PALETTE_MAPPINGS
      )
      {
        return invalid(
          `palette mapping supports at most ${MAX_PALETTE_MAPPINGS} colors`
        )
      }
      const seen = new Set<string>()
      const mappings = transform.mappings.map((mapping) =>
      {
        if (!mapping || typeof mapping !== 'object')
        {
          return invalid('palette mapping entry is required')
        }
        const from = canonicalRgb(mapping.from)
        const to = canonicalRgb(mapping.to)
        const key = from.join(',')
        if (seen.has(key))
        {
          return invalid('palette source colors must be unique')
        }
        seen.add(key)
        return { from, to }
      })
      mappings.sort(
        (a, b) =>
          a.from[0] - b.from[0] ||
          a.from[1] - b.from[1] ||
          a.from[2] - b.from[2]
      )
      return { kind: 'paletteMap', mappings }
    }
    default:
      return invalid('unsupported PNG transform')
  }
}

function canonicalTransforms(
  transforms: readonly PngTransformV2[] | undefined
): PngTransformV2[]
{
  if (transforms === undefined) return []
  if (!Array.isArray(transforms))
  {
    return invalid('transforms must be an array')
  }
  return transforms.map(canonicalTransform)
}

async function readModuleSource(
  path: string,
  tsMode: boolean
): Promise<{ resolvedPath: string; text: string }>
{
  try
  {
    return { resolvedPath: path, text: await readFile(path, 'utf8') }
  }
  catch (cause)
  {
    if (tsMode && path.endsWith('.js'))
    {
      const tsPath = `${path.slice(0, -3)}.ts`
      return { resolvedPath: tsPath, text: await readFile(tsPath, 'utf8') }
    }
    throw cause
  }
}

async function computePngPipelineIdentity(): Promise<
  Readonly<PngPipelineIdentityV1>
>
{
  const selfPath = fileURLToPath(import.meta.url)
  const mediaDir = dirname(selfPath)
  const packageRoot = resolve(mediaDir, '..', '..')
  const tsMode = selfPath.endsWith('.ts')
  const ext = tsMode ? '.ts' : '.js'
  const seeds = [
    join(mediaDir, `asset-pipeline${ext}`),
    join(mediaDir, `png-batch${ext}`),
    join(mediaDir, `png-batch-worker${ext}`),
  ]
  const seen = new Map<string, string>()
  for (const pending = [...seeds]; pending.length > 0;)
  {
    const target = pending.pop()!
    const { resolvedPath, text } = await readModuleSource(target, tsMode)
    if (seen.has(resolvedPath)) continue
    seen.set(resolvedPath, sha256Hex(text))
    for (const match of text.matchAll(RELATIVE_IMPORT_RE))
    {
      pending.push(join(dirname(resolvedPath), match[1]!))
    }
  }
  const moduleDigests: Readonly<PngPipelineModuleDigestV1>[] = [...seen]
    .map(([filePath, digest]) =>
      Object.freeze({
        path: relative(packageRoot, filePath).replace(/\\/g, '/'),
        sha256: digest,
      })
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const pkgRequire = createRequire(import.meta.url)
  const pngjsPackagePath = pkgRequire.resolve('pngjs/package.json')
  const pngjsPackage = JSON.parse(await readFile(pngjsPackagePath, 'utf8')) as {
    version?: string
  }
  if (typeof pngjsPackage.version !== 'string' || !pngjsPackage.version)
  {
    return invalid('unable to resolve pinned pngjs package version')
  }
  const pngjsVersion = pngjsPackage.version
  const zlibVersion = process.versions.zlib
  const nodeVersion = process.version
  const identitySha256 = sha256Hex(
    JSON.stringify({
      pipelineTag: PNG_PIPELINE_TAG_V3,
      canonicalEncoding: PNG_CANONICAL_ENCODING_V3,
      pngjsVersion,
      zlibVersion,
      nodeVersion,
      moduleDigests,
    })
  )
  return Object.freeze({
    pipelineTag: PNG_PIPELINE_TAG_V3,
    canonicalEncoding: PNG_CANONICAL_ENCODING_V3,
    pngjsVersion,
    zlibVersion,
    nodeVersion,
    moduleDigests: Object.freeze(moduleDigests),
    identitySha256,
  })
}

export function getPngPipelineIdentity(): Promise<
  Readonly<PngPipelineIdentityV1>
>
{
  cachedPipelineIdentity ??= computePngPipelineIdentity().catch((cause) =>
  {
    cachedPipelineIdentity = null
    throw cause
  })
  return cachedPipelineIdentity
}

export function pngFrameCacheKey(
  pipelineSha256: string,
  input: PngFrameKeyInputV1
): string
{
  if (!SHA256_RE.test(pipelineSha256))
  {
    return invalid('pipeline SHA-256 must be lowercase hexadecimal')
  }
  if (
    !input ||
    typeof input !== 'object' ||
    !SHA256_RE.test(input.sourceSha256)
  )
  {
    return invalid('source SHA-256 must be lowercase hexadecimal')
  }
  const pivot = input.pivot === undefined ? null : canonicalPivot(input.pivot)
  const slice =
    input.slice === undefined ? null : canonicalRectangle(input.slice)
  const transforms = canonicalTransforms(input.transforms)
  const bitmapResolution = parseBitmapResolution(input.bitmapResolution)
  return sha256Hex(
    JSON.stringify({
      cacheVersion: PNG_FRAME_CACHE_VERSION,
      pipelineSha256,
      sourceSha256: input.sourceSha256,
      slice,
      pivot,
      transforms,
      bitmapResolution,
    })
  )
}

function chargeFrameIntoBudget(
  frame: Pick<PreparedPngBatchFrameV1, 'bytes' | 'costs'>,
  budget: AssetPreprocessingBudgetV2,
  currentOutputBytes: number
): { outputBytes: number; peakDecodedBytes: number }
{
  if (!frame || !(frame.bytes instanceof Uint8Array) || !frame.costs)
  {
    return invalid('prepared frame must include bytes & costs')
  }
  if (
    !Number.isSafeInteger(frame.costs.outputBytes) ||
    frame.costs.outputBytes !== frame.bytes.byteLength
  )
  {
    return invalid('prepared frame outputBytes cost must match bytes length')
  }
  budget.chargePixelVisits(frame.costs.pixelVisits)
  if (
    !Number.isSafeInteger(frame.costs.peakDecodedBytes) ||
    frame.costs.peakDecodedBytes < 0 ||
    frame.costs.peakDecodedBytes > budget.limits.maxDecodedWorkingBytes
  )
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `preprocessing live decoded buffers exceed ${budget.limits.maxDecodedWorkingBytes} bytes`
    )
  }
  const outputBytes = currentOutputBytes + frame.bytes.byteLength
  if (outputBytes > DEFAULT_SB3_LIMITS.maxTotalAssetBytes)
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      'cumulative encoded preprocessing outputs exceed the existing archive asset limit'
    )
  }
  return { outputBytes, peakDecodedBytes: frame.costs.peakDecodedBytes }
}

export function chargePngBatchBudget(
  frames: readonly Pick<PreparedPngBatchFrameV1, 'bytes' | 'costs'>[],
  limits: Partial<AssetPipelineLimitsV2> = {}
): Readonly<PngBatchBudgetUsageV1>
{
  if (!Array.isArray(frames))
  {
    return invalid('prepared frames must be an array')
  }
  const budget = new AssetPreprocessingBudgetV2(limits)
  if (frames.length > MAX_FRAMES)
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `one preprocessing job supports at most ${MAX_FRAMES} prepared frames`
    )
  }
  let outputBytes = 0
  let peakDecodedBytes = 0
  for (const frame of frames)
  {
    const charged = chargeFrameIntoBudget(frame, budget, outputBytes)
    outputBytes = charged.outputBytes
    peakDecodedBytes = Math.max(peakDecodedBytes, charged.peakDecodedBytes)
  }
  return Object.freeze({
    preparedFrames: frames.length,
    pixelVisits: budget.usage().pixelVisits,
    outputBytes,
    peakDecodedBytes,
  })
}

async function atomicWrite(path: string, bytes: Uint8Array): Promise<void>
{
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  let created = false
  try
  {
    const handle = await open(temporary, 'wx')
    created = true
    try
    {
      await handle.writeFile(bytes)
    }
    finally
    {
      await handle.close()
    }
    await rename(temporary, path)
    created = false
  }
  finally
  {
    if (created)
    {
      await rm(temporary, { force: true }).catch(() =>
      {})
    }
  }
}

// reserve across the whole operation, including failures before the first write
class PngCacheSlots
{
  readonly #waiting: Array<() => void> = []
  #available: number
  #closed = false

  constructor(capacity: number)
  {
    this.#available = capacity
  }

  async run<T>(operation: () => Promise<T>): Promise<T>
  {
    if (this.#closed) return invalid('PNG frame cache is closed')
    if (this.#available > 0)
    {
      this.#available -= 1
    }
    else
    {
      await new Promise<void>((resume) => this.#waiting.push(resume))
      if (this.#closed) return invalid('PNG frame cache is closed')
    }
    try
    {
      return await operation()
    }
    finally
    {
      // hand off the reserved slot directly so new misses cannot jump the queue
      const next = this.#waiting.shift()
      if (next) next()
      else this.#available += 1
    }
  }

  close(): void
  {
    this.#closed = true
    for (const resume of this.#waiting.splice(0)) resume()
  }
}

function pngIhdrDimensions(
  bytes: Buffer
): { width: number; height: number } | null
{
  if (
    bytes.byteLength < 33 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
  {
    return null
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  }
}

function isValidPivot(value: unknown): value is PngPivotV2
{
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<PngPivotV2>
  return (
    typeof candidate.x === 'number' &&
    typeof candidate.y === 'number' &&
    Number.isFinite(candidate.x) &&
    Number.isFinite(candidate.y) &&
    Math.abs(candidate.x) <= Number.MAX_SAFE_INTEGER &&
    Math.abs(candidate.y) <= Number.MAX_SAFE_INTEGER
  )
}

function verifyCachedEntry(
  raw: Buffer,
  expected: {
    key: string
    pipelineSha256: string
    sourceSha256: string
    bitmapResolution: PngBitmapResolutionV1
  }
): PreparedPngBatchFrameV1 | null
{
  const split = raw.indexOf(10)
  if (split <= 0) return null
  let parsed: unknown
  try
  {
    parsed = JSON.parse(raw.subarray(0, split).toString('utf8'))
  }
  catch
  {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Partial<StoredPngFrameRecordV1>
  const pngBytes = Buffer.from(raw.subarray(split + 1))
  if (
    record.cacheVersion !== PNG_FRAME_CACHE_VERSION ||
    record.key !== expected.key ||
    record.pipelineSha256 !== expected.pipelineSha256 ||
    record.sourceSha256 !== expected.sourceSha256 ||
    record.dataFormat !== 'png' ||
    record.bitmapResolution !== expected.bitmapResolution ||
    !Number.isSafeInteger(record.width) ||
    record.width! < 1 ||
    !Number.isSafeInteger(record.height) ||
    record.height! < 1 ||
    !isValidPivot(record.pivot) ||
    typeof record.transformSha256 !== 'string' ||
    !SHA256_RE.test(record.transformSha256) ||
    typeof record.outputSha256 !== 'string' ||
    !SHA256_RE.test(record.outputSha256) ||
    !record.costs ||
    typeof record.costs !== 'object' ||
    !Number.isSafeInteger(record.costs.pixelVisits) ||
    record.costs.pixelVisits < 1 ||
    !Number.isSafeInteger(record.costs.outputBytes) ||
    record.costs.outputBytes !== pngBytes.byteLength ||
    !Number.isSafeInteger(record.costs.peakDecodedBytes) ||
    record.costs.peakDecodedBytes < 1 ||
    pngBytes.byteLength > DEFAULT_SB3_LIMITS.maxAssetBytes
  )
  {
    return null
  }
  const ihdr = pngIhdrDimensions(pngBytes)
  if (!ihdr || ihdr.width !== record.width || ihdr.height !== record.height)
  {
    return null
  }
  if (sha256Hex(pngBytes) !== record.outputSha256) return null
  if (record.md5ext !== `${md5Hex(pngBytes)}.png`) return null
  return Object.freeze({
    bytes: pngBytes,
    width: record.width!,
    height: record.height!,
    pivot: Object.freeze({ x: record.pivot.x, y: record.pivot.y }),
    sourceSha256: record.sourceSha256,
    transformSha256: record.transformSha256,
    outputSha256: record.outputSha256,
    md5ext: record.md5ext,
    dataFormat: 'png',
    bitmapResolution: record.bitmapResolution,
    costs: Object.freeze({
      pixelVisits: record.costs.pixelVisits,
      outputBytes: record.costs.outputBytes,
      peakDecodedBytes: record.costs.peakDecodedBytes,
    }),
    cacheHit: true,
  })
}

function assertHitWithinLimits(
  frame: PreparedPngBatchFrameV1,
  limits: Readonly<AssetPipelineLimitsV2>
): void
{
  if (frame.costs.pixelVisits > limits.maxPixelVisits)
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `preprocessing pixel visits exceed ${limits.maxPixelVisits}`
    )
  }
  if (frame.costs.peakDecodedBytes > limits.maxDecodedWorkingBytes)
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `preprocessing live decoded buffers exceed ${limits.maxDecodedWorkingBytes} bytes`
    )
  }
}

function buildPreparedFrame(
  frame: PngBatchWorkerFrameV1,
  bitmapResolution: PngBitmapResolutionV1,
  cacheHit: boolean
): PreparedPngBatchFrameV1
{
  const bytes = Buffer.from(
    frame.bytes.buffer,
    frame.bytes.byteOffset,
    frame.bytes.byteLength
  )
  return Object.freeze({
    bytes,
    width: frame.width,
    height: frame.height,
    pivot: Object.freeze({ x: frame.pivot.x, y: frame.pivot.y }),
    sourceSha256: frame.sourceSha256,
    transformSha256: frame.transformSha256,
    outputSha256: frame.outputSha256,
    md5ext: frame.md5ext,
    dataFormat: 'png',
    bitmapResolution,
    costs: Object.freeze({
      pixelVisits: frame.costs.pixelVisits,
      outputBytes: frame.costs.outputBytes,
      peakDecodedBytes: frame.costs.peakDecodedBytes,
    }),
    cacheHit,
  })
}

function serializeCacheEntry(
  key: string,
  pipelineSha256: string,
  frame: PreparedPngBatchFrameV1
): Buffer
{
  const record: StoredPngFrameRecordV1 = {
    cacheVersion: PNG_FRAME_CACHE_VERSION,
    key,
    pipelineSha256,
    sourceSha256: frame.sourceSha256,
    width: frame.width,
    height: frame.height,
    pivot: { x: frame.pivot.x, y: frame.pivot.y },
    transformSha256: frame.transformSha256,
    outputSha256: frame.outputSha256,
    md5ext: frame.md5ext,
    dataFormat: frame.dataFormat,
    bitmapResolution: frame.bitmapResolution,
    costs: {
      pixelVisits: frame.costs.pixelVisits,
      outputBytes: frame.costs.outputBytes,
      peakDecodedBytes: frame.costs.peakDecodedBytes,
    },
  }
  return Buffer.concat([
    Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'),
    frame.bytes,
  ])
}

class PngWorkerPool
{
  readonly #maxWorkers: number
  readonly #workerUrl: URL
  readonly #pool = new Set<Worker>()
  readonly #idle: Worker[] = []
  readonly #queue: QueuedWorkerJob[] = []
  readonly #active = new Map<Worker, QueuedWorkerJob>()
  #nextJobId = 1
  #closed = false

  constructor(maxWorkers: number)
  {
    this.#maxWorkers = maxWorkers
    const workerFile = import.meta.url.endsWith('.ts')
      ? './png-batch-worker.ts'
      : './png-batch-worker.js'
    this.#workerUrl = new URL(workerFile, import.meta.url)
  }

  prepare(
    input: PreparePngFrameInputV2,
    limits: Readonly<AssetPipelineLimitsV2>
  ): Promise<PngBatchWorkerFrameV1>
  {
    if (this.#closed)
    {
      return Promise.reject(
        new AssetPipelineErrorV2(
          ASSET_PIPELINE_CODES_V2.invalidInput,
          'PNG frame cache is closed'
        )
      )
    }
    if (this.#maxWorkers === 1)
    {
      return this.#prepareInline(input, limits)
    }
    return new Promise((resolveJob, rejectJob) =>
    {
      this.#queue.push({
        id: this.#nextJobId++,
        input,
        limits,
        resolve: resolveJob,
        reject: rejectJob,
      })
      this.#dispatch()
    })
  }

  async close(): Promise<void>
  {
    if (this.#closed) return
    this.#closed = true
    const closedError = new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.invalidInput,
      'PNG frame cache was closed before completion'
    )
    for (const queued of this.#queue.splice(0)) queued.reject(closedError)
    const workers = [...this.#pool]
    this.#pool.clear()
    this.#idle.length = 0
    for (const [, activeJob] of this.#active) activeJob.reject(closedError)
    this.#active.clear()
    await Promise.all(workers.map((worker) => worker.terminate()))
  }

  async #prepareInline(
    input: PreparePngFrameInputV2,
    limits: Readonly<AssetPipelineLimitsV2>
  ): Promise<PngBatchWorkerFrameV1>
  {
    const job = new AssetPipelineJobV2(limits)
    const frame = await job.preparePngFrame(input)
    const usage = job.usage()
    return {
      bytes: frame.bytes,
      width: frame.width,
      height: frame.height,
      pivot: { x: frame.pivot.x, y: frame.pivot.y },
      sourceSha256: frame.sourceSha256,
      transformSha256: frame.transformSha256,
      outputSha256: frame.outputSha256,
      md5ext: frame.md5ext,
      dataFormat: frame.dataFormat,
      costs: {
        pixelVisits: frame.costs.pixelVisits,
        outputBytes: frame.costs.outputBytes,
        peakDecodedBytes: usage.peakDecodedBytes,
      },
    }
  }

  #dispatch(): void
  {
    while (
      !this.#closed &&
      this.#queue.length > 0 &&
      (this.#idle.length > 0 || this.#pool.size < this.#maxWorkers)
    )
    {
      if (this.#idle.length === 0)
      {
        const worker = this.#spawnWorker()
        this.#pool.add(worker)
        this.#idle.push(worker)
      }
      const worker = this.#idle.pop()!
      const job = this.#queue.shift()!
      this.#active.set(worker, job)
      const request: PngBatchWorkerRequestV1 = {
        id: job.id,
        input: job.input,
        limits: job.limits,
      }
      worker.postMessage(request)
    }
  }

  #spawnWorker(): Worker
  {
    const worker = new Worker(this.#workerUrl)
    worker.on('message', (response: PngBatchWorkerResponseV1) =>
    {
      const job = this.#active.get(worker)
      if (!job) return
      this.#active.delete(worker)
      if (!this.#closed) this.#idle.push(worker)
      if (response.error)
      {
        const error = response.error.code
          ? new AssetPipelineErrorV2(
              response.error.code,
              response.error.message
            )
          : new Error(response.error.message)
        job.reject(error)
      }
      else if (response.frame)
      {
        job.resolve(response.frame)
      }
      else
      {
        job.reject(new Error('PNG batch worker returned an empty response'))
      }
      this.#dispatch()
    })
    const failWorker = (error: Error): void =>
    {
      const active = this.#active.get(worker)
      this.#active.delete(worker)
      this.#pool.delete(worker)
      const idleIndex = this.#idle.indexOf(worker)
      if (idleIndex >= 0) this.#idle.splice(idleIndex, 1)
      active?.reject(error)
      for (const queued of this.#queue.splice(0)) queued.reject(error)
    }
    worker.on('error', failWorker)
    worker.on('exit', (code) =>
    {
      if (this.#closed) return
      if (this.#active.has(worker) || code !== 0)
      {
        failWorker(new Error(`PNG batch worker exited w/ code ${code}`))
      }
    })
    return worker
  }
}

interface SourceSnapshotEntry
{
  snapshot: Buffer
  sourceSha256: string
}

interface PreparedInputSnapshot
{
  snapshot: Buffer
  sourceSha256: string
  slice: PngRectangleV2 | undefined
  pivot: PngPivotV2 | undefined
  transforms: PngTransformV2[]
  bitmapResolution: PngBitmapResolutionV1
}

interface InternalPngFrameCacheHandle
{
  readonly workers: number
  readonly limits: Readonly<AssetPipelineLimitsV2>
  getPrepared(
    prepared: PreparedInputSnapshot,
    callerLimits?: Readonly<AssetPipelineLimitsV2>,
    expectedKey?: string
  ): Promise<PreparedPngBatchFrameV1>
}

// private handle table so preparePngBatch reuses only internally owned snapshots
const internalCaches = new WeakMap<
  PngFrameCacheV1,
  InternalPngFrameCacheHandle
>()

function stricterLimits(
  base: Readonly<AssetPipelineLimitsV2>,
  override?: Readonly<AssetPipelineLimitsV2>
): Readonly<AssetPipelineLimitsV2>
{
  if (override === undefined) return base
  return Object.freeze({
    maxTransformsPerFrame: Math.min(
      base.maxTransformsPerFrame,
      override.maxTransformsPerFrame
    ),
    maxDecodedWorkingBytes: Math.min(
      base.maxDecodedWorkingBytes,
      override.maxDecodedWorkingBytes
    ),
    maxPixelVisits: Math.min(base.maxPixelVisits, override.maxPixelVisits),
  })
}

function inFlightKey(
  key: string,
  limits: Readonly<AssetPipelineLimitsV2>
): string
{
  return `${key}:${limits.maxTransformsPerFrame}:${limits.maxDecodedWorkingBytes}:${limits.maxPixelVisits}`
}

function prepareInputSnapshot(
  input: PngBatchFrameInputV1,
  limits: Readonly<AssetPipelineLimitsV2>,
  reuseSnapshots?: Map<Uint8Array, SourceSnapshotEntry>,
  reserveSnapshot?: (byteLength: number) => void
): PreparedInputSnapshot
{
  if (!input || typeof input !== 'object')
  {
    return invalid('PNG frame input is required')
  }
  if (
    !(input.bytes instanceof Uint8Array) ||
    input.bytes.byteLength > DEFAULT_SB3_LIMITS.maxAssetBytes
  )
  {
    return invalid(
      `PNG payload must be at most ${DEFAULT_SB3_LIMITS.maxAssetBytes} bytes`
    )
  }
  if (
    input.expectedSourceSha256 !== undefined &&
    !SHA256_RE.test(input.expectedSourceSha256)
  )
  {
    return invalid('expected source SHA-256 must be lowercase hexadecimal')
  }
  // validate cheap metadata & transform limits before copying or hashing source bytes
  const bitmapResolution = parseBitmapResolution(input.bitmapResolution)
  const slice =
    input.slice === undefined ? undefined : canonicalRectangle(input.slice)
  const pivot =
    input.pivot === undefined ? undefined : canonicalPivot(input.pivot)
  const transforms = canonicalTransforms(input.transforms)
  if (
    transforms.length + (slice === undefined ? 0 : 1) >
    limits.maxTransformsPerFrame
  )
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `slicing & edits exceed ${limits.maxTransformsPerFrame} transforms per frame`
    )
  }
  let cached = reuseSnapshots?.get(input.bytes)
  if (cached === undefined)
  {
    reserveSnapshot?.(input.bytes.byteLength)
    const snapshot = Buffer.from(input.bytes)
    cached = { snapshot, sourceSha256: sha256Hex(snapshot) }
    if (reuseSnapshots !== undefined)
    {
      reuseSnapshots.set(input.bytes, cached)
    }
  }
  if (
    input.expectedSourceSha256 !== undefined &&
    cached.sourceSha256 !== input.expectedSourceSha256
  )
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.sourceChanged,
      'PNG source bytes differ from the expected SHA-256'
    )
  }
  return {
    snapshot: cached.snapshot,
    sourceSha256: cached.sourceSha256,
    slice,
    pivot,
    transforms,
    bitmapResolution,
  }
}

export async function openPngFrameCache(
  options: PngFrameCacheOptionsV1 = {}
): Promise<PngFrameCacheV1>
{
  const workers = parseWorkers(options.workers)
  const limits = new AssetPreprocessingBudgetV2(options.limits).limits
  if (
    options.cacheDir !== undefined &&
    (typeof options.cacheDir !== 'string' || options.cacheDir.length === 0)
  )
  {
    return invalid('cacheDir must be a non-empty path when provided')
  }
  const cacheDir = options.cacheDir
  const identity = await getPngPipelineIdentity()
  const pool = new PngWorkerPool(workers)
  // allow one extra batch to decode while the previous batch writes to disk
  const diskMissSlots = new PngCacheSlots(workers * 2)
  const writeSlots = new PngCacheSlots(workers)
  const inFlight = new Map<string, Promise<PreparedPngBatchFrameV1>>()
  let closed = false

  const entryPath = (key: string): string =>
    join(cacheDir!, key.slice(0, 2), key)

  const keyFor = (input: PngFrameKeyInputV1): string =>
    pngFrameCacheKey(identity.identitySha256, input)

  const prepareMiss = async (
    key: string,
    prepared: PreparedInputSnapshot,
    effectiveLimits: Readonly<AssetPipelineLimitsV2>
  ): Promise<PreparedPngBatchFrameV1> =>
  {
    const workerFrame = await pool.prepare(
      {
        bytes: prepared.snapshot,
        expectedSourceSha256: prepared.sourceSha256,
        slice: prepared.slice,
        pivot: prepared.pivot,
        transforms: prepared.transforms.length
          ? prepared.transforms
          : undefined,
      },
      effectiveLimits
    )
    const result = buildPreparedFrame(
      workerFrame,
      prepared.bitmapResolution,
      false
    )
    if (cacheDir !== undefined)
    {
      await writeSlots.run(() =>
        atomicWrite(
          entryPath(key),
          serializeCacheEntry(key, identity.identitySha256, result)
        )
      )
    }
    return result
  }

  const getPrepared = async (
    prepared: PreparedInputSnapshot,
    callerLimits?: Readonly<AssetPipelineLimitsV2>,
    expectedKey?: string
  ): Promise<PreparedPngBatchFrameV1> =>
  {
    if (closed)
    {
      return invalid('PNG frame cache is closed')
    }
    const effectiveLimits = stricterLimits(limits, callerLimits)
    const key = keyFor({
      sourceSha256: prepared.sourceSha256,
      slice: prepared.slice,
      pivot: prepared.pivot,
      transforms: prepared.transforms,
      bitmapResolution: prepared.bitmapResolution,
    })
    if (expectedKey !== undefined && expectedKey !== key)
    {
      return invalid('provided PNG frame cache key does not match input')
    }
    if (cacheDir !== undefined)
    {
      const stored = await readFile(entryPath(key)).catch(() => null)
      if (closed) return invalid('PNG frame cache is closed')
      if (stored !== null)
      {
        const verified = verifyCachedEntry(stored, {
          key,
          pipelineSha256: identity.identitySha256,
          sourceSha256: prepared.sourceSha256,
          bitmapResolution: prepared.bitmapResolution,
        })
        if (verified !== null)
        {
          assertHitWithinLimits(verified, effectiveLimits)
          return verified
        }
      }
    }
    const flightKey = inFlightKey(key, effectiveLimits)
    const active = inFlight.get(flightKey)
    if (active !== undefined)
    {
      const frame = await active
      assertHitWithinLimits(frame, effectiveLimits)
      return Object.freeze({ ...frame, cacheHit: true })
    }
    const prepare = () => prepareMiss(key, prepared, effectiveLimits)
    const pending =
      cacheDir === undefined ? prepare() : diskMissSlots.run(prepare)
    inFlight.set(flightKey, pending)
    try
    {
      return await pending
    }
    finally
    {
      if (inFlight.get(flightKey) === pending) inFlight.delete(flightKey)
    }
  }

  const handle: PngFrameCacheV1 = {
    identity,
    key: keyFor,
    async get(
      input: PngBatchFrameInputV1,
      expectedKey?: string
    ): Promise<PreparedPngBatchFrameV1>
    {
      if (closed)
      {
        return invalid('PNG frame cache is closed')
      }
      const prepared = prepareInputSnapshot(input, limits)
      return getPrepared(prepared, undefined, expectedKey)
    },
    async close(): Promise<void>
    {
      closed = true
      diskMissSlots.close()
      writeSlots.close()
      await Promise.all([pool.close(), Promise.allSettled(inFlight.values())])
    },
  }
  internalCaches.set(handle, { workers, limits, getPrepared })
  return handle
}

type SettledBatchEntry =
  { ok: true; frame: PreparedPngBatchFrameV1 } | { ok: false; error: unknown }

export async function preparePngBatch(
  inputs: readonly PngBatchFrameInputV1[],
  options: PngBatchOptionsV1 = {}
): Promise<PngBatchResultV1>
{
  if (!Array.isArray(inputs))
  {
    return invalid('PNG batch inputs must be an array')
  }
  const requestedLimits = new AssetPreprocessingBudgetV2(options.limits).limits
  if (inputs.length > MAX_FRAMES)
  {
    throw new AssetPipelineErrorV2(
      ASSET_PIPELINE_CODES_V2.budgetExceeded,
      `one preprocessing job supports at most ${MAX_FRAMES} prepared frames`
    )
  }
  const requestedWorkers =
    options.workers === undefined ? undefined : parseWorkers(options.workers)
  if (
    options.cache === undefined &&
    options.cacheDir !== undefined &&
    (typeof options.cacheDir !== 'string' || options.cacheDir.length === 0)
  )
  {
    return invalid('cacheDir must be a non-empty path when provided')
  }
  const supplied = options.cache && internalCaches.get(options.cache)
  const effectiveLimits = supplied
    ? stricterLimits(supplied.limits, requestedLimits)
    : requestedLimits
  // pin mutable inputs before the first await & defer failures until preceding frames are charged
  const snapshots = new Map<Uint8Array, SourceSnapshotEntry>()
  const pending: Array<
    { prepared: PreparedInputSnapshot } | { error: unknown }
  > = []
  let sourceBytes = 0
  const frameCount = inputs.length
  for (let index = 0; index < frameCount; index++)
  {
    try
    {
      const prepared = prepareInputSnapshot(
        inputs[index]!,
        effectiveLimits,
        snapshots,
        (size) =>
        {
          sourceBytes += size
          if (sourceBytes > DEFAULT_SB3_LIMITS.maxTotalAssetBytes)
            throw new AssetPipelineErrorV2(
              ASSET_PIPELINE_CODES_V2.budgetExceeded,
              'PNG batch source snapshots exceed the aggregate asset byte limit'
            )
        }
      )
      pending.push({ prepared })
    }
    catch (error)
    {
      pending.push({ error })
      break
    }
  }
  snapshots.clear()
  const ownedCache = options.cache === undefined
  const cache =
    options.cache ??
    (await openPngFrameCache({
      cacheDir: options.cacheDir,
      workers: requestedWorkers,
      limits: requestedLimits,
    }))
  const internalCache = internalCaches.get(cache)
  const concurrency = requestedWorkers ?? internalCache?.workers ?? 1
  const maxWindowFrames = Math.max(1, concurrency)
  const batchBudget = new AssetPreprocessingBudgetV2(effectiveLimits)
  const frames: PreparedPngBatchFrameV1[] = []
  const inFlight = new Map<number, Promise<void>>()
  const settled = new Map<number, SettledBatchEntry>()
  let totalOutputBytes = 0
  let pendingResultBytes = 0
  let pendingPixelVisits = 0
  let peakDecodedBytes = 0
  let cacheHits = 0
  let cacheMisses = 0
  let nextToStart = 0
  let nextToCommit = 0
  let firstFailedIndex: number | null = null
  let wake: (() => void) | null = null

  const notify = (): void =>
  {
    const resume = wake
    wake = null
    resume?.()
  }

  const startNext = (): boolean =>
  {
    if (nextToStart >= pending.length) return false
    if (firstFailedIndex !== null && nextToStart >= firstFailedIndex)
    {
      return false
    }
    const inWindow = nextToStart - nextToCommit
    if (inWindow >= maxWindowFrames) return false
    if (
      inWindow > 0 &&
      (totalOutputBytes + pendingResultBytes >
        DEFAULT_SB3_LIMITS.maxTotalAssetBytes ||
        batchBudget.usage().pixelVisits + pendingPixelVisits >
          effectiveLimits.maxPixelVisits)
    )
    {
      return false
    }
    const index = nextToStart
    nextToStart += 1
    let finished = false
    const task = (async () =>
    {
      try
      {
        const item = pending[index]!
        delete pending[index]
        if ('error' in item) throw item.error
        const { prepared } = item
        const frame =
          internalCache !== undefined
            ? await internalCache.getPrepared(prepared, effectiveLimits)
            : await cache.get({
                bytes: prepared.snapshot,
                expectedSourceSha256: prepared.sourceSha256,
                slice: prepared.slice,
                pivot: prepared.pivot,
                transforms: prepared.transforms.length
                  ? prepared.transforms
                  : undefined,
                bitmapResolution: prepared.bitmapResolution,
              })
        settled.set(index, { ok: true, frame })
        if (frame && frame.bytes instanceof Uint8Array)
        {
          pendingResultBytes += frame.bytes.byteLength
        }
        if (
          frame &&
          frame.costs &&
          Number.isSafeInteger(frame.costs.pixelVisits) &&
          frame.costs.pixelVisits > 0
        )
        {
          pendingPixelVisits += frame.costs.pixelVisits
        }
      }
      catch (error)
      {
        settled.set(index, { ok: false, error })
        if (firstFailedIndex === null || index < firstFailedIndex)
        {
          firstFailedIndex = index
        }
      }
      finally
      {
        finished = true
        inFlight.delete(index)
        notify()
      }
    })()
    if (!finished) inFlight.set(index, task)
    return true
  }

  try
  {
    while (nextToCommit < pending.length)
    {
      while (startNext())
      {
        // fill bounded window up to concurrency & pending-byte limits
      }
      while (settled.has(nextToCommit))
      {
        const entry = settled.get(nextToCommit)!
        settled.delete(nextToCommit)
        if (!entry.ok)
        {
          throw entry.error
        }
        if (entry.frame && entry.frame.bytes instanceof Uint8Array)
        {
          pendingResultBytes -= entry.frame.bytes.byteLength
        }
        if (
          entry.frame &&
          entry.frame.costs &&
          Number.isSafeInteger(entry.frame.costs.pixelVisits) &&
          entry.frame.costs.pixelVisits > 0
        )
        {
          pendingPixelVisits -= entry.frame.costs.pixelVisits
        }
        const charged = chargeFrameIntoBudget(
          entry.frame,
          batchBudget,
          totalOutputBytes
        )
        totalOutputBytes = charged.outputBytes
        peakDecodedBytes = Math.max(peakDecodedBytes, charged.peakDecodedBytes)
        frames.push(entry.frame)
        if (entry.frame.cacheHit) cacheHits += 1
        else cacheMisses += 1
        nextToCommit += 1
        while (startNext())
        {
          // refill window as earlier frames commit in input order
        }
      }
      if (nextToCommit < pending.length && !settled.has(nextToCommit))
      {
        await new Promise<void>((resolveWait) =>
        {
          wake = resolveWait
        })
      }
    }
    return Object.freeze({
      identity: cache.identity,
      frames: Object.freeze(frames),
      usage: Object.freeze({
        preparedFrames: frames.length,
        pixelVisits: batchBudget.usage().pixelVisits,
        outputBytes: totalOutputBytes,
        peakDecodedBytes,
      }),
      cacheHits,
      cacheMisses,
    })
  }
  finally
  {
    if (ownedCache)
    {
      await cache.close()
    }
    if (inFlight.size > 0)
    {
      await Promise.allSettled([...inFlight.values()])
    }
  }
}
