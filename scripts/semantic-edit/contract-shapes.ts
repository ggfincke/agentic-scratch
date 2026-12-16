// scripts/semantic-edit/contract-shapes.ts
// pure contract pieces shared by the python edit compiler & benchmark fixtures

import type { ProjectOrderedCorrespondence } from '@scratch-agent/ir'
import {
  EVALUATION_LANE_ORDER_V1,
  type buildSourceLineageV1,
} from '@scratch-agent/edit'
import {
  activeOrderedSemanticLineages,
  type LaneRequirementV1,
} from '@scratch-agent/ir/edit'

// preflight & official headless are required; every other lane is forbidden
export function headlessLaneRequirementsV1(): readonly LaneRequirementV1[]
{
  return EVALUATION_LANE_ORDER_V1.map((lane) =>
    lane === 'projectPreflight' || lane === 'officialHeadless'
      ? {
          lane,
          disposition: 'required' as const,
          requiredUnavailableResult: 'unavailable' as const,
        }
      : { lane, disposition: 'forbidden' as const }
  )
}

// the identity target correspondence of an edit that adds, removes & reorders
// no target, so every active target lineage keeps its serialized index
export function unchangedTargetCorrespondenceV1(
  beforeRevisionIdentity: string,
  afterRevisionIdentity: string,
  semanticSourceSha256: string,
  lineage: ReturnType<typeof buildSourceLineageV1>['active']
): ProjectOrderedCorrespondence
{
  const lineageIds = activeOrderedSemanticLineages(lineage, 'target', null).map(
    (record) => record.lineageId
  )
  return Object.freeze({
    beforeRevisionIdentity,
    afterRevisionIdentity,
    beforeSemanticSourceSha256: semanticSourceSha256,
    afterSemanticSourceSha256: semanticSourceSha256,
    targets: {
      collectionKind: 'targets',
      collectionPath: '/targets',
      beforeCollectionPath: '/targets',
      afterCollectionPath: '/targets',
      ownerLineageId: null,
      targetOwnerLineageId: null,
      containerLineageId: null,
      beforeLineageIds: lineageIds,
      afterLineageIds: lineageIds,
      members: lineageIds.map((lineageId, index) => ({
        lineageId,
        beforeIndex: index,
        afterIndex: index,
      })),
    },
  }) as ProjectOrderedCorrespondence
}
