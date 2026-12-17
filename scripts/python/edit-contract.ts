// scripts/python/edit-contract.ts
// compiles a python-declared change into a registered edit change contract

import { join } from 'node:path'

import {
  editResourceProfileV1,
  editRuntimeHashV1,
  inspectSemanticEditArtifact,
  reserveEditEvaluationMatrixV1,
} from '@scratch-agent/eval'
import {
  ProjectIR,
  captureProjectOrderedHeadEvidence,
  computeProjectDelta,
  type UidSnapshot,
} from '@scratch-agent/ir'
import {
  buildSourceLineageV1,
  exactTargetRef,
  productionCanonicalValueSha256V1,
  productionContractScopeSha256V1,
  productionOperationChangeFingerprintV1,
  productionTargetPlanningFactSetSha256V1,
} from '@scratch-agent/edit'
import {
  SEMANTICALLY_VALID_CHANGE_CONTRACT_SAMPLE,
  applyTargetOperationV1,
  boundedDisplayStringV1,
  buildSemanticReferenceIndex,
  parseSemanticChangeContractV1,
  scenarioPolicyValueSemanticSha256V1,
  semanticHashV1,
  targetEntityEvidenceSetV1,
  targetExpectedStringIdentityV1,
  targetInboundReferenceSetV1,
  targetProspectiveNameActivationV1,
  type EditChangeContractRegistrationV1,
  type EditScenarioPolicyV1,
  type EditSemanticChangeContractV1,
} from '@scratch-agent/ir/edit'
import {
  DEFAULT_RUNTIME_OBSERVATION_CAPS,
  defaultObservationPlan,
  type RuntimeObservationCapsV1,
} from '@scratch-agent/runner'
import {
  resourceProfileV1,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'
import { canonicalJsonBytesV1 } from '@scratch-agent/sb3/canonical-json'
import { sha256Hex } from '@scratch-agent/sb3/crypto-node'

import {
  canonicalSha256,
  ensurePrivateDirectory,
  writeExclusive,
} from '../semantic-edit/harness.js'
import {
  headlessLaneRequirementsV1,
  unchangedTargetCorrespondenceV1,
} from '../semantic-edit/contract-shapes.js'

// a refusal the python side maps to EditRefusal; anything else is a bridge fault
export class PythonEditRefusalV1 extends Error
{
  constructor(
    readonly tool: string,
    readonly code: string,
    message: string
  )
  {
    super(message)
    this.name = 'PythonEditRefusalV1'
  }
}

type MutableContractV1 = {
  -readonly [
    Key in keyof EditSemanticChangeContractV1
  ]: EditSemanticChangeContractV1[Key]
}

// the python-side change declaration; only renameSprite is contractable in v1
export interface PythonEditChangeV1
{
  readonly kind: 'renameSprite'
  readonly target: string
  readonly newName: string
}

export interface PythonEditContractOptionsV1
{
  readonly resourceProfile?: ResourceProfileNameV1
  readonly sourceBytes: Uint8Array
  readonly sourceSha256: string
  readonly change: PythonEditChangeV1
  readonly outputBasename: string
  // green-flag ticks the evaluation scenario waits before its snapshot
  readonly scenarioTicks: number
}

interface RetainedPolicyBundleV1
{
  readonly scenario: Uint8Array
  readonly runtime: Uint8Array
  readonly lens: Uint8Array
  readonly scenarioSemanticSha256: string
  readonly runtimeSemanticSha256: string
  readonly lensSemanticSha256: string
}

export interface CompiledPythonEditContractV1
{
  readonly registration: EditChangeContractRegistrationV1
  readonly policies: RetainedPolicyBundleV1
  readonly evaluationPlanId: string
  readonly targetOrdinal: number
  readonly opId: string
  readonly newName: string
}

export const PYTHON_EDIT_EVALUATION_PLAN_ID = 'python-edit-evaluation'
export const PYTHON_EDIT_OP_ID = 'python-rename-sprite'
const SCENARIO_ID = 'python-edit-scenario'
const FIXED_DATE_MS = 1_753_056_000_000
const OUTPUT_BASENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.sb3$/u
const MAX_SCENARIO_TICKS = 595
const MAX_NAME_LENGTH = 1024

// sizes the headless cell from the selected grant: list & slot caps cover what
// its edit admission admits, & trace & snapshot bytes take an equal share of the
// reserved attempt, all within the profile's observation ceiling
function observationCapsForGrant(
  scenarioSemanticSha256: string,
  resourceProfile: ResourceProfileNameV1 | undefined
): RuntimeObservationCapsV1
{
  const profile = editResourceProfileV1(resourceProfile)
  const ceiling = profile.observationCeiling
  const matrix = reserveEditEvaluationMatrixV1({
    laneRequirements: headlessLaneRequirementsV1(),
    scenarios: [
      {
        scenarioId: SCENARIO_ID,
        applicability: 'baselineAndCandidate',
        semanticPolicySha256: scenarioSemanticSha256,
      },
    ],
    artifactSides: ['baseline', 'candidate'],
    resourceProfile,
  })
  if (matrix.status !== 'reserved')
    throw new Error(`python edit matrix refused: ${matrix.detail}`)
  const attemptTraceBytes = Math.min(
    ceiling.traceBytesPerAttempt,
    profile.resourcePolicy.structuredRuntimeTraceBytesPerEvaluationAttempt
  )
  const cellTraceBytes = Math.min(
    ceiling.traceBytesPerCell,
    matrix.reservedTraceBytesPerCell,
    Math.floor(attemptTraceBytes / matrix.cells.length)
  )
  return Object.freeze({
    listItemsPerList: Math.min(
      ceiling.listItemsPerList,
      profile.editLimits.maxListItemsPerList
    ),
    scalarSlotsPerSnapshot: Math.min(
      ceiling.scalarSlotsPerSnapshot,
      profile.editLimits.maxRuntimeScalarSlots
    ),
    scalarBytesPerValue: DEFAULT_RUNTIME_OBSERVATION_CAPS.scalarBytesPerValue,
    snapshotBytes: Math.min(ceiling.snapshotBytes, cellTraceBytes),
    recordsPerCell: Math.min(
      ceiling.recordsPerCell,
      profile.resourcePolicy
        .structuredRuntimeObservationRecordsPerLaneScenarioSide
    ),
    traceBytesPerCell: cellTraceBytes,
    traceBytesPerAttempt: attemptTraceBytes,
  })
}

function retainedPolicies(
  scenarioTicks: number,
  resourceProfile: ResourceProfileNameV1 | undefined
): RetainedPolicyBundleV1
{
  const scenario = Object.freeze({
    scenarioId: SCENARIO_ID,
    applicability: 'baselineAndCandidate',
    seed: 7,
    fixedDateMs: FIXED_DATE_MS,
    maxTicks: scenarioTicks + 5,
    steps: Object.freeze([
      { do: 'greenFlag' as const },
      { do: 'wait' as const, ticks: scenarioTicks },
      { do: 'snapshot' as const, label: 'settled' },
    ]),
  }) satisfies EditScenarioPolicyV1
  const scenarioSemanticSha256 = scenarioPolicyValueSemanticSha256V1(scenario)
  const runtime = Object.freeze({
    schemaVersion: 1,
    cells: Object.freeze([
      Object.freeze({
        lane: 'officialHeadless',
        scenarioId: SCENARIO_ID,
        observationPlan: defaultObservationPlan(),
        observationCaps: observationCapsForGrant(
          scenarioSemanticSha256,
          resourceProfile
        ),
      }),
    ]),
    allowedNewDiagnosticFingerprints: Object.freeze([]),
  })
  const lens = Object.freeze({
    schemaVersion: 1,
    id: 'python-edit-final-state',
    required: true,
    appliesTo: 'baseline-candidate',
    kind: 'final-state',
    absoluteNumericTolerance: 0,
  })
  const scenarioBytes = canonicalJsonBytesV1(scenario)
  const runtimeBytes = canonicalJsonBytesV1(runtime)
  const lensBytes = canonicalJsonBytesV1(lens)
  return Object.freeze({
    scenario: scenarioBytes,
    runtime: runtimeBytes,
    lens: lensBytes,
    scenarioSemanticSha256,
    runtimeSemanticSha256: semanticHashV1('evidence-content', {
      kind: 'python-edit-runtime-policy',
      id: 'python-edit',
      artifactSha256: sha256Hex(runtimeBytes),
    }),
    lensSemanticSha256: semanticHashV1('evidence-content', {
      kind: 'python-edit-lens-policy',
      id: 'python-edit',
      artifactSha256: sha256Hex(lensBytes),
    }),
  })
}

// replays the rename on a private clone exactly as the production transaction
// does, so the contract can require that one parent-child change fingerprint
async function renameChangeFingerprint(input: {
  readonly project: ProjectIR
  readonly semanticSourceSha256: string
  readonly sourceArtifactSha256: string
  readonly targetOrdinal: number
  readonly newName: string
}): Promise<string>
{
  const { semanticSourceSha256 } = input
  const lineage = buildSourceLineageV1(
    input.project,
    semanticSourceSha256
  ).active
  const evidence = targetEntityEvidenceSetV1(input.project.json).find(
    (candidate) => candidate.targetIndex === input.targetOrdinal
  )
  const target = input.project.json.targets[input.targetOrdinal]
  if (!evidence || !target || target.isStage)
    throw new Error('rename target is absent')
  const index = buildSemanticReferenceIndex(input.project)
  const inbound = targetInboundReferenceSetV1(
    input.project,
    index,
    input.targetOrdinal
  )
  const activation = targetProspectiveNameActivationV1(
    input.project,
    index,
    input.newName
  )
  const provisional = {
    kind: 'target.renameSprite' as const,
    opId: PYTHON_EDIT_OP_ID,
    target: exactTargetRef(evidence),
    expectedName: targetExpectedStringIdentityV1(target.name),
    newName: input.newName,
    expectedInboundReferenceSetSha256: inbound.referenceSetSha256,
    newNameActivation: {
      expectedActivationSetSha256: activation.activationSetSha256,
      requireProspectiveActivationCount: 0 as const,
    },
    expectedPlanningFactSetSha256: '0'.repeat(64),
  }
  const operation = Object.freeze({
    ...provisional,
    expectedPlanningFactSetSha256: productionTargetPlanningFactSetSha256V1(
      input.project,
      provisional,
      input.targetOrdinal,
      lineage
    ),
  })
  const candidate = ProjectIR.fromProjectJsonWithUidSnapshot(
    structuredClone(input.project.toProjectJson()),
    input.project.assets.map((asset) => ({
      path: asset.path,
      bytes: new Uint8Array(asset.bytes),
    })),
    input.project.uids.snapshot() as UidSnapshot
  )
  const applied = applyTargetOperationV1(candidate, {
    operation,
    targetIndex: input.targetOrdinal,
    activeLineage: lineage,
  })
  const candidateBytes = await candidate.toSb3()
  const correspondence = unchangedTargetCorrespondenceV1(
    input.sourceArtifactSha256,
    sha256Hex(candidateBytes),
    semanticSourceSha256,
    lineage
  )
  const headEvidence = (
    project: ProjectIR,
    side: 'before' | 'after',
    revisionIdentity: string,
    lineageSnapshot: typeof lineage
  ): ReturnType<typeof captureProjectOrderedHeadEvidence> =>
    captureProjectOrderedHeadEvidence(project, correspondence, side, {
      revisionIdentity,
      semanticSourceSha256,
      lineageSnapshot,
    })
  const delta = computeProjectDelta(
    input.project,
    candidate,
    [applied.attribution],
    {
      correspondence,
      correspondenceEvidence: {
        before: headEvidence(
          input.project,
          'before',
          correspondence.beforeRevisionIdentity,
          lineage
        ),
        after: headEvidence(
          candidate,
          'after',
          correspondence.afterRevisionIdentity,
          applied.activeLineage
        ),
      },
    }
  )
  return productionOperationChangeFingerprintV1(
    'parent-child',
    delta,
    operation.opId
  )
}

function registration(
  contractValue: unknown,
  objective: string
): EditChangeContractRegistrationV1
{
  const parsed = parseSemanticChangeContractV1(contractValue)
  if (!parsed.ok)
    throw new Error(
      `compiled change contract is invalid: ${JSON.stringify(parsed.issues).slice(0, 4096)}`
    )
  const semanticContractSha256 = semanticHashV1('change-contract', parsed.value)
  const provenance = Object.freeze({
    authorityId: `python-edit-authority-${semanticContractSha256.slice(0, 24)}`,
    hostConfigurationSha256: canonicalSha256({
      schemaVersion: 1,
      label: 'python-edit',
    }),
    provenanceArtifactSha256: canonicalSha256({
      schemaVersion: 1,
      label: 'python-edit',
      semanticContractSha256,
    }),
    registeredAt: new Date().toISOString(),
  })
  const displayObjective = boundedDisplayStringV1(
    objective.slice(0, 200)
  ) as EditChangeContractRegistrationV1['displayObjective']
  return Object.freeze({
    schemaVersion: 1,
    registrationId: `python-edit-${semanticContractSha256.slice(0, 24)}`,
    semanticContract: parsed.value,
    semanticContractSha256,
    bindingDisplayEvidence: Object.freeze([]),
    displayObjective,
    provenance,
    displayEvidenceSha256: sha256Hex(
      canonicalJsonBytesV1({
        bindingDisplayEvidence: [],
        displayObjective,
        provenance,
      })
    ),
  })
}

function assertOptions(options: PythonEditContractOptionsV1): void
{
  const { change } = options
  if (change.kind !== 'renameSprite')
    throw new Error(`unsupported python edit change ${String(change.kind)}`)
  for (const [label, value] of [
    ['target', change.target],
    ['newName', change.newName],
  ] as const)
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_NAME_LENGTH
    )
      throw new Error(`renameSprite ${label} must be a non-empty bounded name`)
  if (change.target === change.newName)
    throw new Error('renameSprite newName must differ from the current name')
  if (!OUTPUT_BASENAME_PATTERN.test(options.outputBasename))
    throw new Error('output basename must be a plain bounded .sb3 filename')
  if (
    !Number.isSafeInteger(options.scenarioTicks) ||
    options.scenarioTicks < 1 ||
    options.scenarioTicks > MAX_SCENARIO_TICKS
  )
    throw new Error(`scenario ticks must be within 1..${MAX_SCENARIO_TICKS}`)
}

export async function compilePythonEditContractV1(
  options: PythonEditContractOptionsV1
): Promise<CompiledPythonEditContractV1>
{
  const { change } = options
  try
  {
    assertOptions(options)
  }
  catch (error)
  {
    throw new PythonEditRefusalV1(
      'python_contract',
      'python.change_invalid',
      error instanceof Error ? error.message : String(error)
    )
  }
  // * admission runs first so an unsupported source surfaces its exact toolkit
  // refusal code instead of a contract error
  const preflight = await inspectSemanticEditArtifact(options.sourceBytes, {
    resourceProfile: options.resourceProfile,
  })
  if (!preflight.ok || !preflight.semanticSourceIdentity)
    throw new PythonEditRefusalV1(
      'source_preflight',
      preflight.refusal?.code ?? 'edit.source_not_editable',
      preflight.refusal?.message ?? 'source is not admissible for editing'
    )
  const project = await ProjectIR.fromSb3(options.sourceBytes, {
    limits: resourceProfileV1(options.resourceProfile).archiveDefaults,
  })
  const sprites = targetEntityEvidenceSetV1(project.json).filter((entry) =>
  {
    const candidate = project.json.targets[entry.targetIndex]
    return (
      entry.targetKind === 'sprite' &&
      candidate !== undefined &&
      !candidate.isStage &&
      candidate.name === change.target
    )
  })
  if (sprites.length !== 1)
    throw new PythonEditRefusalV1(
      'python_contract',
      'python.change_invalid',
      `renameSprite target must name exactly one sprite (found ${sprites.length})`
    )
  const target = sprites[0]!
  const binding = Object.freeze({
    contractRefKind: 'existing' as const,
    entityKind: 'target' as const,
    entitySubtype: 'sprite' as const,
    bindingKey: 'python-edit-sprite',
  })
  const scope = Object.freeze({
    scopeSubjectKind: 'entity' as const,
    operationKind: 'target.renameSprite' as const,
    entityKind: 'target' as const,
    entitySubtype: 'sprite' as const,
    locationScope: Object.freeze({
      scopeKind: 'exactEntity' as const,
      entity: binding,
    }),
    allowedPropertyPaths: Object.freeze([
      Object.freeze({ surface: 'target' as const, property: 'name' as const }),
    ]),
  })
  const contract = structuredClone(
    SEMANTICALLY_VALID_CHANGE_CONTRACT_SAMPLE
  ) as MutableContractV1
  contract.sourceConstraint = {
    kind: 'exactArtifact',
    sourceArtifactSha256: options.sourceSha256,
  }
  contract.entityBindings = [
    {
      bindingKey: binding.bindingKey,
      bindingKind: 'existing',
      entityKind: 'target',
      entitySubtype: 'sprite',
      expectedMatchCount: 1,
      sourceLocationSha256: target.semanticLocationSha256,
      expectedSourceSemanticFingerprint: target.semanticFingerprintSha256,
      expectedSourceContextFingerprint: target.contextFingerprintSha256,
    },
  ]
  contract.allowedOperationKinds = ['target.renameSprite']
  contract.allowedSemanticScopes = [scope]
  contract.allowedStructuralChanges = [
    {
      allowanceId: 'python-edit-name-transition',
      kind: 'propertyTransition',
      entity: binding,
      property: { surface: 'target', property: 'name' },
      beforeValueSha256: productionCanonicalValueSha256V1(change.target),
      afterValueSha256: productionCanonicalValueSha256V1(change.newName),
    },
  ]
  contract.stateProjectionMasks = []
  contract.cloneProjectionMasks = []
  contract.visualProjectionMasks = []
  contract.outputNamePolicy = {
    kind: 'exact',
    basename: options.outputBasename,
  }
  const policies = retainedPolicies(
    options.scenarioTicks,
    options.resourceProfile
  )
  contract.policyBindings = [
    {
      bindingId: 'scenario-policy',
      kind: 'scenario',
      schemaVersion: 1,
      semanticSha256: policies.scenarioSemanticSha256,
      retainedArtifactSha256: sha256Hex(policies.scenario),
    },
    {
      bindingId: 'runtime-policy',
      kind: 'runtime',
      schemaVersion: 1,
      semanticSha256: policies.runtimeSemanticSha256,
      retainedArtifactSha256: sha256Hex(policies.runtime),
    },
    {
      bindingId: 'lens-policy',
      kind: 'lens',
      schemaVersion: 1,
      semanticSha256: policies.lensSemanticSha256,
      retainedArtifactSha256: sha256Hex(policies.lens),
    },
  ]
  // * the positive runtime objective is a clean candidate run: ok w/ an
  // empty issue multiset; final-state preservation guards everything else
  contract.evaluationPlans = [
    {
      planId: PYTHON_EDIT_EVALUATION_PLAN_ID,
      planClass: 'behavioralEdit',
      requiredForExport: true,
      scenarioPolicySha256s: [policies.scenarioSemanticSha256],
      runtimePolicySha256: policies.runtimeSemanticSha256,
      requiredRuntimeChanges: [
        {
          objectiveId: 'python-edit-clean-run',
          kind: 'runtimeOutcome',
          scenarioId: SCENARIO_ID,
          lane: 'officialHeadless',
          ok: true,
          exactIssueMultisetSha256: editRuntimeHashV1(
            'edit-runtime-issue-multiset-v1',
            []
          ),
        },
      ],
      preservationLenses: [
        {
          lensKind: 'finalState',
          scenarioId: SCENARIO_ID,
          lane: 'officialHeadless',
          lensPolicySha256: policies.lensSemanticSha256,
          required: true,
        },
      ],
      laneRequirements: headlessLaneRequirementsV1(),
    },
  ]
  contract.exportRequiredPlanId = PYTHON_EDIT_EVALUATION_PLAN_ID
  const semanticChangeFingerprint = await renameChangeFingerprint({
    project,
    semanticSourceSha256: semanticHashV1(
      'semantic-source',
      preflight.semanticSourceIdentity
    ),
    sourceArtifactSha256: options.sourceSha256,
    targetOrdinal: target.targetIndex,
    newName: change.newName,
  })
  contract.requiredStructuralChanges = [
    {
      objectiveId: 'python-edit-delta-required',
      kind: 'deltaContains',
      direction: 'parent-child',
      operationKind: 'target.renameSprite',
      semanticScopeSha256: productionContractScopeSha256V1(scope),
      semanticChangeFingerprint,
    },
    {
      objectiveId: 'python-edit-name-required',
      kind: 'propertyEquals',
      entity: binding,
      property: { surface: 'target', property: 'name' },
      canonicalValueSha256: productionCanonicalValueSha256V1(change.newName),
    },
  ]
  return Object.freeze({
    registration: registration(
      contract,
      `rename sprite ${change.target} to ${change.newName}`
    ),
    policies,
    evaluationPlanId: PYTHON_EDIT_EVALUATION_PLAN_ID,
    targetOrdinal: target.targetIndex,
    opId: PYTHON_EDIT_OP_ID,
    newName: change.newName,
  })
}

export function writePythonEditRegistrationBundleV1(
  root: string,
  label: string,
  compiled: Pick<CompiledPythonEditContractV1, 'registration' | 'policies'>
): {
  readonly registrationRelativePath: string
  readonly retainedPolicyRelativePaths: readonly string[]
}
{
  const registrationRelativePath = `registrations/${label}.json`
  const retainedPolicyRelativePaths = [
    `policies/${label}-scenario.json`,
    `policies/${label}-runtime.json`,
    `policies/${label}-lens.json`,
  ]
  ensurePrivateDirectory(join(root, 'registrations'))
  ensurePrivateDirectory(join(root, 'policies'))
  writeExclusive(
    join(root, registrationRelativePath),
    canonicalJsonBytesV1(compiled.registration)
  )
  const { policies } = compiled
  for (const [index, path] of retainedPolicyRelativePaths.entries())
    writeExclusive(
      join(root, path),
      [policies.scenario, policies.runtime, policies.lens][index]!
    )
  return Object.freeze({
    registrationRelativePath,
    retainedPolicyRelativePaths: Object.freeze(retainedPolicyRelativePaths),
  })
}
