// tests/sb3/archive-integrity.test.ts
// archive cache identity, STORE level, ZIP64 counts, & bounded PNG batches

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'

import { PNG } from 'pngjs'

import {
  admitSb3,
  ASSET_PIPELINE_CODES_V2,
  AssetPipelineErrorV2,
  HARD_SB3_LIMITS,
  packSb3,
  preparePngBatch,
  SB3_ADMISSION_CODES,
  Sb3AdmissionError,
  type Asset,
  type PngBatchFrameInputV1,
} from '@scratch-agent/sb3'

const ROOT = resolve(import.meta.dirname, '../..')
const FIXED_DATE = new Date('2025-01-02T03:04:06.000Z')
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8
const ZIP64_COUNT_BOUNDARY = 0xffff

interface PythonZipEntry
{
  name: string
  compressType: number
  compressSize: number
  fileSize: number
  crc: number
  dataHex: string
}

interface PythonZipInspection
{
  bad: string | null
  entries: PythonZipEntry[]
}

interface PythonZipSummary
{
  bad: string | null
  count: number
  projectJson: string
}

const PY_INSPECT_ZIP = [
  'import io, json, sys, zipfile',
  'mode = sys.argv[1]',
  'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as zf:',
  '    bad = zf.testzip()',
  '    infos = zf.infolist()',
  '    if mode == "summary":',
  '        out = {',
  '            "bad": bad,',
  '            "count": len(infos),',
  '            "projectJson": zf.read("project.json").decode("utf-8"),',
  '        }',
  '    else:',
  '        out = {',
  '            "bad": bad,',
  '            "entries": [',
  '                {',
  '                    "name": info.filename,',
  '                    "compressType": info.compress_type,',
  '                    "compressSize": info.compress_size,',
  '                    "fileSize": info.file_size,',
  '                    "crc": info.CRC,',
  '                    "dataHex": zf.read(info).hex(),',
  '                }',
  '                for info in infos',
  '            ],',
  '        }',
  'print(json.dumps(out))',
].join('\n')

function runPythonZip<T>(
  archive: Uint8Array,
  mode: 'full' | 'summary'
): T | null
{
  const run = spawnSync(
    'uv',
    [
      'run',
      '--offline',
      '--locked',
      'python',
      '-B',
      '-c',
      PY_INSPECT_ZIP,
      mode,
    ],
    {
      cwd: ROOT,
      input: Buffer.from(archive),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }
  )
  if (run.error && (run.error as NodeJS.ErrnoException).code === 'ENOENT')
  {
    return null
  }
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout) as T
}

function entryByName(
  inspection: PythonZipInspection,
  name: string
): PythonZipEntry
{
  const found = inspection.entries.find((entry) => entry.name === name)
  assert.ok(found, `missing ZIP entry ${JSON.stringify(name)}`)
  return found
}

function assertEntryPayload(
  entry: PythonZipEntry,
  expectedBytes: Uint8Array,
  expectedMethod: number
): void
{
  assert.equal(entry.compressType, expectedMethod)
  assert.equal(entry.fileSize, expectedBytes.byteLength)
  if (expectedMethod === ZIP_METHOD_STORE)
  {
    assert.equal(entry.compressSize, expectedBytes.byteLength)
  }
  else
  {
    assert.ok(entry.compressSize > 0)
    assert.ok(entry.compressSize < expectedBytes.byteLength)
  }
  assert.deepEqual(
    Buffer.from(entry.dataHex, 'hex'),
    Buffer.from(expectedBytes)
  )
}

function mutateZip(
  archive: Uint8Array,
  mutate: (view: DataView, eocd: number, zip64: number) => void
): Uint8Array
{
  const copy = archive.slice()
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength)
  const eocd = copy.byteLength - 22
  const zip64 = eocd - 20 - 56
  mutate(view, eocd, zip64)
  return copy
}

function spriteSheetPng(): Buffer
{
  const width = 16
  const height = 4
  const image = new PNG({ width, height })
  const colors = [
    [220, 40, 40, 255],
    [40, 200, 60, 255],
    [40, 80, 220, 255],
    [230, 190, 40, 255],
  ] as const
  for (let y = 0; y < height; y += 1)
  {
    for (let x = 0; x < width; x += 1)
    {
      const color = colors[Math.floor(x / 4)]!
      image.data.set(color, (y * width + x) * 4)
    }
  }
  return PNG.sync.write(image, {
    colorType: 6,
    bitDepth: 8,
    inputHasAlpha: true,
  })
}

async function capturePipelineError(
  operation: Promise<unknown>
): Promise<AssetPipelineErrorV2>
{
  try
  {
    await operation
  }
  catch (error)
  {
    assert.ok(error instanceof AssetPipelineErrorV2)
    return error
  }
  assert.fail('expected AssetPipelineErrorV2 refusal')
}

test('packSb3 isolates BOM-colliding names & matches cold vs warm bytes', async (t) =>
{
  const projectJson = '{"targets":[]}'
  const plainName = 't5-bom-icon.txt'
  const bomName = '\uFEFFt5-bom-icon.txt'
  const plainBytes = Buffer.from(
    't5-bom-plain-payload-aaaa-0001:'.repeat(8),
    'utf8'
  )
  const bomBytes = Buffer.from(
    't5-bom-other-payload-bbbb-0002:'.repeat(8),
    'utf8'
  )
  assert.equal(plainBytes.byteLength, bomBytes.byteLength)
  assert.notEqual(Buffer.compare(plainBytes, bomBytes), 0)

  const opts = { date: FIXED_DATE }
  const coldBoth = await packSb3(
    projectJson,
    [
      { path: plainName, bytes: plainBytes },
      { path: bomName, bytes: bomBytes },
    ],
    opts
  )
  const warmBoth = await packSb3(
    projectJson,
    [
      { path: plainName, bytes: plainBytes },
      { path: bomName, bytes: bomBytes },
    ],
    opts
  )
  const warmReversed = await packSb3(
    projectJson,
    [
      { path: bomName, bytes: bomBytes },
      { path: plainName, bytes: plainBytes },
    ],
    opts
  )
  assert.deepEqual(warmBoth, coldBoth)
  assert.deepEqual(warmReversed, coldBoth)

  const warmPlainOnly = await packSb3(
    projectJson,
    [{ path: plainName, bytes: plainBytes }],
    opts
  )
  const warmBomOnly = await packSb3(
    projectJson,
    [{ path: bomName, bytes: bomBytes }],
    opts
  )

  // single-entry fresh payload also matches byte-for-byte cold vs warm
  const singleBytes = Buffer.from('t5-single-cold-warm:'.repeat(8), 'utf8')
  const coldSingle = await packSb3(
    projectJson,
    [{ path: 't5-single.txt', bytes: singleBytes }],
    opts
  )
  const warmSingle = await packSb3(
    projectJson,
    [{ path: 't5-single.txt', bytes: singleBytes }],
    opts
  )
  assert.deepEqual(warmSingle, coldSingle)

  const bothZip = runPythonZip<PythonZipInspection>(coldBoth, 'full')
  if (bothZip === null)
  {
    t.skip('uv is not on PATH')
    return
  }
  assert.equal(bothZip.bad, null)
  assert.deepEqual(
    bothZip.entries.map((entry) => entry.name),
    ['project.json', plainName, bomName]
  )
  assertEntryPayload(
    entryByName(bothZip, plainName),
    plainBytes,
    ZIP_METHOD_DEFLATE
  )
  assertEntryPayload(
    entryByName(bothZip, bomName),
    bomBytes,
    ZIP_METHOD_DEFLATE
  )

  const plainZip = runPythonZip<PythonZipInspection>(warmPlainOnly, 'full')!
  assert.equal(plainZip.bad, null)
  assert.deepEqual(
    plainZip.entries.map((entry) => entry.name),
    ['project.json', plainName]
  )
  assertEntryPayload(
    entryByName(plainZip, plainName),
    plainBytes,
    ZIP_METHOD_DEFLATE
  )

  const bomZip = runPythonZip<PythonZipInspection>(warmBomOnly, 'full')!
  assert.equal(bomZip.bad, null)
  assert.deepEqual(
    bomZip.entries.map((entry) => entry.name),
    ['project.json', bomName]
  )
  assertEntryPayload(entryByName(bomZip, bomName), bomBytes, ZIP_METHOD_DEFLATE)
})

test('packSb3 writes STORE at compressionLevel 0 & isolates it from DEFLATE cache', async (t) =>
{
  const projectJson = JSON.stringify({ targets: [], pad: 'p'.repeat(16_384) })
  const projectBytes = Buffer.from(projectJson, 'utf8')
  const assetBytes = Buffer.from('t5-store-payload-'.repeat(1024), 'utf8')
  const assets: Asset[] = [{ path: 't5-store.txt', bytes: assetBytes }]

  const storedCold = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    compressionLevel: 0,
  })
  const storedWarm = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    compressionLevel: 0,
  })
  assert.deepEqual(storedWarm, storedCold)

  const deflated = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    compressionLevel: 6,
  })
  assert.ok(deflated.byteLength < storedCold.byteLength)

  const storedAfterDeflate = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    compressionLevel: 0,
  })
  assert.deepEqual(storedAfterDeflate, storedCold)

  const mixedStoreProject = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    projectJsonCompressionLevel: 0,
    assetCompressionLevel: 6,
  })
  const mixedStoreAsset = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    projectJsonCompressionLevel: 6,
    assetCompressionLevel: 0,
  })

  for (const archive of [
    storedCold,
    deflated,
    mixedStoreProject,
    mixedStoreAsset,
  ])
  {
    const admitted = await admitSb3(archive)
    assert.equal(admitted.projectJsonText, projectJson)
    assert.equal(admitted.assets.length, 1)
    assert.deepEqual(Buffer.from(admitted.assets[0]!.bytes), assetBytes)
  }

  const storedZip = runPythonZip<PythonZipInspection>(storedCold, 'full')
  if (storedZip === null)
  {
    t.skip('uv is not on PATH')
    return
  }
  assert.equal(storedZip.bad, null)
  assertEntryPayload(
    entryByName(storedZip, 'project.json'),
    projectBytes,
    ZIP_METHOD_STORE
  )
  assertEntryPayload(
    entryByName(storedZip, 't5-store.txt'),
    assetBytes,
    ZIP_METHOD_STORE
  )

  const deflatedZip = runPythonZip<PythonZipInspection>(deflated, 'full')!
  assert.equal(deflatedZip.bad, null)
  assertEntryPayload(
    entryByName(deflatedZip, 'project.json'),
    projectBytes,
    ZIP_METHOD_DEFLATE
  )
  assertEntryPayload(
    entryByName(deflatedZip, 't5-store.txt'),
    assetBytes,
    ZIP_METHOD_DEFLATE
  )

  const mixedProjectZip = runPythonZip<PythonZipInspection>(
    mixedStoreProject,
    'full'
  )!
  assert.equal(mixedProjectZip.bad, null)
  assertEntryPayload(
    entryByName(mixedProjectZip, 'project.json'),
    projectBytes,
    ZIP_METHOD_STORE
  )
  assertEntryPayload(
    entryByName(mixedProjectZip, 't5-store.txt'),
    assetBytes,
    ZIP_METHOD_DEFLATE
  )

  const mixedAssetZip = runPythonZip<PythonZipInspection>(
    mixedStoreAsset,
    'full'
  )!
  assert.equal(mixedAssetZip.bad, null)
  assertEntryPayload(
    entryByName(mixedAssetZip, 'project.json'),
    projectBytes,
    ZIP_METHOD_DEFLATE
  )
  assertEntryPayload(
    entryByName(mixedAssetZip, 't5-store.txt'),
    assetBytes,
    ZIP_METHOD_STORE
  )
})

test('ZIP64 count boundary admits 65,535 entries & refuses inconsistent counts', async () =>
{
  const projectJson = '{"targets":[]}'
  const empty = new Uint8Array(0)
  const assets: Asset[] = Array.from(
    { length: ZIP64_COUNT_BOUNDARY - 1 },
    (_, index) => ({
      path: `e${index.toString(36)}.txt`,
      bytes: empty,
    })
  )
  const archive = await packSb3(projectJson, assets, {
    date: FIXED_DATE,
    compressionLevel: 0,
  })

  const eocd = archive.byteLength - 22
  const view = new DataView(archive.buffer, archive.byteOffset, archive.length)
  assert.equal(view.getUint16(eocd + 8, true), ZIP64_COUNT_BOUNDARY)
  assert.equal(view.getUint16(eocd + 10, true), ZIP64_COUNT_BOUNDARY)
  assert.equal(view.getUint32(eocd - 20, true), 0x07064b50)
  assert.equal(view.getUint32(eocd - 76, true), 0x06064b50)
  assert.equal(view.getBigUint64(eocd - 52, true), BigInt(ZIP64_COUNT_BOUNDARY))
  assert.equal(view.getBigUint64(eocd - 44, true), BigInt(ZIP64_COUNT_BOUNDARY))

  const admitted = await admitSb3(archive, { limits: HARD_SB3_LIMITS })
  assert.equal(admitted.metrics.entryCount, ZIP64_COUNT_BOUNDARY)
  assert.equal(admitted.metrics.assetCount, ZIP64_COUNT_BOUNDARY - 1)
  assert.equal(admitted.projectJsonText, projectJson)

  const summary = runPythonZip<PythonZipSummary>(archive, 'summary')
  if (summary !== null)
  {
    assert.equal(summary.bad, null)
    assert.equal(summary.count, ZIP64_COUNT_BOUNDARY)
    assert.equal(summary.projectJson, projectJson)
  }

  const diskMismatch = mutateZip(archive, (mutated, _eocd, zip64) =>
  {
    mutated.setBigUint64(zip64 + 24, BigInt(ZIP64_COUNT_BOUNDARY - 1), true)
  })
  const belowBoundary = mutateZip(archive, (mutated, _eocd, zip64) =>
  {
    mutated.setBigUint64(zip64 + 24, BigInt(ZIP64_COUNT_BOUNDARY - 1), true)
    mutated.setBigUint64(zip64 + 32, BigInt(ZIP64_COUNT_BOUNDARY - 1), true)
  })
  const overCentralCount = mutateZip(archive, (mutated, _eocd, zip64) =>
  {
    mutated.setBigUint64(zip64 + 24, BigInt(ZIP64_COUNT_BOUNDARY + 1), true)
    mutated.setBigUint64(zip64 + 32, BigInt(ZIP64_COUNT_BOUNDARY + 1), true)
  })
  const halfSentinel = mutateZip(archive, (mutated, endOffset) =>
  {
    mutated.setUint16(endOffset + 8, 1, true)
  })

  for (const [corrupt, expectedCode] of [
    [diskMismatch, SB3_ADMISSION_CODES.zip64Unsupported],
    [belowBoundary, SB3_ADMISSION_CODES.zip64Unsupported],
    [overCentralCount, SB3_ADMISSION_CODES.archiveInvalid],
    [halfSentinel, SB3_ADMISSION_CODES.zip64Unsupported],
  ] as const)
  {
    await assert.rejects(
      () => admitSb3(corrupt, { limits: HARD_SB3_LIMITS }),
      (error: unknown) =>
        error instanceof Sb3AdmissionError && error.code === expectedCode
    )
  }
})

test('preparePngBatch keeps first refusal deterministic across workers & cache', async (t) =>
{
  const cacheDir = mkdtempSync(resolve(tmpdir(), 'scratch-t5-png-cache-'))
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }))

  const sheetBytes = spriteSheetPng()
  const validFrames: PngBatchFrameInputV1[] = [0, 4, 8].map((x) => ({
    bytes: sheetBytes,
    slice: { x, y: 0, width: 4, height: 4 },
  }))
  const sourceMismatch: PngBatchFrameInputV1 = {
    bytes: sheetBytes,
    expectedSourceSha256: '0'.repeat(64),
  }

  const cold = await preparePngBatch(validFrames, { workers: 1 })
  const warmSeed = await preparePngBatch(validFrames, {
    workers: 2,
    cacheDir,
  })
  const warmHit = await preparePngBatch(validFrames, {
    workers: 2,
    cacheDir,
  })
  assert.equal(warmHit.cacheHits, validFrames.length)
  assert.equal(warmHit.cacheMisses, 0)
  assert.deepEqual(warmSeed.usage, cold.usage)
  assert.deepEqual(warmHit.usage, cold.usage)
  for (let index = 0; index < validFrames.length; index += 1)
  {
    assert.equal(
      warmHit.frames[index]!.outputSha256,
      cold.frames[index]!.outputSha256
    )
    assert.deepEqual(warmHit.frames[index]!.bytes, cold.frames[index]!.bytes)
  }

  const singleFrameVisits = cold.frames[0]!.costs.pixelVisits
  const twoFrameVisits =
    cold.frames[0]!.costs.pixelVisits + cold.frames[1]!.costs.pixelVisits
  assert.ok(cold.usage.pixelVisits > twoFrameVisits)

  // index 2 trips aggregate pixel visits before index 3's synchronous mismatch
  const budgetFirstBatch = [...validFrames, sourceMismatch]
  const expectedMessage = `preprocessing pixel visits exceed ${twoFrameVisits}`
  for (const cacheMode of ['cold', 'warm'] as const)
  {
    for (const workers of [1, 2, 4])
    {
      const refusal = await capturePipelineError(
        preparePngBatch(budgetFirstBatch, {
          workers,
          cacheDir: cacheMode === 'warm' ? cacheDir : undefined,
          limits: { maxPixelVisits: twoFrameVisits },
        })
      )
      assert.equal(refusal.code, ASSET_PIPELINE_CODES_V2.budgetExceeded)
      assert.equal(refusal.message, expectedMessage)
    }
  }

  // index 1's mismatch precedes the later aggregate budget overflow
  const mismatchFirstBatch = [
    validFrames[0]!,
    sourceMismatch,
    validFrames[1]!,
    validFrames[2]!,
  ]
  for (const cacheMode of ['cold', 'warm'] as const)
  {
    for (const workers of [1, 4])
    {
      const refusal = await capturePipelineError(
        preparePngBatch(mismatchFirstBatch, {
          workers,
          cacheDir: cacheMode === 'warm' ? cacheDir : undefined,
          limits: { maxPixelVisits: twoFrameVisits },
        })
      )
      assert.equal(refusal.code, ASSET_PIPELINE_CODES_V2.sourceChanged)
    }
  }

  // warm cache hits still respect a lowered single-frame budget
  for (const workers of [1, 2])
  {
    const refusal = await capturePipelineError(
      preparePngBatch([validFrames[0]!], {
        workers,
        cacheDir,
        limits: { maxPixelVisits: singleFrameVisits - 1 },
      })
    )
    assert.equal(refusal.code, ASSET_PIPELINE_CODES_V2.budgetExceeded)
  }
})
