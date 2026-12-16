// packages/ir/src/authoring/workspace-editor.ts
// read the editor sidecar, write turbowarp's settings comment & assign native scratch comments by exact block id

import {
  HARD_EDIT_ADMISSION_LIMITS,
  isBlockEntry,
  scanStrictJson,
  scratchRecordEntries,
  scratchRecordValue,
} from '@scratch-agent/sb3'
import type { ProjectIR } from '../project/project-ir.js'
import {
  applyCommentOperationV1,
  commentMapStateV1,
  type CommentOperationV1,
} from '../edit/graph/comment-operations.js'
import {
  WorkspaceSourceErrorV2,
  workspaceSourceFailureV2 as fail,
} from './workspace-validation.js'

// the optional source file beside a workspace's typed sources; a build without it compiles exactly as before
export const WORKSPACE_EDITOR_SOURCE_PATH_V2 = 'workspace-editor.json'
// turbowarp reads a project's settings from the stage comment whose text ends in this marker
export const TURBOWARP_SETTINGS_MARKER_V1 = ' // _twconfig_'
// the edit contract's comment text bound (AuthoringCommentTextV1), so every comment stays editable by edit tools
export const WORKSPACE_COMMENT_TEXT_LIMIT_V2 = 4096
// cap sampled comment.overlap pairs so dense layouts stay bounded while reporting true totals
export const WORKSPACE_COMMENT_OVERLAP_SAMPLE_LIMIT_V2 = 1024
export const TURBOWARP_SETTINGS_LAYOUT_V1: Readonly<WorkspaceCommentLayoutV2> =
  Object.freeze({ x: 0, y: -180, width: 440, height: 120, minimized: true })
export const WORKSPACE_NOTE_LAYOUT_V2 = Object.freeze({
  offsetX: 700,
  width: 360,
  height: 180,
  gap: 20,
})

export interface WorkspaceCommentLayoutV2
{
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly minimized: boolean
}
export interface TurboWarpProjectSettingsV1
{
  readonly framerate?: number
  readonly turbo?: boolean
  readonly interpolation?: boolean
  readonly hq?: boolean
  readonly width?: number
  readonly height?: number
  readonly runtimeOptions?: {
    readonly maxClones?: number
    readonly miscLimits?: boolean
    readonly fencing?: boolean
  }
}
export interface WorkspaceEditorNoteV2
{
  // the manifest's logical target, procedure or script IDs
  readonly targetId: string
  readonly ownerKind: 'procedure' | 'script'
  readonly ownerId: string
  // a localAlias inside the owner's body; without one the note sits on the definition or hat block
  readonly anchor?: string
  readonly text: string
  readonly layout?: Partial<WorkspaceCommentLayoutV2>
}
// a detached note on one target's workspace, such as a section heading; it has no block, so x & y are required
export interface WorkspaceEditorSectionV2
{
  readonly targetId: string
  readonly text: string
  readonly layout: Pick<WorkspaceCommentLayoutV2, 'x' | 'y'> &
    Partial<WorkspaceCommentLayoutV2>
}
export interface WorkspaceEditorSourceV2
{
  readonly schemaVersion: 1
  readonly kind: 'workspace-editor'
  readonly turboWarpSettings?: {
    readonly settings: TurboWarpProjectSettingsV1
    readonly layout?: Partial<WorkspaceCommentLayoutV2>
  }
  readonly notes?: readonly WorkspaceEditorNoteV2[]
  // installed after every note, so adding sections never moves a note's comment ID
  readonly sections?: readonly WorkspaceEditorSectionV2[]
}
export interface WorkspaceCommentRequestV2
{
  readonly opId: string
  readonly targetIndex: number
  // null leaves the comment detached on the workspace
  readonly blockId: string | null
  readonly text: string
  readonly layout: WorkspaceCommentLayoutV2
  // a detached comment w/ a marker is singular project-wide: one equal copy is kept, any other copy conflicts
  readonly marker?: string
}
export interface WorkspaceCommentAssignmentV2
{
  readonly opId: string
  readonly targetIndex: number
  readonly commentId: string
  readonly blockId: string | null
  // true when an equal comment was already in place & nothing changed
  readonly existing: boolean
}
export interface WorkspaceEditorDiagnosticV2
{
  readonly code: string
  readonly targetIndex: number
  readonly commentId?: string
  readonly otherCommentId?: string
  readonly blockId?: string
  readonly sampled?: number
  readonly total?: number
  readonly truncated?: boolean
  readonly message: string
}
export interface WorkspaceCommentOverlapSummaryV2
{
  readonly sampleLimit: number
  readonly sampled: number
  readonly total: number
  readonly truncated: boolean
}
export interface WorkspaceCommentDiagnosticsReportV2
{
  readonly diagnostics: readonly WorkspaceEditorDiagnosticV2[]
  readonly overlaps: WorkspaceCommentOverlapSummaryV2
}

function record(
  value: unknown,
  path: string,
  keys: readonly string[]
): Record<string, unknown>
{
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(path, 'expected an object')
  for (const key of Object.keys(value))
    if (!keys.includes(key)) fail(path, `unknown property ${key}`)
  return value as Record<string, unknown>
}

function finite(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
  integer = false
): void
{
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isSafeInteger(value))
  )
    fail(path, `expected a number from ${minimum} to ${maximum}`)
}

function flag(value: unknown, path: string): void
{
  if (typeof value !== 'boolean') fail(path, 'expected a boolean')
}

function identity(value: unknown, path: string): void
{
  if (
    typeof value !== 'string' ||
    value.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  )
    fail(path, 'expected a logical ID')
}

// turbowarp & tape-stepper parse settings from lines ending in the exact marker suffix
function turboWarpSettingsLines(text: string): string[]
{
  return text
    .split(/\r?\n/)
    .filter((line) => line.endsWith(TURBOWARP_SETTINGS_MARKER_V1))
}

export function hasTurboWarpSettingsLineSuffixV1(text: string): boolean
{
  return turboWarpSettingsLines(text).length > 0
}

function commentText(value: unknown, path: string): void
{
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > WORKSPACE_COMMENT_TEXT_LIMIT_V2 ||
    value.includes('\0')
  )
    fail(
      path,
      `expected a nonempty string of at most ${WORKSPACE_COMMENT_TEXT_LIMIT_V2} characters`
    )
}

function authoredCommentText(value: unknown, path: string): void
{
  commentText(value, path)
  if (hasTurboWarpSettingsLineSuffixV1(value as string))
    fail(
      path,
      `ordinary comment text must not end a line with ${JSON.stringify(TURBOWARP_SETTINGS_MARKER_V1)}`
    )
}

function partialLayout(value: unknown, path: string): void
{
  const v = record(value, path, ['x', 'y', 'width', 'height', 'minimized'])
  for (const key of ['x', 'y'])
    if (v[key] !== undefined)
      finite(v[key], `${path}/${key}`, -1_000_000, 1_000_000)
  for (const key of ['width', 'height'])
    if (v[key] !== undefined) finite(v[key], `${path}/${key}`, 1, 100_000)
  if (v.minimized !== undefined) flag(v.minimized, `${path}/minimized`)
}

function settings(value: unknown, path: string): void
{
  const v = record(value, path, [
    'framerate',
    'turbo',
    'interpolation',
    'hq',
    'width',
    'height',
    'runtimeOptions',
  ])
  if (v.framerate !== undefined)
    finite(v.framerate, `${path}/framerate`, 0, 1000, true)
  for (const key of ['turbo', 'interpolation', 'hq'])
    if (v[key] !== undefined) flag(v[key], `${path}/${key}`)
  for (const key of ['width', 'height'])
    if (v[key] !== undefined) finite(v[key], `${path}/${key}`, 1, 4096, true)
  if (v.runtimeOptions === undefined) return
  const options = record(v.runtimeOptions, `${path}/runtimeOptions`, [
    'maxClones',
    'miscLimits',
    'fencing',
  ])
  if (options.maxClones !== undefined)
    finite(
      options.maxClones,
      `${path}/runtimeOptions/maxClones`,
      0,
      Number.MAX_SAFE_INTEGER,
      true
    )
  for (const key of ['miscLimits', 'fencing'])
    if (options[key] !== undefined)
      flag(options[key], `${path}/runtimeOptions/${key}`)
}

function note(value: unknown, path: string): void
{
  const v = record(value, path, [
    'targetId',
    'ownerKind',
    'ownerId',
    'anchor',
    'text',
    'layout',
  ])
  identity(v.targetId, `${path}/targetId`)
  if (v.ownerKind !== 'procedure' && v.ownerKind !== 'script')
    fail(`${path}/ownerKind`, 'expected procedure or script')
  identity(v.ownerId, `${path}/ownerId`)
  if (v.anchor !== undefined) identity(v.anchor, `${path}/anchor`)
  authoredCommentText(v.text, `${path}/text`)
  if (v.layout !== undefined) partialLayout(v.layout, `${path}/layout`)
}

function section(value: unknown, path: string): void
{
  const v = record(value, path, ['targetId', 'text', 'layout'])
  identity(v.targetId, `${path}/targetId`)
  authoredCommentText(v.text, `${path}/text`)
  partialLayout(v.layout, `${path}/layout`)
  const layout = v.layout as Record<string, unknown>
  if (layout.x === undefined || layout.y === undefined)
    fail(`${path}/layout`, 'a detached note needs x & y')
}

// notes or sections: an array of at most 8192 rows, each checked by its row rule
function rows(
  value: unknown,
  path: string,
  check: (row: unknown, path: string) => void
): void
{
  if (!Array.isArray(value) || value.length > 8192)
    fail(path, 'expected an array with at most 8192 entries')
  value.forEach((entry, index) => check(entry, `${path}/${index}`))
}

export function parseWorkspaceEditorSourceV2(
  value: unknown
): WorkspaceEditorSourceV2
{
  const limits = HARD_EDIT_ADMISSION_LIMITS
  const scanned = scanStrictJson(
    value instanceof Uint8Array || typeof value === 'string'
      ? value
      : JSON.stringify(value),
    {
      maxDepth: limits.maxJsonDepth,
      maxMembersPerContainer: limits.maxMembersPerContainer,
      maxNodes: limits.maxJsonNodes,
    }
  ).value
  const v = record(scanned, 'editor', [
    'schemaVersion',
    'kind',
    'turboWarpSettings',
    'notes',
    'sections',
  ])
  if (v.schemaVersion !== 1) fail('editor/schemaVersion', 'expected 1')
  if (v.kind !== 'workspace-editor')
    fail('editor/kind', 'expected workspace-editor')
  if (v.turboWarpSettings !== undefined)
  {
    const tw = record(v.turboWarpSettings, 'editor/turboWarpSettings', [
      'settings',
      'layout',
    ])
    settings(tw.settings, 'editor/turboWarpSettings/settings')
    if (tw.layout !== undefined)
      partialLayout(tw.layout, 'editor/turboWarpSettings/layout')
  }
  if (v.notes !== undefined) rows(v.notes, 'editor/notes', note)
  if (v.sections !== undefined) rows(v.sections, 'editor/sections', section)
  return v as unknown as WorkspaceEditorSourceV2
}

// * key order is the caller's, so the text (& the archive bytes) follow the settings object exactly
export function turboWarpSettingsCommentTextV1(
  value: TurboWarpProjectSettingsV1
): string
{
  settings(value, 'turboWarpSettings')
  return JSON.stringify(value) + TURBOWARP_SETTINGS_MARKER_V1
}

function conflict(message: string): never
{
  throw new WorkspaceSourceErrorV2('WORKSPACE_EDITOR_CONFLICT', message)
}

// the equal comment already in place for a request, or undefined when a new one must be added
function existingComment(
  project: ProjectIR,
  request: WorkspaceCommentRequestV2
): string | undefined
{
  const target = project.json.targets[request.targetIndex]!
  if (request.blockId !== null)
  {
    const block = scratchRecordValue(target.blocks, request.blockId)
    if (!isBlockEntry(block))
      conflict(`${request.opId}: comment block ${request.blockId} is absent`)
    if (block.comment === undefined) return undefined
    const current = scratchRecordValue(target.comments, block.comment)
    if (current?.blockId === request.blockId && current.text === request.text)
      return block.comment
    return conflict(`${request.opId}: block already has another comment`)
  }
  if (request.marker === undefined) return undefined
  const marker = request.marker
  const matchesMarker = (text: string): boolean =>
    marker === TURBOWARP_SETTINGS_MARKER_V1
      ? hasTurboWarpSettingsLineSuffixV1(text)
      : text.includes(marker)
  const matches = project.json.targets.flatMap((owner, targetIndex) =>
    scratchRecordEntries(owner.comments ?? {})
      .filter(([, comment]) => matchesMarker(comment.text))
      .map(([commentId, comment]) => ({ targetIndex, commentId, comment }))
  )
  if (matches.length === 0) return undefined
  const match = matches[0]!
  if (
    matches.length !== 1 ||
    match.targetIndex !== request.targetIndex ||
    match.comment.blockId != null ||
    match.comment.text !== request.text
  )
    conflict(`${request.opId}: a conflicting marked comment exists`)
  return match.commentId
}

// add each requested comment in order through the edit comment primitive, keeping an equal one already in place
// * comment IDs come from the project's allocator in request order, so the same requests give the same bytes
export function assignWorkspaceCommentsV2(
  project: ProjectIR,
  requests: readonly WorkspaceCommentRequestV2[]
): WorkspaceCommentAssignmentV2[]
{
  let settingsRequest: { targetIndex: number; text: string } | undefined
  for (const request of requests)
  {
    const target = project.json.targets[request.targetIndex]
    if (!target) conflict(`${request.opId}: comment target is absent`)
    if (request.marker === TURBOWARP_SETTINGS_MARKER_V1)
    {
      commentText(request.text, `${request.opId}/text`)
      if (request.blockId !== null)
        conflict(`${request.opId}: settings comment must be detached`)
      if (!target.isStage)
        conflict(`${request.opId}: settings comment must be on the stage`)
      if (turboWarpSettingsLines(request.text).length !== 1)
        fail(`${request.opId}/text`, 'expected exactly one settings line')
      if (
        settingsRequest !== undefined &&
        (settingsRequest.targetIndex !== request.targetIndex ||
          settingsRequest.text !== request.text)
      )
        conflict(`${request.opId}: a conflicting marked comment exists`)
      settingsRequest = {
        targetIndex: request.targetIndex,
        text: request.text,
      }
    }
    else
    {
      authoredCommentText(request.text, `${request.opId}/text`)
    }
  }
  return requests.map((request) =>
  {
    const existing = existingComment(project, request)
    const summary = {
      opId: request.opId,
      targetIndex: request.targetIndex,
      blockId: request.blockId,
    }
    if (existing !== undefined)
      return { ...summary, commentId: existing, existing: true }
    const operation = {
      kind: 'comment.add',
      opId: request.opId,
      attachment: { kind: request.blockId === null ? 'detached' : 'attached' },
      text: request.text,
      layout: { ...request.layout },
      expectedCommentMapState: commentMapStateV1(project, request.targetIndex),
    } as unknown as CommentOperationV1
    const result = applyCommentOperationV1(project, {
      targetIndex: request.targetIndex,
      operation,
      ...(request.blockId === null ? {} : { blockId: request.blockId }),
    })
    return { ...summary, commentId: result.commentId, existing: false }
  })
}

interface PlacedComment
{
  readonly commentId: string
  readonly x: number
  readonly y: number
  readonly right: number
  readonly bottom: number
}

// expanded comments whose stored rectangles intersect, sampled stably up to remainingBudget while counting true total
function collectOverlaps(
  targetIndex: number,
  placed: PlacedComment[],
  found: WorkspaceEditorDiagnosticV2[],
  remainingBudget: number
): { sampled: number; total: number }
{
  placed.sort(
    (a, b) =>
      a.x - b.x ||
      a.y - b.y ||
      (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0)
  )
  let sampled = 0
  let total = 0
  for (let leftIndex = 0; leftIndex < placed.length; leftIndex++)
  {
    const left = placed[leftIndex]!
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < placed.length;
      rightIndex++
    )
    {
      const right = placed[rightIndex]!
      if (right.x >= left.right) break
      if (right.y < left.bottom && left.y < right.bottom)
      {
        total++
        if (sampled < remainingBudget)
        {
          found.push({
            code: 'comment.overlap',
            targetIndex,
            commentId: left.commentId,
            otherCommentId: right.commentId,
            message: 'expanded comments overlap on the workspace',
          })
          sampled++
        }
      }
    }
  }
  if (total > sampled)
    found.push({
      code: 'comment.overlap_truncated',
      targetIndex,
      sampled,
      total,
      truncated: true,
      message: `sampled ${sampled} of ${total} overlapping expanded comment pairs`,
    })
  return { sampled, total }
}

// broken links, unusable layouts, bounded overlapping expanded comments & misplaced turbowarp settings in a project
export function workspaceCommentDiagnosticsReportV2(
  project: ProjectIR,
  sampleLimit = WORKSPACE_COMMENT_OVERLAP_SAMPLE_LIMIT_V2
): WorkspaceCommentDiagnosticsReportV2
{
  if (!Number.isSafeInteger(sampleLimit) || sampleLimit < 0)
    fail('sampleLimit', 'expected a nonnegative safe integer')
  const found: WorkspaceEditorDiagnosticV2[] = []
  const markers: { targetIndex: number; commentId: string }[] = []
  let markerLineCount = 0
  let sampledOverlaps = 0
  let totalOverlaps = 0
  for (const [targetIndex, target] of project.json.targets.entries())
  {
    const placed: PlacedComment[] = []
    const report = (code: string, commentId: string, message: string) =>
      found.push({ code, targetIndex, commentId, message })
    for (const [commentId, comment] of scratchRecordEntries(
      target.comments ?? {}
    ))
    {
      const settingsLines = turboWarpSettingsLines(comment.text).length
      if (settingsLines > 0)
      {
        markerLineCount += settingsLines
        markers.push({ targetIndex, commentId })
      }
      if (comment.text.length > WORKSPACE_COMMENT_TEXT_LIMIT_V2)
        report('comment.text_length', commentId, 'text exceeds the edit bound')
      if (typeof comment.blockId === 'string')
      {
        const block = scratchRecordValue(target.blocks, comment.blockId)
        if (!isBlockEntry(block) || block.comment !== commentId)
          report('comment.link', commentId, 'attached block does not link back')
      }
      const { x, y, width, height } = comment
      if (
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !(Number(width) > 0) ||
        !(Number(height) > 0)
      )
        report('comment.layout', commentId, 'comment has no usable rectangle')
      else if (comment.minimized !== true)
        placed.push({
          commentId,
          x,
          y,
          right: x + width!,
          bottom: y + height!,
        })
    }
    for (const [blockId, block] of scratchRecordEntries(target.blocks))
      if (
        isBlockEntry(block) &&
        block.comment !== undefined &&
        scratchRecordValue(target.comments, block.comment)?.blockId !== blockId
      )
        found.push({
          code: 'comment.link',
          targetIndex,
          blockId,
          message: 'block names a comment that is not attached to it',
        })
    const targetOverlaps = collectOverlaps(
      targetIndex,
      placed,
      found,
      sampleLimit - sampledOverlaps
    )
    sampledOverlaps += targetOverlaps.sampled
    totalOverlaps += targetOverlaps.total
  }
  for (const marker of markers)
  {
    const comment =
      project.json.targets[marker.targetIndex]!.comments![marker.commentId]!
    if (
      markerLineCount > 1 ||
      !project.json.targets[marker.targetIndex]!.isStage ||
      comment.blockId != null
    )
      found.push({
        ...marker,
        code: 'settings.placement',
        message: 'turbowarp reads one detached settings comment on the stage',
      })
  }
  return {
    diagnostics: found,
    overlaps: {
      sampleLimit,
      sampled: sampledOverlaps,
      total: totalOverlaps,
      truncated: totalOverlaps > sampledOverlaps,
    },
  }
}

export function workspaceCommentDiagnosticsV2(
  project: ProjectIR
): WorkspaceEditorDiagnosticV2[]
{
  return [...workspaceCommentDiagnosticsReportV2(project).diagnostics]
}
