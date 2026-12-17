// packages/eval/src/edit-evaluation/edit-evaluation-matrix.ts
// reserve the complete bounded lane/scenario/side evaluation matrix before any dispatch

import {
  DEFAULT_PHASE_8_RESOURCE_POLICY,
  HARD_MAXIMUM_PHASE_8_RESOURCE_POLICY,
  resolvePhase8ResourcePolicy,
  type LaneRequirementV1,
} from '@scratch-agent/ir/edit'
import {
  MAX_TEMPORAL_BYTES,
  runtimeObservationCeilingV1,
  type RuntimeObservationCapsV1,
} from '@scratch-agent/runner'
import {
  resolveEditAdmissionLimits,
  resourceProfileV1,
  type EditAdmissionLimits,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'

import {
  editRuntimeHashV1,
  type EditEvaluationSideV1,
} from './edit-scenario-lowering.js'

export type EditEvaluationLaneV1 = LaneRequirementV1['lane']

type Phase8ResourcePolicyV1 = typeof DEFAULT_PHASE_8_RESOURCE_POLICY

// only the host selects a profile. keep standard budgets identical for replay.
export interface EditResourceProfileV1
{
  readonly name: ResourceProfileNameV1
  // the edit admission budget every semantic-edit preflight admits under
  readonly editLimits: Readonly<EditAdmissionLimits>
  // the runtime observation ceiling evaluation, its validation & replay share
  readonly observationCeiling: RuntimeObservationCapsV1
  // the phase 8 quota table; contract & plan overrides only lower it
  readonly resourcePolicy: Phase8ResourcePolicyV1
}

// elevated profiles size the cell trace from their observation ceiling & keep
// the frozen table's 4x chain from cell trace to attempt, session & server store
function elevatedResourcePolicyV1(
  ceiling: RuntimeObservationCapsV1
): Phase8ResourcePolicyV1
{
  const cellTraceBytes = Math.max(
    HARD_MAXIMUM_PHASE_8_RESOURCE_POLICY.structuredRuntimeTraceBytesPerLaneScenarioSide,
    ceiling.traceBytesPerCell
  )
  const attemptTraceBytes = 4 * cellTraceBytes
  const sessionArtifactBytes = 4 * attemptTraceBytes
  return Object.freeze({
    ...DEFAULT_PHASE_8_RESOURCE_POLICY,
    structuredRuntimeTraceBytesPerLaneScenarioSide: cellTraceBytes,
    structuredRuntimeTraceBytesPerEvaluationAttempt: attemptTraceBytes,
    editArtifactBytesPerSession: sessionArtifactBytes,
    editProjectArtifactBytesPerServer: 4 * sessionArtifactBytes,
  })
}

const EDIT_RESOURCE_PROFILES_V1 = new Map<
  ResourceProfileNameV1,
  EditResourceProfileV1
>()

export function editResourceProfileV1(
  name: ResourceProfileNameV1 = 'standard'
): EditResourceProfileV1
{
  const cached = EDIT_RESOURCE_PROFILES_V1.get(name)
  if (cached !== undefined) return cached
  const profile = resourceProfileV1(name)
  const editLimits = Object.freeze(resolveEditAdmissionLimits({}, name))
  const observationCeiling = runtimeObservationCeilingV1(editLimits)
  const resolved = Object.freeze({
    name: profile.name,
    editLimits,
    observationCeiling,
    resourcePolicy:
      profile.name === 'standard'
        ? DEFAULT_PHASE_8_RESOURCE_POLICY
        : elevatedResourcePolicyV1(observationCeiling),
  })
  EDIT_RESOURCE_PROFILES_V1.set(profile.name, resolved)
  return resolved
}

// projectPreflight runs once per artifact & is charged separately from the
// lane/scenario/side matrix, exactly as the quota table accounts for it
const PROJECT_PREFLIGHT_LANE: EditEvaluationLaneV1 = 'projectPreflight'

const MANDATORY_PREFLIGHT_ARTIFACT_COUNT_V1 = 2

interface EditEvaluationScenarioRequestV1
{
  readonly scenarioId: string
  readonly applicability: 'baselineAndCandidate' | 'candidateOnly'
  readonly semanticPolicySha256: string
}

export interface EditEvaluationMatrixCellV1
{
  readonly ordinal: number
  readonly lane: EditEvaluationLaneV1
  readonly scenarioId: string
  readonly side: EditEvaluationSideV1
  readonly disposition: 'required' | 'optional'
  readonly reservedTraceBytes: number
}

type EditEvaluationMatrixRefusalReasonV1 =
  | 'forbidden-lane-requested'
  | 'duplicate-scenario-id'
  | 'no-executable-lane'
  | 'no-scenario'
  | 'scenario-limit-exceeded'
  | 'cell-limit-exceeded'
  | 'attempt-trace-budget-exhausted'

export type EditEvaluationMatrixReservationV1 =
  | {
      readonly status: 'reserved'
      readonly cells: readonly EditEvaluationMatrixCellV1[]
      readonly preflightArtifactCount: number
      readonly reservedTraceBytesPerCell: number
      readonly reservedTraceBytesTotal: number
      readonly reservedMediaBytesPerBrowserCell: number
      readonly reservedMediaBytesTotal: number
      readonly reservedMetadataBytesTotal: number
      readonly reservedArtifactBytesTotal: number
      readonly matrixSha256: string
    }
  | {
      readonly status: 'refused'
      readonly reason: EditEvaluationMatrixRefusalReasonV1
      readonly detail: string
      readonly requestedCellCount: number
      readonly limit: number
    }

interface EditEvaluationMatrixRequestV1
{
  // declared lane order; forbidden lanes are a contract error here, not a skip
  readonly laneRequirements: readonly LaneRequirementV1[]
  readonly scenarios: readonly EditEvaluationScenarioRequestV1[]
  // baseline + candidate for a preservation-capable attempt; candidate alone
  // when no baseline artifact participates
  readonly artifactSides: readonly EditEvaluationSideV1[]
  readonly limitOverrides?: Record<string, number>
  // host-only; never read from a contract, plan or retained evidence
  readonly resourceProfile?: ResourceProfileNameV1
}

function sidesFor(
  applicability: EditEvaluationScenarioRequestV1['applicability'],
  artifactSides: readonly EditEvaluationSideV1[]
): readonly EditEvaluationSideV1[]
{
  if (applicability === 'candidateOnly')
    return artifactSides.filter((side) => side === 'candidate')
  return artifactSides
}

function refusal(
  reason: EditEvaluationMatrixRefusalReasonV1,
  detail: string,
  requestedCellCount: number,
  limit: number
): EditEvaluationMatrixReservationV1
{
  return Object.freeze({
    status: 'refused' as const,
    reason,
    detail,
    requestedCellCount,
    limit,
  })
}

// expand the whole prospective matrix, charge it against the frozen quota table,
// & only then hand back an ordered reservation. nothing is chosen adaptively
// after results, & an over-budget attempt refuses cleanly instead of truncating.
export function reserveEditEvaluationMatrixV1(
  request: EditEvaluationMatrixRequestV1
): EditEvaluationMatrixReservationV1
{
  const policy = resolvePhase8ResourcePolicy(
    request.limitOverrides ?? {},
    editResourceProfileV1(request.resourceProfile).resourcePolicy
  )
  const cellLimit = policy.laneSideScenarioCellsPerEvaluationAttempt
  const scenarioLimit = policy.scenarioPoliciesPerEvaluationPlan
  const attemptTraceBytes =
    policy.structuredRuntimeTraceBytesPerEvaluationAttempt
  const perCellTraceLimit =
    policy.structuredRuntimeTraceBytesPerLaneScenarioSide

  const forbidden = request.laneRequirements.filter(
    (requirement) => requirement.disposition === 'forbidden'
  )
  const executable = request.laneRequirements.filter(
    (requirement) =>
      requirement.lane !== PROJECT_PREFLIGHT_LANE &&
      requirement.disposition !== 'forbidden'
  )
  const scenarioIds = new Set<string>()
  for (const scenario of request.scenarios)
  {
    if (scenarioIds.has(scenario.scenarioId))
      return refusal(
        'duplicate-scenario-id',
        `scenario ${scenario.scenarioId} is declared more than once`,
        0,
        scenarioLimit
      )
    scenarioIds.add(scenario.scenarioId)
  }
  if (request.scenarios.length === 0)
    return refusal(
      'no-scenario',
      'the plan declares no scenario',
      0,
      scenarioLimit
    )
  if (request.scenarios.length > scenarioLimit)
    return refusal(
      'scenario-limit-exceeded',
      `${request.scenarios.length} scenarios exceed the ${scenarioLimit} per-plan limit`,
      0,
      scenarioLimit
    )
  if (executable.length === 0)
    return refusal(
      'no-executable-lane',
      'no execution, render, or native lane is enabled',
      0,
      cellLimit
    )

  // a forbidden lane that a scenario would still need is a contract error, so the
  // refusal names it rather than silently dropping the cell
  const forbiddenNames = forbidden.map((requirement) => requirement.lane)

  const pending: Omit<
    EditEvaluationMatrixCellV1,
    'ordinal' | 'reservedTraceBytes'
  >[] = []
  for (const scenario of request.scenarios)
    for (const requirement of executable)
      for (const side of sidesFor(
        scenario.applicability,
        request.artifactSides
      ))
        pending.push({
          lane: requirement.lane,
          scenarioId: scenario.scenarioId,
          side,
          disposition:
            requirement.disposition === 'required' ? 'required' : 'optional',
        })

  if (pending.length === 0)
    return refusal(
      forbiddenNames.length > 0
        ? 'forbidden-lane-requested'
        : 'no-executable-lane',
      forbiddenNames.length > 0
        ? `every remaining lane is forbidden: ${forbiddenNames.join(', ')}`
        : 'the matrix resolves to zero cells',
      0,
      cellLimit
    )
  if (pending.length > cellLimit)
    return refusal(
      'cell-limit-exceeded',
      `${pending.length} lane/scenario/side cells exceed the ${cellLimit} per-attempt limit`,
      pending.length,
      cellLimit
    )

  // every cell gets an equal, non-overcommitted share of the attempt trace budget
  const perCell = Math.min(
    perCellTraceLimit,
    Math.floor(attemptTraceBytes / pending.length)
  )
  if (perCell < 1)
    return refusal(
      'attempt-trace-budget-exhausted',
      `${pending.length} cells cannot each hold at least one retained byte of the ${attemptTraceBytes}-byte attempt trace budget`,
      pending.length,
      attemptTraceBytes
    )

  const cells = Object.freeze(
    pending.map((cell, ordinal) =>
      Object.freeze({ ...cell, ordinal, reservedTraceBytes: perCell })
    )
  )
  const reservedTraceBytesTotal = perCell * cells.length
  const browserCellCount = cells.filter(
    (cell) =>
      cell.lane === 'officialBrowser' || cell.lane === 'turboWarpBrowser'
  ).length
  // one browser cell may retain scenario screenshots, bounded temporal frames,
  // & one derived video. each class receives the runner's hard media-byte cap.
  const reservedMediaBytesPerBrowserCell = MAX_TEMPORAL_BYTES * 3
  const reservedMediaBytesTotal =
    browserCellCount * reservedMediaBytesPerBrowserCell
  // preflight, matrix, evidence indexes, external records, certificate, report,
  // & event metadata share one additional attempt-trace-sized bounded envelope.
  const reservedMetadataBytesTotal = attemptTraceBytes
  const reservedArtifactBytesTotal =
    reservedTraceBytesTotal +
    reservedMediaBytesTotal +
    reservedMetadataBytesTotal
  return Object.freeze({
    status: 'reserved' as const,
    cells,
    preflightArtifactCount: MANDATORY_PREFLIGHT_ARTIFACT_COUNT_V1,
    reservedTraceBytesPerCell: perCell,
    reservedTraceBytesTotal,
    reservedMediaBytesPerBrowserCell,
    reservedMediaBytesTotal,
    reservedMetadataBytesTotal,
    reservedArtifactBytesTotal,
    matrixSha256: editRuntimeHashV1('edit-evaluation-matrix', {
      cells,
      preflightArtifactCount: MANDATORY_PREFLIGHT_ARTIFACT_COUNT_V1,
      reservedTraceBytesPerCell: perCell,
      reservedTraceBytesTotal,
      reservedMediaBytesPerBrowserCell,
      reservedMediaBytesTotal,
      reservedMetadataBytesTotal,
      reservedArtifactBytesTotal,
      resourcePolicy: policy,
    }),
  })
}
