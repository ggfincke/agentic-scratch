// packages/sb3/src/edit-admission/edit-admission-limits.ts
// frozen default & hard resource ceilings for edit admission

import {
  DEFAULT_SB3_LIMITS,
  HARD_SB3_LIMITS,
  LARGE_PROJECT_SB3_LIMITS,
  type Sb3Limits,
} from '../admission/limits.js'

export interface EditAdmissionLimits
{
  maxJsonDepth: number
  maxMembersPerContainer: number
  maxJsonNodes: number
  // admission bounds strings only through project.json bytes; workspace compiles charge authored source strings
  // against this & evidence hashes accept strings up to its hard value
  maxStringCodeUnits: number
  maxTargets: number
  maxBlockRecords: number
  maxScriptRoots: number
  maxDeclarationRecords: number
  maxProcedureParametersPerProcedure: number
  maxProcedureParametersTotal: number
  maxProcedureMutationStringBytes: number
  maxProcedureMutationStringsTotalBytes: number
  maxListItemsPerList: number
  maxMonitorParamsPerMonitor: number
  maxMonitorListSnapshotItemsPerMonitor: number
  maxRuntimeScalarSlots: number
  maxCommentRecords: number
  maxMonitorRecords: number
  maxCostumeRecords: number
  maxCostumesPerTarget: number
  maxSoundRecords: number
  maxSoundsPerTarget: number
  maxIndexedSemanticRecords: number
  maxPngWidth: number
  maxPngHeight: number
  maxPngCanvasPixels: number
  maxPngInflatedSampleBytes: number
  maxApngFrames: number
  maxApngCumulativeFramePixels: number
  maxApngCumulativeInflatedSampleBytes: number
  maxPngReferencePixels: number
  maxPngDecodedRgbaBytes: number
}

export type EditAdmissionLimitOptions = Partial<EditAdmissionLimits>

export const DEFAULT_EDIT_ADMISSION_LIMITS: Readonly<EditAdmissionLimits> =
  Object.freeze({
    maxJsonDepth: 128,
    maxMembersPerContainer: 100_000,
    maxJsonNodes: 2_000_000,
    maxStringCodeUnits: 1024 * 1024,
    maxTargets: 256,
    maxBlockRecords: 40_000,
    maxScriptRoots: 4_096,
    maxDeclarationRecords: 4_096,
    maxProcedureParametersPerProcedure: 64,
    maxProcedureParametersTotal: 4_096,
    maxProcedureMutationStringBytes: 128 * 1024,
    maxProcedureMutationStringsTotalBytes: 2 * 1024 * 1024,
    maxListItemsPerList: 25_000,
    maxMonitorParamsPerMonitor: 64,
    maxMonitorListSnapshotItemsPerMonitor: 25_000,
    maxRuntimeScalarSlots: 250_000,
    maxCommentRecords: 4_096,
    maxMonitorRecords: 4_096,
    maxCostumeRecords: 32_768,
    maxCostumesPerTarget: 2_048,
    maxSoundRecords: 2_048,
    maxSoundsPerTarget: 512,
    maxIndexedSemanticRecords: 50_000,
    maxPngWidth: 4_096,
    maxPngHeight: 4_096,
    maxPngCanvasPixels: 16_777_216,
    maxPngInflatedSampleBytes: 64 * 1024 * 1024,
    maxApngFrames: 4_096,
    maxApngCumulativeFramePixels: 134_217_728,
    maxApngCumulativeInflatedSampleBytes: 512 * 1024 * 1024,
    maxPngReferencePixels: 67_108_864,
    maxPngDecodedRgbaBytes: 256 * 1024 * 1024,
  })

export const HARD_EDIT_ADMISSION_LIMITS: Readonly<EditAdmissionLimits> =
  Object.freeze({
    maxJsonDepth: 128,
    maxMembersPerContainer: 400_000,
    maxJsonNodes: 16_000_000,
    maxStringCodeUnits: 16_000_000,
    maxTargets: 512,
    maxBlockRecords: 600_000,
    maxScriptRoots: 8_192,
    maxDeclarationRecords: 16_384,
    maxProcedureParametersPerProcedure: 128,
    maxProcedureParametersTotal: 8_192,
    maxProcedureMutationStringBytes: 256 * 1024,
    maxProcedureMutationStringsTotalBytes: 4 * 1024 * 1024,
    // launch base's wet foreground stores 138,845 native pixel runs in one list
    maxListItemsPerList: 150_000,
    maxMonitorParamsPerMonitor: 128,
    maxMonitorListSnapshotItemsPerMonitor: 50_000,
    maxRuntimeScalarSlots: 4_000_000,
    maxCommentRecords: 8_192,
    maxMonitorRecords: 8_192,
    // msis3's four zones hold 92.9k costume records
    maxCostumeRecords: 400_000,
    maxCostumesPerTarget: 32_768,
    maxSoundRecords: 4_096,
    maxSoundsPerTarget: 1_024,
    maxIndexedSemanticRecords: 1_000_000,
    maxPngWidth: 4_096,
    maxPngHeight: 4_096,
    maxPngCanvasPixels: 16_777_216,
    maxPngInflatedSampleBytes: 64 * 1024 * 1024,
    maxApngFrames: 4_096,
    maxApngCumulativeFramePixels: 134_217_728,
    maxApngCumulativeInflatedSampleBytes: 512 * 1024 * 1024,
    maxPngReferencePixels: 268_435_456,
    maxPngDecodedRgbaBytes: 1024 * 1024 * 1024,
  })

export const RESOURCE_PROFILE_NAMES_V1 = [
  'standard',
  'large-project',
  'compact-media',
] as const

export type ResourceProfileNameV1 = (typeof RESOURCE_PROFILE_NAMES_V1)[number]

// a trusted host's resource budget; only host code selects one, & files or requests may only lower its limits
export interface ResourceProfileV1
{
  readonly name: ResourceProfileNameV1
  // the budget when the host names no limit
  readonly editDefaults: Readonly<EditAdmissionLimits>
  // the most any option may raise a limit to
  readonly editCeilings: Readonly<EditAdmissionLimits>
  readonly archiveDefaults: Readonly<Sb3Limits>
  readonly archiveCeilings: Readonly<Sb3Limits>
}

function elevatedProfile(
  name: ResourceProfileNameV1,
  raised: Partial<EditAdmissionLimits>
): ResourceProfileV1
{
  const edit = Object.freeze({ ...HARD_EDIT_ADMISSION_LIMITS, ...raised })
  const archive =
    name === 'large-project' ? LARGE_PROJECT_SB3_LIMITS : HARD_SB3_LIMITS
  return Object.freeze({
    name,
    editDefaults: edit,
    editCeilings: edit,
    archiveDefaults: archive,
    archiveCeilings: archive,
  })
}

// standard keeps the untrusted defaults; large-project fits msis3's hfr campaign (3.75M slots) & compact-media its
// compact scratch campaign (897,062,549 reference pixels) w/ a decoded budget 4 bytes under 4 GiB
export const RESOURCE_PROFILES_V1: Readonly<
  Record<ResourceProfileNameV1, ResourceProfileV1>
> = Object.freeze({
  standard: Object.freeze({
    name: 'standard',
    editDefaults: DEFAULT_EDIT_ADMISSION_LIMITS,
    editCeilings: HARD_EDIT_ADMISSION_LIMITS,
    archiveDefaults: DEFAULT_SB3_LIMITS,
    archiveCeilings: HARD_SB3_LIMITS,
  }),
  'large-project': elevatedProfile('large-project', {
    // independent module tables took 9,552,452 slots in the 14-module capacity run
    maxRuntimeScalarSlots: 10_000_000,
    // the 14-module stress workspace references 369,750,455 pixels before lowering
    maxPngDecodedRgbaBytes: 2 * 1024 * 1024 * 1024,
    maxPngReferencePixels: 536_870_912,
    maxBlockRecords: 1_000_000,
    maxIndexedSemanticRecords: 2_000_000,
    maxJsonNodes: 32_000_000,
  }),
  'compact-media': elevatedProfile('compact-media', {
    maxPngDecodedRgbaBytes: 4_294_967_292,
    maxPngReferencePixels: 1_073_741_823,
  }),
})

export function resourceProfileV1(
  name: ResourceProfileNameV1 = 'standard'
): ResourceProfileV1
{
  if (!(RESOURCE_PROFILE_NAMES_V1 as readonly unknown[]).includes(name))
    throw new RangeError(`unknown resource profile ${String(name)}`)
  return RESOURCE_PROFILES_V1[name]
}

// the widest ceiling any profile allows per key; source shape checks stop here & builds charge their resolved limits
export const WIDEST_EDIT_ADMISSION_LIMITS_V1: Readonly<EditAdmissionLimits> =
  Object.freeze(
    Object.fromEntries(
      Object.keys(HARD_EDIT_ADMISSION_LIMITS).map((key) => [
        key,
        Math.max(
          ...RESOURCE_PROFILE_NAMES_V1.map(
            (name) =>
              RESOURCE_PROFILES_V1[name].editCeilings[
                key as keyof EditAdmissionLimits
              ]
          )
        ),
      ])
    ) as unknown as EditAdmissionLimits
  )

export function resolveEditAdmissionLimits(
  options: EditAdmissionLimitOptions = {},
  profile: ResourceProfileNameV1 = 'standard'
): EditAdmissionLimits
{
  const { editDefaults, editCeilings } = resourceProfileV1(profile)
  const limits = { ...editDefaults, ...options }
  for (const key of Object.keys(limits) as Array<keyof EditAdmissionLimits>)
  {
    const value = limits[key]
    const hard = editCeilings[key]
    if (!Number.isSafeInteger(value) || value < 0 || value > hard)
    {
      throw new RangeError(
        `${key} must be a nonnegative safe integer at most ${hard}`
      )
    }
  }
  return limits
}
