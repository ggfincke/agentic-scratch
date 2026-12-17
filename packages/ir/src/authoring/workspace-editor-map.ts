// packages/ir/src/authoring/workspace-editor-map.ts
// record each compiled procedure & script by logical ID, install the sidecar's comments & map sources to block IDs

import { isBlockEntry, scratchRecordValue } from '@scratch-agent/sb3'
import type { ProjectIR } from '../project/project-ir.js'
import {
  WORKSPACE_NOTE_LAYOUT_V2,
  TURBOWARP_SETTINGS_LAYOUT_V1,
  TURBOWARP_SETTINGS_MARKER_V1,
  assignWorkspaceCommentsV2,
  turboWarpSettingsCommentTextV1,
  workspaceCommentDiagnosticsReportV2,
  type WorkspaceCommentAssignmentV2,
  type WorkspaceCommentOverlapSummaryV2,
  type WorkspaceCommentRequestV2,
  type WorkspaceEditorDiagnosticV2,
  type WorkspaceEditorSourceV2,
} from './workspace-editor.js'
import { workspaceSourceFailureV2 as fail } from './workspace-validation.js'
import type { WorkspaceBuildPlanV2 } from './workspace-types.js'

export interface WorkspaceEditorRootV2
{
  readonly ownerKind: 'procedure' | 'script'
  readonly logicalId: string
  readonly targetIndex: number
  // the definition block of a procedure, the top block of a script
  readonly blockId: string
  // the body's localAlias -> block ID, scoped to this root
  readonly aliasBlockIds: Readonly<Record<string, string>>
}
export interface WorkspaceSourceMapEntryV2
{
  readonly ownerKind: 'procedure' | 'script'
  readonly logicalId: string
  readonly targetIndex: number
  readonly blockId: string
  readonly x: number | null
  readonly y: number | null
  // null once the project.json compaction inlined the aliased reporter record
  readonly aliases: Readonly<Record<string, string | null>>
  readonly commentIds: readonly string[]
}
export interface WorkspaceSourceCommentV2
{
  readonly targetIndex: number
  readonly commentId: string
}
export interface WorkspaceSourceMapV2
{
  readonly schemaVersion: 1
  readonly kind: 'scratch-workspace-source-map'
  readonly planSha256: string
  readonly candidateSha256: string
  // set once a later pass renamed block or comment IDs (remapWorkspaceSourceMapV2)
  readonly finalSha256?: string
  readonly settingsComment: WorkspaceSourceCommentV2 | null
  // the sidecar's detached section notes in source order; absent when it has none
  readonly sectionComments?: readonly WorkspaceSourceCommentV2[]
  readonly entries: readonly WorkspaceSourceMapEntryV2[]
  readonly diagnostics: readonly WorkspaceEditorDiagnosticV2[]
  readonly overlapSummary: WorkspaceCommentOverlapSummaryV2
}

const SETTINGS_OP_ID = 'workspace-editor:turbowarp-settings'
const SECTION_OP_PREFIX = 'workspace-editor:section:'

function rootPosition(
  project: ProjectIR,
  root: WorkspaceEditorRootV2
): { x: number; y: number }
{
  const block = scratchRecordValue(
    project.json.targets[root.targetIndex]!.blocks,
    root.blockId
  )
  return isBlockEntry(block)
    ? { x: block.x ?? 0, y: block.y ?? 0 }
    : { x: 0, y: 0 }
}

// the compiler records every root it installs, then installs the sidecar's comments & reads the source map back
export class WorkspaceEditorRecorderV2
{
  private readonly roots: WorkspaceEditorRootV2[] = []
  private assignments: readonly WorkspaceCommentAssignmentV2[] = []

  record(
    ownerKind: WorkspaceEditorRootV2['ownerKind'],
    logicalId: string,
    targetIndex: number,
    blockId: string,
    aliasBlockIds: Readonly<Record<string, string>> = {}
  ): void
  {
    this.roots.push({
      ownerKind,
      logicalId,
      targetIndex,
      blockId,
      aliasBlockIds: { ...aliasBlockIds },
    })
  }

  private root(
    targetIndex: number,
    ownerKind: WorkspaceEditorRootV2['ownerKind'],
    logicalId: string,
    path: string
  ): WorkspaceEditorRootV2
  {
    const matches = this.roots.filter(
      (root) =>
        root.targetIndex === targetIndex &&
        root.ownerKind === ownerKind &&
        root.logicalId === logicalId
    )
    if (matches.length !== 1)
      fail(path, `${ownerKind} ${logicalId} is absent or ambiguous`)
    return matches[0]!
  }

  // the settings comment, each note, then each section, in sidecar order; no sidecar changes nothing
  install(
    project: ProjectIR,
    editor: WorkspaceEditorSourceV2 | undefined,
    targetIndexes: ReadonlyMap<string, number>,
    stageIndex: number
  ): void
  {
    if (editor === undefined) return
    const requests: WorkspaceCommentRequestV2[] = []
    if (editor.turboWarpSettings !== undefined)
      requests.push({
        opId: SETTINGS_OP_ID,
        targetIndex: stageIndex,
        blockId: null,
        text: turboWarpSettingsCommentTextV1(editor.turboWarpSettings.settings),
        layout: {
          ...TURBOWARP_SETTINGS_LAYOUT_V1,
          ...editor.turboWarpSettings.layout,
        },
        marker: TURBOWARP_SETTINGS_MARKER_V1,
      })
    const claimed = new Set<string>()
    const stacked = new Map<WorkspaceEditorRootV2, number>()
    for (const [index, note] of (editor.notes ?? []).entries())
    {
      const path = `editor/notes/${index}`
      const targetIndex =
        targetIndexes.get(note.targetId) ??
        fail(path, `target ${note.targetId} is absent`)
      const root = this.root(targetIndex, note.ownerKind, note.ownerId, path)
      const blockId =
        note.anchor === undefined
          ? root.blockId
          : Object.hasOwn(root.aliasBlockIds, note.anchor)
            ? root.aliasBlockIds[note.anchor]!
            : fail(path, `anchor ${note.anchor} is not a localAlias here`)
      if (claimed.has(`${targetIndex}\0${blockId}`))
        fail(path, 'a block takes one comment')
      claimed.add(`${targetIndex}\0${blockId}`)
      // unplaced notes stack in one column beside their root
      const order = stacked.get(root) ?? 0
      stacked.set(root, order + 1)
      const position = rootPosition(project, root)
      const step =
        WORKSPACE_NOTE_LAYOUT_V2.height + WORKSPACE_NOTE_LAYOUT_V2.gap
      requests.push({
        opId: `workspace-editor:note:${index}`,
        targetIndex,
        blockId,
        text: note.text,
        layout: {
          x: position.x + WORKSPACE_NOTE_LAYOUT_V2.offsetX,
          y: position.y + order * step,
          width: WORKSPACE_NOTE_LAYOUT_V2.width,
          height: WORKSPACE_NOTE_LAYOUT_V2.height,
          minimized: false,
          ...note.layout,
        },
      })
    }
    for (const [index, section] of (editor.sections ?? []).entries())
      requests.push({
        opId: `${SECTION_OP_PREFIX}${index}`,
        targetIndex:
          targetIndexes.get(section.targetId) ??
          fail(
            `editor/sections/${index}`,
            `target ${section.targetId} is absent`
          ),
        blockId: null,
        text: section.text,
        layout: {
          width: WORKSPACE_NOTE_LAYOUT_V2.width,
          height: WORKSPACE_NOTE_LAYOUT_V2.height,
          minimized: false,
          ...section.layout,
        },
      })
    this.assignments = assignWorkspaceCommentsV2(project, requests)
  }

  // * runs on the compacted candidate & its plan; every root must match the plan's resolved reference
  sourceMap(
    project: ProjectIR,
    plan: WorkspaceBuildPlanV2
  ): WorkspaceSourceMapV2
  {
    const diagnostics: WorkspaceEditorDiagnosticV2[] = []
    const entries = this.roots.map((root) =>
    {
      const resolved = plan.resolvedReferences.filter(
        (reference) =>
          reference.entityKind === root.ownerKind &&
          reference.logicalId === root.logicalId &&
          reference.targetIndex === root.targetIndex
      )
      if (
        resolved.length !== 1 ||
        resolved[0]!.serializedIdentity !== root.blockId
      )
        fail(root.logicalId, 'recorded root differs from the build plan')
      const blocks = project.json.targets[root.targetIndex]!.blocks
      const aliases: Record<string, string | null> = {}
      for (const [alias, blockId] of Object.entries(root.aliasBlockIds))
      {
        const present = isBlockEntry(scratchRecordValue(blocks, blockId))
        aliases[alias] = present ? blockId : null
        if (!present)
          diagnostics.push({
            code: 'alias.inlined',
            targetIndex: root.targetIndex,
            blockId,
            message: `${root.logicalId} alias ${alias} has no block record`,
          })
      }
      const owned = new Set([
        root.blockId,
        ...Object.values(root.aliasBlockIds),
      ])
      const block = scratchRecordValue(blocks, root.blockId)
      return {
        ownerKind: root.ownerKind,
        logicalId: root.logicalId,
        targetIndex: root.targetIndex,
        blockId: root.blockId,
        x: isBlockEntry(block) ? (block.x ?? null) : null,
        y: isBlockEntry(block) ? (block.y ?? null) : null,
        aliases,
        commentIds: this.assignments
          .filter(
            (assignment) =>
              assignment.targetIndex === root.targetIndex &&
              assignment.blockId !== null &&
              owned.has(assignment.blockId)
          )
          .map((assignment) => assignment.commentId),
      }
    })
    const settings = this.assignments.find(
      (assignment) => assignment.opId === SETTINGS_OP_ID
    )
    const sections = this.assignments
      .filter((assignment) => assignment.opId.startsWith(SECTION_OP_PREFIX))
      .map(({ targetIndex, commentId }) => ({ targetIndex, commentId }))
    const commentReport = workspaceCommentDiagnosticsReportV2(project)
    for (const diagnostic of commentReport.diagnostics)
      diagnostics.push(diagnostic)
    return {
      schemaVersion: 1,
      kind: 'scratch-workspace-source-map',
      planSha256: plan.planSha256,
      candidateSha256: plan.candidateSha256,
      settingsComment: settings
        ? { targetIndex: settings.targetIndex, commentId: settings.commentId }
        : null,
      ...(sections.length === 0 ? {} : { sectionComments: sections }),
      entries,
      diagnostics,
      overlapSummary: commentReport.overlaps,
    }
  }
}

// one target's renames from a later id-compaction pass, old -> new; an ID a map lacks was kept
export interface WorkspaceIdRenamesV2
{
  readonly blocks?: ReadonlyMap<string, string>
  readonly comments?: ReadonlyMap<string, string>
}

// the map after a pass that renamed block or comment IDs (per target index) & produced finalSha256
export function remapWorkspaceSourceMapV2(
  map: WorkspaceSourceMapV2,
  renames: ReadonlyMap<number, WorkspaceIdRenamesV2>,
  finalSha256: string
): WorkspaceSourceMapV2
{
  const block = (targetIndex: number, id: string): string =>
    renames.get(targetIndex)?.blocks?.get(id) ?? id
  const comment = (targetIndex: number, id: string): string =>
    renames.get(targetIndex)?.comments?.get(id) ?? id
  const settings = map.settingsComment
  return {
    ...map,
    finalSha256,
    settingsComment: settings && {
      targetIndex: settings.targetIndex,
      commentId: comment(settings.targetIndex, settings.commentId),
    },
    ...(map.sectionComments === undefined
      ? {}
      : {
          sectionComments: map.sectionComments.map((section) => ({
            targetIndex: section.targetIndex,
            commentId: comment(section.targetIndex, section.commentId),
          })),
        }),
    entries: map.entries.map((entry) => ({
      ...entry,
      blockId: block(entry.targetIndex, entry.blockId),
      aliases: Object.fromEntries(
        Object.entries(entry.aliases).map(([alias, id]) => [
          alias,
          id === null ? null : block(entry.targetIndex, id),
        ])
      ),
      commentIds: entry.commentIds.map((id) => comment(entry.targetIndex, id)),
    })),
    diagnostics: map.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      ...(diagnostic.blockId === undefined
        ? {}
        : { blockId: block(diagnostic.targetIndex, diagnostic.blockId) }),
      ...(diagnostic.commentId === undefined
        ? {}
        : { commentId: comment(diagnostic.targetIndex, diagnostic.commentId) }),
      ...(diagnostic.otherCommentId === undefined
        ? {}
        : {
            otherCommentId: comment(
              diagnostic.targetIndex,
              diagnostic.otherCommentId
            ),
          }),
    })),
  }
}
