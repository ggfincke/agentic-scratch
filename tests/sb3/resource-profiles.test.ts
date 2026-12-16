// tests/sb3/resource-profiles.test.ts
// resource profiles refuse untrusted raises, reach admission, & split static PNG from APNG accounting

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'

import {
  admitPackedProjectForEdit,
  admitSb3ForEdit,
  buildFixtureSb3,
  classifyMediaForPreservation,
  classifyProjectMedia,
  DEFAULT_EDIT_ADMISSION_LIMITS,
  HARD_EDIT_ADMISSION_LIMITS,
  MEDIA_CLASSIFICATION_CODES,
  md5Hex,
  pngStaticInflatedSampleBudgetV1,
  resolveEditAdmissionLimits,
  resolveHardBoundedSb3Limits,
  resourceProfileV1,
  unpackSb3,
  type Asset,
  type EditAdmissionLimits,
  type ProjectJson,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'

import { pngChunk } from '../helpers/png.js'

const ELEVATED_SLOTS = 10_000_000
const COMPACT_RGBA = 4_294_967_292

test('standard refuses raises past its ceiling & unknown profile names', async () =>
{
  assert.throws(
    () => resolveEditAdmissionLimits({ maxRuntimeScalarSlots: ELEVATED_SLOTS }),
    RangeError
  )
  assert.throws(
    () => resolveEditAdmissionLimits({ maxPngDecodedRgbaBytes: COMPACT_RGBA }),
    RangeError
  )
  assert.throws(
    () => resourceProfileV1('huge' as ResourceProfileNameV1),
    /unknown resource profile/
  )
  // each elevated profile raises only its own keys
  assert.throws(
    () =>
      resolveEditAdmissionLimits(
        { maxPngDecodedRgbaBytes: COMPACT_RGBA },
        'large-project'
      ),
    RangeError
  )
  assert.throws(
    () =>
      resolveEditAdmissionLimits(
        { maxRuntimeScalarSlots: ELEVATED_SLOTS },
        'compact-media'
      ),
    RangeError
  )

  const { sb3 } = await buildFixtureSb3()
  await assert.rejects(
    admitSb3ForEdit(sb3, {
      editLimits: { maxRuntimeScalarSlots: ELEVATED_SLOTS },
    }),
    RangeError
  )
  await assert.rejects(
    admitSb3ForEdit(sb3, {
      resourceProfile: 'huge' as ResourceProfileNameV1,
    }),
    /unknown resource profile/
  )
})

test('trusted elevated profiles accept their raised ceilings', () =>
{
  assert.deepEqual(resolveEditAdmissionLimits(), {
    ...DEFAULT_EDIT_ADMISSION_LIMITS,
  })
  assert.deepEqual(resourceProfileV1().editCeilings, HARD_EDIT_ADMISSION_LIMITS)
  assert.equal(HARD_EDIT_ADMISSION_LIMITS.maxListItemsPerList, 150_000)

  const archive = { maxProjectJsonBytes: 256 * 1024 * 1024 }
  assert.throws(() => resolveHardBoundedSb3Limits(archive), RangeError)
  assert.throws(
    () => resolveHardBoundedSb3Limits(archive, 'compact-media'),
    RangeError
  )
  assert.equal(
    resolveHardBoundedSb3Limits(archive, 'large-project').maxProjectJsonBytes,
    archive.maxProjectJsonBytes
  )

  const large = resolveEditAdmissionLimits(undefined, 'large-project')
  assert.equal(large.maxRuntimeScalarSlots, ELEVATED_SLOTS)
  assert.throws(
    () =>
      resolveEditAdmissionLimits(
        { maxRuntimeScalarSlots: ELEVATED_SLOTS + 1 },
        'large-project'
      ),
    RangeError
  )
  assert.deepEqual(large, {
    ...HARD_EDIT_ADMISSION_LIMITS,
    maxRuntimeScalarSlots: ELEVATED_SLOTS,
    maxPngDecodedRgbaBytes: 2 ** 31,
    maxPngReferencePixels: 2 ** 29,
    maxBlockRecords: 1_000_000,
    maxIndexedSemanticRecords: 2_000_000,
    maxJsonNodes: 32_000_000,
  })

  const compact = resolveEditAdmissionLimits(
    { maxPngDecodedRgbaBytes: COMPACT_RGBA },
    'compact-media'
  )
  assert.equal(compact.maxPngDecodedRgbaBytes, COMPACT_RGBA)
  assert.equal(compact.maxPngReferencePixels, 1_073_741_823)
  assert.equal(
    compact.maxRuntimeScalarSlots,
    HARD_EDIT_ADMISSION_LIMITS.maxRuntimeScalarSlots
  )
})

test('admission resolves its limits through the host profile', async () =>
{
  const { sb3 } = await buildFixtureSb3()

  const standard = await admitSb3ForEdit(sb3)
  assert.deepEqual(standard.limits, { ...DEFAULT_EDIT_ADMISSION_LIMITS })

  const large = await admitSb3ForEdit(sb3, { resourceProfile: 'large-project' })
  assert.equal(large.limits.maxRuntimeScalarSlots, ELEVATED_SLOTS)
  assert.deepEqual(
    large.limits,
    resolveEditAdmissionLimits({}, 'large-project')
  )

  // an explicit option inside the elevated ceiling passes through untouched
  const raised = await admitSb3ForEdit(sb3, {
    editLimits: { maxRuntimeScalarSlots: 5_000_000 },
    resourceProfile: 'large-project',
  })
  assert.equal(raised.limits.maxRuntimeScalarSlots, 5_000_000)

  const unpacked = await unpackSb3(sb3)
  const packed = await admitPackedProjectForEdit(
    unpacked.projectJsonText,
    unpacked.assets,
    { resourceProfile: 'compact-media' }
  )
  assert.equal(packed.limits.maxPngDecodedRgbaBytes, COMPACT_RGBA)
  await assert.rejects(
    admitPackedProjectForEdit(unpacked.projectJsonText, unpacked.assets, {
      editLimits: { maxPngDecodedRgbaBytes: COMPACT_RGBA },
    }),
    RangeError
  )
})

// an 8x8 RGBA PNG; w/ animated set it carries one default-image APNG frame
function pngFixture(animated: boolean, bitDepth = 8): Uint8Array
{
  const size = 8
  const ihdr = new Uint8Array(13)
  const header = new DataView(ihdr.buffer)
  header.setUint32(0, size)
  header.setUint32(4, size)
  ihdr.set([bitDepth, 6, 0, 0, 0], 8)
  const rows = new Uint8Array(((size * 4 * bitDepth) / 8 + 1) * size)
  const chunks = [pngChunk('IHDR', ihdr)]
  if (animated)
  {
    const actl = new Uint8Array(8)
    new DataView(actl.buffer).setUint32(0, 1)
    const fctl = new Uint8Array(26)
    const frame = new DataView(fctl.buffer)
    frame.setUint32(4, size)
    frame.setUint32(8, size)
    frame.setUint16(20, 1)
    frame.setUint16(22, 10)
    chunks.push(pngChunk('acTL', actl), pngChunk('fcTL', fctl))
  }
  chunks.push(
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', new Uint8Array())
  )
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  return Uint8Array.from([
    ...signature,
    ...chunks.flatMap((chunk) => [...chunk]),
  ])
}

function costumeOf(name: string, bytes: Uint8Array)
{
  const assetId = md5Hex(bytes)
  return {
    name,
    assetId,
    md5ext: `${assetId}.png`,
    dataFormat: 'png',
    rotationCenterX: 4,
    rotationCenterY: 4,
  }
}

function stageProject(costumes: ReturnType<typeof costumeOf>[]): ProjectJson
{
  return {
    targets: [{ isStage: true, name: 'Stage', costumes, sounds: [] }],
  } as unknown as ProjectJson
}

test('static PNG & APNG references charge independent, order-free budgets', async () =>
{
  // 16-bit samples inflate past their decoded RGBA, so the static budget is reachable
  const still = pngFixture(false, 16)
  const moving = pngFixture(true)
  const stillCostume = costumeOf('still', still)
  const movingCostume = costumeOf('moving', moving)
  const assets: Asset[] = [
    { path: stillCostume.md5ext, bytes: still },
    { path: movingCostume.md5ext, bytes: moving },
  ]

  const stillClass = await classifyMediaForPreservation(
    still,
    DEFAULT_EDIT_ADMISSION_LIMITS,
    true
  )
  const movingClass = await classifyMediaForPreservation(
    moving,
    DEFAULT_EDIT_ADMISSION_LIMITS,
    true
  )
  assert.ok(
    stillClass.outcome === 'metadataClassified' &&
      movingClass.outcome === 'metadataClassified'
  )
  assert.equal(stillClass.features.apng, false)
  assert.equal(movingClass.features.apng, true)
  const stillCost =
    stillClass.inflatedSampleBytes +
    stillClass.cumulativeFrameInflatedSampleBytes
  const movingCost =
    movingClass.inflatedSampleBytes +
    movingClass.cumulativeFrameInflatedSampleBytes
  const decoded = (stillClass.canvasPixels + movingClass.canvasPixels) * 4

  // * each kind fits its own budget while their sum overflows any one budget
  const budget = Math.max(stillCost, movingCost, decoded)
  const split: EditAdmissionLimits = {
    ...DEFAULT_EDIT_ADMISSION_LIMITS,
    maxApngCumulativeInflatedSampleBytes: budget,
    maxPngDecodedRgbaBytes: budget,
  }
  assert.equal(pngStaticInflatedSampleBudgetV1(split), budget)
  assert.ok(stillCost + movingCost > budget)
  for (const order of [
    [stillCostume, movingCostume],
    [movingCostume, stillCostume],
  ])
  {
    const result = await classifyProjectMedia(
      stageProject(order),
      assets,
      split
    )
    assert.equal(
      result.metrics.pngReferenceInflatedSampleBytes,
      stillCost + movingCost
    )
  }

  // a second animated reference overflows the APNG key even w/ a roomy static budget
  const apngTight: EditAdmissionLimits = {
    ...DEFAULT_EDIT_ADMISSION_LIMITS,
    maxApngCumulativeInflatedSampleBytes: movingCost,
    maxPngDecodedRgbaBytes: 1 << 20,
  }
  const twice = { ...movingCostume, name: 'moving-2' }
  for (const order of [
    [stillCostume, movingCostume, twice],
    [movingCostume, twice, stillCostume],
  ])
  {
    await assert.rejects(
      classifyProjectMedia(stageProject(order), assets, apngTight),
      { code: MEDIA_CLASSIFICATION_CODES.referenceWorkExceeded }
    )
  }

  // static inflate is bounded by max(decoded, APNG), not by the decoded key alone
  const stillDecoded = stillClass.canvasPixels * 4
  const stillOnly = assets.slice(0, 1)
  assert.ok(stillCost > stillDecoded)
  const staticTight: EditAdmissionLimits = {
    ...DEFAULT_EDIT_ADMISSION_LIMITS,
    maxApngCumulativeInflatedSampleBytes: stillDecoded,
    maxPngDecodedRgbaBytes: stillDecoded,
  }
  await assert.rejects(
    classifyProjectMedia(stageProject([stillCostume]), stillOnly, staticTight),
    { code: MEDIA_CLASSIFICATION_CODES.referenceWorkExceeded }
  )
  const staticRoom = {
    ...staticTight,
    maxApngCumulativeInflatedSampleBytes: stillCost,
  }
  const admitted = await classifyProjectMedia(
    stageProject([stillCostume]),
    stillOnly,
    staticRoom
  )
  assert.equal(admitted.metrics.pngReferenceInflatedSampleBytes, stillCost)
})
