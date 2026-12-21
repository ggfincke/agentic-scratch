// packages/ir/src/project/compact-project-ids.ts
// losslessly shorten internal scratch project ids w/ inverse-map & reference verification

import {
  hasScratchRecordKey,
  scratchRecordEntries,
  scratchRecordKeys,
  scratchRecordValue,
  type Block,
  type BlockEntry,
  type Comment,
  type Monitor,
  type ProjectJson,
  type Target,
} from '@scratch-agent/sb3'

// printable ascii w/o digits, xml-unsafe chars or backslashes: no vm id rewriting or integer-key reordering
const COMPACT_ID_ALPHABET =
  'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!#$%()*+,-./:;=?@[]^_`{|}~'

const DECLARATION_KINDS = ['variables', 'lists', 'broadcasts'] as const
const DECLARATION_FIELD_KEYS = ['VARIABLE', 'LIST', 'BROADCAST_OPTION'] as const

// static block & shadow ids hardcoded in scratch-gui & turbowarp toolboxes
// colliding w/ these breaks flyout lookups (e.g. sensing_of id "of" at rank 1175)
export const RESERVED_TOOLBOX_BLOCK_IDS: ReadonlySet<string> = new Set([
  'answer',
  'askandwait',
  'backdropnumbername',
  'current',
  'forever',
  'glidex',
  'glidey',
  'loudness',
  'motion_glideto',
  'movex',
  'movey',
  'of',
  'online',
  'operator_contains',
  'repeat_until',
  'sensing_of_object_menu',
  'sensing_setdragmode',
  'setx',
  'sety',
  'timer',
  'wait_until',
  'while',
])

export interface CompactProjectIdsOptions
{
  // shorten target.blocks keys & block refs (default true)
  blocks?: boolean
  // shorten variables/lists/broadcasts keys & declaration/monitor refs (default true)
  declarations?: boolean
  // shorten target.comments keys & block.comment refs (default true)
  comments?: boolean
  // shorten procedure mutation.argumentids & procedure input keys (default true)
  arguments?: boolean
  // verify every reference resolves cleanly after compaction (default true)
  verifyReferences?: boolean
  onBlockIds?: (index: number, ids: ReadonlyMap<string, string>) => void
  onCommentIds?: (index: number, ids: ReadonlyMap<string, string>) => void
}

export interface CompactProjectIdsCounts
{
  blocks: number
  declarations: number
  comments: number
  arguments: number
}

export interface CompactProjectIdsResult
{
  project: ProjectJson
  counts: CompactProjectIdsCounts
  blocks: number
  declarations: number
  comments: number
  arguments: number
}

export type ProjectIdReferenceIssueKind =
  | 'block-id'
  | 'block-next'
  | 'block-parent'
  | 'block-input'
  | 'block-shadow'
  | 'block-comment'
  | 'comment-id'
  | 'comment-block'
  | 'comment-link-mismatch'
  | 'argument-mutation'
  | 'argument-input'
  | 'argument-linkage'
  | 'declaration-primitive'
  | 'declaration-field'
  | 'declaration-duplicate'
  | 'monitor-declaration'
  | 'block-declaration-collision'
  | 'block-monitor-collision'

export interface ProjectIdReferenceIssue
{
  kind: ProjectIdReferenceIssueKind
  targetIndex?: number
  targetName?: string
  ownerId?: string
  detail: string
}

type BlockWithOptionalId = Block & { id?: unknown }
type CommentWithOptionalId = Comment & { id?: unknown }

interface DeclarationScopes
{
  variables: ReadonlySet<string>
  lists: ReadonlySet<string>
  broadcasts: ReadonlySet<string>
}

interface ProcedureCallRecord
{
  blockId: string
  proccode: string
  argumentIds: string[]
}

// shortest ids first; every character is non-numeric, so object key order survives serialization
function shortId(index: number): string
{
  let id = ''
  let remaining = index
  do
  {
    id = COMPACT_ID_ALPHABET[remaining % COMPACT_ID_ALPHABET.length]! + id
    remaining = Math.floor(remaining / COMPACT_ID_ALPHABET.length) - 1
  } while (remaining >= 0)
  return id
}

// allocate the shortest unreserved ids to the most used keys; stable ties keep the source order
function allocateIds(
  keys: readonly string[],
  visit: (use: (id: unknown) => void) => void,
  reserved: ReadonlySet<string> = new Set()
): Map<string, string>
{
  const counts = new Map<string, number>(keys.map((id) => [id, 0]))
  visit((id) =>
  {
    if (typeof id === 'string' && counts.has(id))
      counts.set(id, counts.get(id)! + 1)
  })
  const assigned = new Map<string, string>()
  let cursor = 0
  for (const [id] of [...counts].sort((left, right) => right[1] - left[1]))
  {
    let next = shortId(cursor++)
    while (reserved.has(next)) next = shortId(cursor++)
    assigned.set(id, next)
  }
  return assigned
}

// reserve toolbox ids, declaration ids (incl. palette reporters) & monitor ids against script blocks
function collectReservedBlockIds(project: ProjectJson): Set<string>
{
  const reserved = new Set<string>(RESERVED_TOOLBOX_BLOCK_IDS)
  visitDeclarationRefs(project, (id) =>
  {
    if (typeof id === 'string') reserved.add(id)
  })
  for (const monitor of project.monitors ?? []) reserved.add(monitor.id)
  return reserved
}

// reserve toolbox ids, block ids, kept monitor ids & undeclared refs against declaration ids
function collectReservedDeclarationIds(
  project: ProjectJson,
  declarationKeys: ReadonlySet<string>
): Set<string>
{
  const reserved = new Set<string>(RESERVED_TOOLBOX_BLOCK_IDS)
  for (const target of project.targets)
  {
    for (const [id, entry] of scratchRecordEntries(target.blocks))
    {
      reserved.add(id)
      if (!Array.isArray(entry))
      {
        const block = entry as BlockWithOptionalId
        if (typeof block.id === 'string') reserved.add(block.id)
      }
    }
  }
  for (const monitor of project.monitors ?? [])
  {
    if (!isDeclarationMonitor(monitor) || !declarationKeys.has(monitor.id))
      reserved.add(monitor.id)
  }
  visitDeclarationRefs(project, (id) =>
  {
    if (typeof id === 'string' && !declarationKeys.has(id)) reserved.add(id)
  })
  return reserved
}

function invertIdMap(ids: ReadonlyMap<string, string>): Map<string, string>
{
  const inverse = new Map<string, string>()
  for (const [before, after] of ids) inverse.set(after, before)
  if (inverse.size !== ids.size)
    throw new Error('Compacted id map is not bijective')
  return inverse
}

function isProcedureArgumentBlock(block: unknown): block is Block
{
  if (typeof block !== 'object' || block === null || Array.isArray(block))
    return false
  const opcode = (block as Block).opcode
  return opcode === 'procedures_prototype' || opcode === 'procedures_call'
}

function isDeclarationMonitor(monitor: Monitor): boolean
{
  return (
    monitor.opcode === 'data_variable' || monitor.opcode === 'data_listcontents'
  )
}

function parseArgumentIds(raw: unknown): string[] | null
{
  if (typeof raw !== 'string') return null
  let parsed: unknown
  try
  {
    parsed = JSON.parse(raw)
  }
  catch
  {
    return null
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((item): item is string => typeof item === 'string')
  )
    return null
  return parsed
}

function renameBlocksAndComments(
  blocks: Record<string, BlockEntry>,
  comments: Record<string, Comment> | undefined,
  ids: ReadonlyMap<string, string>
): {
  blocks: Record<string, BlockEntry>
  comments: Record<string, Comment> | undefined
}
{
  const known = (id: unknown): id is string =>
    typeof id === 'string' && ids.has(id)
  const nextBlocks = Object.fromEntries(
    scratchRecordEntries(blocks).map(([id, original]) =>
    {
      const entry = structuredClone(original)
      if (!Array.isArray(entry))
      {
        const block = entry as BlockWithOptionalId
        if (known(block.id)) block.id = ids.get(block.id)!
        if (known(block.next)) block.next = ids.get(block.next)!
        if (known(block.parent)) block.parent = ids.get(block.parent)!
        for (const [, input] of scratchRecordEntries(block.inputs))
        {
          for (let index = 1; index < input.length; index++)
          {
            const slot = input[index]
            if (known(slot)) input[index] = ids.get(slot)!
          }
        }
      }
      return [ids.get(id) ?? id, entry]
    })
  )
  const nextComments =
    comments === undefined ? undefined : structuredClone(comments)
  for (const [, comment] of scratchRecordEntries(nextComments))
  {
    if (known(comment.blockId)) comment.blockId = ids.get(comment.blockId)!
  }
  return { blocks: nextBlocks, comments: nextComments }
}

function compactTargetBlockIdsInPlace(
  target: Target,
  reserved: ReadonlySet<string>,
  capture?: (ids: ReadonlyMap<string, string>) => void
): number
{
  const keys = scratchRecordKeys(target.blocks)
  const ids = allocateIds(
    keys,
    (use) =>
    {
      for (const [id, entry] of scratchRecordEntries(target.blocks))
      {
        use(id)
        if (Array.isArray(entry)) continue
        const block = entry as BlockWithOptionalId
        if (typeof block.id === 'string') use(block.id)
        use(block.next)
        use(block.parent)
        for (const [, input] of scratchRecordEntries(block.inputs))
        {
          for (let index = 1; index < input.length; index++)
          {
            if (typeof input[index] === 'string') use(input[index])
          }
        }
      }
      for (const [, comment] of scratchRecordEntries(target.comments))
        use(comment.blockId)
    },
    reserved
  )
  const compact = renameBlocksAndComments(target.blocks, target.comments, ids)
  const restored = renameBlocksAndComments(
    compact.blocks,
    compact.comments,
    invertIdMap(ids)
  )
  if (
    JSON.stringify(restored.blocks) !== JSON.stringify(target.blocks) ||
    JSON.stringify(restored.comments) !== JSON.stringify(target.comments)
  )
    throw new Error(`Block graph did not round-trip for ${target.name}`)
  target.blocks = compact.blocks
  if (compact.comments !== undefined) target.comments = compact.comments
  capture?.(new Map(ids))
  return ids.size
}

// keep block keys in source order, including hats; each target must round-trip exactly through the inverse map
export function compactBlockIds(project: ProjectJson): {
  project: ProjectJson
  blocks: number
}
{
  const result = structuredClone(project)
  const reserved = collectReservedBlockIds(result)
  let blocks = 0
  for (const target of result.targets)
    blocks += compactTargetBlockIdsInPlace(target, reserved)
  return { project: result, blocks }
}

function renameCommentsAndBlockRefs(
  blocks: Record<string, BlockEntry>,
  comments: Record<string, Comment>,
  ids: ReadonlyMap<string, string>
): {
  blocks: Record<string, BlockEntry>
  comments: Record<string, Comment>
}
{
  const known = (id: unknown): id is string =>
    typeof id === 'string' && ids.has(id)
  const nextComments = Object.fromEntries(
    scratchRecordEntries(comments).map(([id, original]) =>
    {
      const comment = structuredClone(original) as CommentWithOptionalId
      if (known(comment.id)) comment.id = ids.get(comment.id)!
      return [ids.get(id) ?? id, comment]
    })
  )
  const nextBlocks = structuredClone(blocks)
  for (const [, entry] of scratchRecordEntries(nextBlocks))
  {
    if (!Array.isArray(entry) && known(entry.comment))
      entry.comment = ids.get(entry.comment)!
  }
  return { blocks: nextBlocks, comments: nextComments }
}

function compactTargetCommentIdsInPlace(
  target: Target,
  capture?: (ids: ReadonlyMap<string, string>) => void
): number
{
  const keys = scratchRecordKeys(target.comments)
  if (keys.length === 0 || !target.comments)
  {
    capture?.(new Map())
    return 0
  }
  const ids = allocateIds(keys, (use) =>
  {
    for (const [id, entry] of scratchRecordEntries(target.comments))
    {
      use(id)
      const comment = entry as CommentWithOptionalId
      if (typeof comment.id === 'string') use(comment.id)
    }
    for (const [, entry] of scratchRecordEntries(target.blocks))
    {
      if (!Array.isArray(entry)) use(entry.comment)
    }
  })
  const compact = renameCommentsAndBlockRefs(
    target.blocks,
    target.comments,
    ids
  )
  const restored = renameCommentsAndBlockRefs(
    compact.blocks,
    compact.comments,
    invertIdMap(ids)
  )
  if (
    JSON.stringify(restored.blocks) !== JSON.stringify(target.blocks) ||
    JSON.stringify(restored.comments) !== JSON.stringify(target.comments)
  )
    throw new Error(`Comment ids did not round-trip for ${target.name}`)
  target.blocks = compact.blocks
  target.comments = compact.comments
  capture?.(new Map(ids))
  return ids.size
}

// shorten comment keys & block.comment references per target, verified by exact inverse equality
export function compactCommentIds(project: ProjectJson): {
  project: ProjectJson
  comments: number
}
{
  const result = structuredClone(project)
  let comments = 0
  for (const target of result.targets)
    comments += compactTargetCommentIdsInPlace(target)
  return { project: result, comments }
}

function renameProcedureArgumentsInBlocks(
  blocks: Record<string, BlockEntry>,
  targetName: string,
  ids: ReadonlyMap<string, string>
): Record<string, BlockEntry>
{
  const nextBlocks = structuredClone(blocks)
  for (const [blockId, entry] of scratchRecordEntries(nextBlocks))
  {
    if (!isProcedureArgumentBlock(entry)) continue
    if (entry.mutation?.argumentids !== undefined)
    {
      const parsed = parseArgumentIds(entry.mutation.argumentids)
      if (parsed === null)
        throw new Error(
          `Invalid procedure argumentids in ${targetName} block ${blockId}`
        )
      if (parsed.length > 0)
        entry.mutation.argumentids = JSON.stringify(
          parsed.map((id) => ids.get(id) ?? id)
        )
    }
    if (entry.inputs)
    {
      entry.inputs = Object.fromEntries(
        scratchRecordEntries(entry.inputs).map(([key, value]) => [
          ids.get(key) ?? key,
          value,
        ])
      )
    }
  }
  return nextBlocks
}

function compactTargetArgumentIdsInPlace(target: Target): number
{
  const keySet = new Set<string>()
  for (const [blockId, entry] of scratchRecordEntries(target.blocks))
  {
    if (!isProcedureArgumentBlock(entry)) continue
    if (entry.mutation?.argumentids !== undefined)
    {
      const parsed = parseArgumentIds(entry.mutation.argumentids)
      if (parsed === null)
        throw new Error(
          `Invalid procedure argumentids in ${target.name} block ${blockId}`
        )
      for (const id of parsed) keySet.add(id)
    }
  }
  const keys = [...keySet]
  if (keys.length === 0) return 0
  const ids = allocateIds(keys, (use) =>
  {
    for (const [, entry] of scratchRecordEntries(target.blocks))
    {
      if (!isProcedureArgumentBlock(entry)) continue
      const parsed = parseArgumentIds(entry.mutation?.argumentids)
      if (parsed)
      {
        for (const id of parsed) use(id)
      }
      for (const inputKey of scratchRecordKeys(entry.inputs)) use(inputKey)
    }
  })
  const compact = renameProcedureArgumentsInBlocks(
    target.blocks,
    target.name,
    ids
  )
  const restored = renameProcedureArgumentsInBlocks(
    compact,
    target.name,
    invertIdMap(ids)
  )
  if (JSON.stringify(restored) !== JSON.stringify(target.blocks))
    throw new Error(
      `Procedure argument ids did not round-trip for ${target.name}`
    )
  target.blocks = compact
  return ids.size
}

// shorten procedure mutation.argumentids & procedure input keys per target, keeping prototype/call linkage exact
export function compactProcedureArgumentIds(project: ProjectJson): {
  project: ProjectJson
  arguments: number
}
{
  const result = structuredClone(project)
  let argumentCount = 0
  for (const target of result.targets)
    argumentCount += compactTargetArgumentIdsInPlace(target)
  return { project: result, arguments: argumentCount }
}

function visitPrimitiveDeclaration(
  value: unknown,
  use: (id: unknown) => void
): void
{
  if (
    Array.isArray(value) &&
    (value[0] === 11 || value[0] === 12 || value[0] === 13) &&
    value.length > 2 &&
    typeof value[2] === 'string'
  )
    use(value[2])
}

function rewritePrimitiveDeclaration(
  value: unknown,
  mapId: (id: string) => string
): void
{
  if (
    Array.isArray(value) &&
    (value[0] === 11 || value[0] === 12 || value[0] === 13) &&
    value.length > 2 &&
    typeof value[2] === 'string'
  )
    value[2] = mapId(value[2])
}

function visitDeclarationRefs(
  project: ProjectJson,
  use: (id: unknown) => void
): void
{
  for (const target of project.targets)
  {
    for (const kind of DECLARATION_KINDS)
    {
      for (const id of scratchRecordKeys(target[kind])) use(id)
    }
    for (const [, entry] of scratchRecordEntries(target.blocks))
    {
      if (Array.isArray(entry))
      {
        visitPrimitiveDeclaration(entry, use)
        continue
      }
      for (const fieldKey of DECLARATION_FIELD_KEYS)
      {
        const field = scratchRecordValue(entry.fields, fieldKey)
        if (
          Array.isArray(field) &&
          field.length > 1 &&
          typeof field[1] === 'string'
        )
          use(field[1])
      }
      for (const [, input] of scratchRecordEntries(entry.inputs))
      {
        for (let index = 1; index < input.length; index++)
          visitPrimitiveDeclaration(input[index], use)
      }
    }
  }
  for (const monitor of project.monitors ?? [])
  {
    if (isDeclarationMonitor(monitor)) use(monitor.id)
  }
}

// only declaration keys & typed reference slots change; literal strings, visible names & shortcut fields stay exact
function renameDeclarations(
  project: ProjectJson,
  ids: ReadonlyMap<string, string>
): ProjectJson
{
  const mapId = (id: string): string => ids.get(id) ?? id
  const result = structuredClone(project)
  for (const target of result.targets)
  {
    for (const kind of DECLARATION_KINDS)
    {
      const map = target[kind]
      if (!map) continue
      ;(target as unknown as Record<string, unknown>)[kind] =
        Object.fromEntries(
          scratchRecordEntries<unknown>(map).map(([id, value]) => [
            mapId(id),
            value,
          ])
        )
    }
    for (const [, entry] of scratchRecordEntries(target.blocks))
    {
      if (Array.isArray(entry))
      {
        rewritePrimitiveDeclaration(entry, mapId)
        continue
      }
      for (const fieldKey of DECLARATION_FIELD_KEYS)
      {
        const field = scratchRecordValue(entry.fields, fieldKey)
        if (
          Array.isArray(field) &&
          field.length > 1 &&
          typeof field[1] === 'string'
        )
          field[1] = mapId(field[1])
      }
      for (const [, input] of scratchRecordEntries(entry.inputs))
      {
        for (let index = 1; index < input.length; index++)
          rewritePrimitiveDeclaration(input[index], mapId)
      }
    }
  }
  for (const monitor of result.monitors ?? [])
  {
    if (isDeclarationMonitor(monitor)) monitor.id = mapId(monitor.id)
  }
  return result
}

// declarations stay disjoint from script blocks & kept monitors; inverse must restore every byte & key order
export function compactDeclarationIds(project: ProjectJson): {
  project: ProjectJson
  declarations: number
}
{
  const keys = [
    ...new Set(
      project.targets.flatMap((target) =>
        DECLARATION_KINDS.flatMap((kind) => scratchRecordKeys(target[kind]))
      )
    ),
  ]
  const reserved = collectReservedDeclarationIds(project, new Set(keys))
  const ids = allocateIds(
    keys,
    (use) => visitDeclarationRefs(project, use),
    reserved
  )
  const compact = renameDeclarations(project, ids)
  const restored = renameDeclarations(compact, invertIdMap(ids))
  if (JSON.stringify(restored) !== JSON.stringify(project))
    throw new Error('Declaration ids did not round-trip')
  return { project: compact, declarations: ids.size }
}

function checkPrimitiveRef(
  value: unknown,
  scopes: DeclarationScopes,
  targetIndex: number,
  targetName: string,
  ownerId: string,
  location: string,
  issues: ProjectIdReferenceIssue[]
): void
{
  if (!Array.isArray(value)) return
  const tag = value[0]
  if (tag !== 11 && tag !== 12 && tag !== 13) return
  if (value.length <= 2 || typeof value[2] !== 'string') return
  const id = value[2]
  const valid =
    tag === 11
      ? scopes.broadcasts.has(id)
      : tag === 12
        ? scopes.variables.has(id)
        : scopes.lists.has(id)
  if (!valid)
  {
    issues.push({
      kind: 'declaration-primitive',
      targetIndex,
      targetName,
      ownerId,
      detail: `${location} references undeclared primitive id ${JSON.stringify(id)} (tag ${tag})`,
    })
  }
}

function collectTargetScopes(
  target: Target,
  targetIndex: number,
  stageVariables: ReadonlySet<string>,
  stageLists: ReadonlySet<string>,
  allBroadcasts: ReadonlySet<string>,
  issues: ProjectIdReferenceIssue[]
): DeclarationScopes
{
  const seenDecl = new Set<string>()
  for (const kind of DECLARATION_KINDS)
  {
    for (const id of scratchRecordKeys(target[kind]))
    {
      if (seenDecl.has(id))
      {
        issues.push({
          kind: 'declaration-duplicate',
          targetIndex,
          targetName: target.name,
          ownerId: id,
          detail: `duplicate declaration id ${JSON.stringify(id)} in ${kind}`,
        })
      }
      seenDecl.add(id)
    }
  }
  return {
    variables: new Set([
      ...scratchRecordKeys(target.variables),
      ...stageVariables,
    ]),
    lists: new Set([...scratchRecordKeys(target.lists), ...stageLists]),
    broadcasts: allBroadcasts,
  }
}

function verifyBlockReferences(
  blockId: string,
  block: BlockWithOptionalId,
  target: Target,
  targetIndex: number,
  scopes: DeclarationScopes,
  issues: ProjectIdReferenceIssue[]
): void
{
  const blocks = target.blocks
  const comments = target.comments
  if (typeof block.id === 'string' && block.id !== blockId)
  {
    issues.push({
      kind: 'block-id',
      targetIndex,
      targetName: target.name,
      ownerId: blockId,
      detail: `block.id ${JSON.stringify(block.id)} disagrees with key ${JSON.stringify(blockId)}`,
    })
  }
  if (
    typeof block.next === 'string' &&
    !hasScratchRecordKey(blocks, block.next)
  )
  {
    issues.push({
      kind: 'block-next',
      targetIndex,
      targetName: target.name,
      ownerId: blockId,
      detail: `next references missing block ${JSON.stringify(block.next)}`,
    })
  }
  if (
    typeof block.parent === 'string' &&
    !hasScratchRecordKey(blocks, block.parent)
  )
  {
    issues.push({
      kind: 'block-parent',
      targetIndex,
      targetName: target.name,
      ownerId: blockId,
      detail: `parent references missing block ${JSON.stringify(block.parent)}`,
    })
  }
  if (typeof block.comment === 'string')
  {
    const comment = scratchRecordValue(comments, block.comment)
    if (!comment)
    {
      issues.push({
        kind: 'block-comment',
        targetIndex,
        targetName: target.name,
        ownerId: blockId,
        detail: `comment references missing comment ${JSON.stringify(block.comment)}`,
      })
    }
    else if (comment.blockId !== blockId)
    {
      issues.push({
        kind: 'comment-link-mismatch',
        targetIndex,
        targetName: target.name,
        ownerId: blockId,
        detail: `comment ${JSON.stringify(block.comment)} points to ${JSON.stringify(comment.blockId)} instead of ${JSON.stringify(blockId)}`,
      })
    }
  }
  for (const [inputName, input] of scratchRecordEntries(block.inputs))
  {
    for (let index = 1; index < input.length; index++)
    {
      const slot = input[index]
      const isShadow = input[0] === 1 || (input[0] !== 2 && index >= 2)
      if (typeof slot === 'string')
      {
        if (!hasScratchRecordKey(blocks, slot))
        {
          issues.push({
            kind: isShadow ? 'block-shadow' : 'block-input',
            targetIndex,
            targetName: target.name,
            ownerId: blockId,
            detail: `input ${JSON.stringify(inputName)}[${index}] references missing block ${JSON.stringify(slot)}`,
          })
        }
      }
      else
      {
        checkPrimitiveRef(
          slot,
          scopes,
          targetIndex,
          target.name,
          blockId,
          `input ${JSON.stringify(inputName)}[${index}]`,
          issues
        )
      }
    }
  }
  for (const fieldKey of DECLARATION_FIELD_KEYS)
  {
    const field = scratchRecordValue(block.fields, fieldKey)
    if (
      !Array.isArray(field) ||
      field.length <= 1 ||
      typeof field[1] !== 'string'
    )
      continue
    const valid =
      fieldKey === 'VARIABLE'
        ? scopes.variables.has(field[1])
        : fieldKey === 'LIST'
          ? scopes.lists.has(field[1])
          : scopes.broadcasts.has(field[1])
    if (!valid)
    {
      issues.push({
        kind: 'declaration-field',
        targetIndex,
        targetName: target.name,
        ownerId: blockId,
        detail: `field ${fieldKey} references undeclared id ${JSON.stringify(field[1])}`,
      })
    }
  }
}

function verifyProcedureBlock(
  blockId: string,
  block: Block,
  targetName: string,
  targetIndex: number,
  prototypes: Map<string, string[][]>,
  calls: ProcedureCallRecord[],
  issues: ProjectIdReferenceIssue[]
): void
{
  const rawArgs = block.mutation?.argumentids
  const parsed = rawArgs === undefined ? null : parseArgumentIds(rawArgs)
  if (rawArgs !== undefined && parsed === null)
  {
    issues.push({
      kind: 'argument-mutation',
      targetIndex,
      targetName,
      ownerId: blockId,
      detail: 'mutation.argumentids is not a valid JSON string array',
    })
    return
  }
  if (parsed === null) return
  const unique = new Set(parsed)
  if (unique.size !== parsed.length)
  {
    issues.push({
      kind: 'argument-mutation',
      targetIndex,
      targetName,
      ownerId: blockId,
      detail: 'mutation.argumentids contains duplicate ids',
    })
  }
  for (const inputKey of scratchRecordKeys(block.inputs))
  {
    if (!unique.has(inputKey))
    {
      issues.push({
        kind: 'argument-input',
        targetIndex,
        targetName,
        ownerId: blockId,
        detail: `procedure input key ${JSON.stringify(inputKey)} is absent from mutation.argumentids`,
      })
    }
  }
  const proccode = block.mutation?.proccode
  if (typeof proccode !== 'string') return
  if (block.opcode === 'procedures_prototype')
  {
    const list = prototypes.get(proccode)
    if (list) list.push(parsed)
    else prototypes.set(proccode, [parsed])
  }
  else
  {
    calls.push({ blockId, proccode, argumentIds: parsed })
  }
}

function verifyTargetComments(
  target: Target,
  targetIndex: number,
  issues: ProjectIdReferenceIssue[]
): void
{
  for (const [commentId, entry] of scratchRecordEntries(target.comments))
  {
    const comment = entry as CommentWithOptionalId
    if (typeof comment.id === 'string' && comment.id !== commentId)
    {
      issues.push({
        kind: 'comment-id',
        targetIndex,
        targetName: target.name,
        ownerId: commentId,
        detail: `comment.id ${JSON.stringify(comment.id)} disagrees with key ${JSON.stringify(commentId)}`,
      })
    }
    if (typeof comment.blockId !== 'string') continue
    const attached = scratchRecordValue(target.blocks, comment.blockId)
    if (!attached)
    {
      issues.push({
        kind: 'comment-block',
        targetIndex,
        targetName: target.name,
        ownerId: commentId,
        detail: `comment.blockId references missing block ${JSON.stringify(comment.blockId)}`,
      })
    }
    else if (
      !Array.isArray(attached) &&
      attached.comment !== undefined &&
      attached.comment !== commentId
    )
    {
      issues.push({
        kind: 'comment-link-mismatch',
        targetIndex,
        targetName: target.name,
        ownerId: commentId,
        detail: `attached block ${JSON.stringify(comment.blockId)} points to comment ${JSON.stringify(attached.comment)}`,
      })
    }
  }
}

function verifyTargetIdReferences(
  target: Target,
  targetIndex: number,
  stageVariables: ReadonlySet<string>,
  stageLists: ReadonlySet<string>,
  allBroadcasts: ReadonlySet<string>,
  allDeclarations: ReadonlySet<string>,
  issues: ProjectIdReferenceIssue[]
): void
{
  const scopes = collectTargetScopes(
    target,
    targetIndex,
    stageVariables,
    stageLists,
    allBroadcasts,
    issues
  )
  const prototypes = new Map<string, string[][]>()
  const calls: ProcedureCallRecord[] = []

  for (const [blockId, entry] of scratchRecordEntries(target.blocks))
  {
    if (allDeclarations.has(blockId))
    {
      issues.push({
        kind: 'block-declaration-collision',
        targetIndex,
        targetName: target.name,
        ownerId: blockId,
        detail: `block id ${JSON.stringify(blockId)} collides with declaration id`,
      })
    }
    if (Array.isArray(entry))
    {
      checkPrimitiveRef(
        entry,
        scopes,
        targetIndex,
        target.name,
        blockId,
        'top-level primitive',
        issues
      )
      continue
    }
    verifyBlockReferences(
      blockId,
      entry as BlockWithOptionalId,
      target,
      targetIndex,
      scopes,
      issues
    )
    if (isProcedureArgumentBlock(entry))
    {
      verifyProcedureBlock(
        blockId,
        entry,
        target.name,
        targetIndex,
        prototypes,
        calls,
        issues
      )
    }
  }

  for (const call of calls)
  {
    const matching = prototypes.get(call.proccode)
    if (!matching || matching.length !== 1) continue
    const expected = matching[0]!
    if (
      call.argumentIds.length !== expected.length ||
      call.argumentIds.some((id, index) => id !== expected[index])
    )
    {
      issues.push({
        kind: 'argument-linkage',
        targetIndex,
        targetName: target.name,
        ownerId: call.blockId,
        detail: `call argumentids for ${JSON.stringify(call.proccode)} disagree with its prototype`,
      })
    }
  }

  verifyTargetComments(target, targetIndex, issues)
}

function verifyMonitorReferences(
  project: ProjectJson,
  stage: Target | undefined,
  stageVariables: ReadonlySet<string>,
  stageLists: ReadonlySet<string>,
  issues: ProjectIdReferenceIssue[]
): void
{
  for (const [monitorIndex, monitor] of (project.monitors ?? []).entries())
  {
    for (const [targetIndex, target] of project.targets.entries())
    {
      if (hasScratchRecordKey(target.blocks, monitor.id))
      {
        issues.push({
          kind: 'block-monitor-collision',
          targetIndex,
          targetName: target.name,
          ownerId: monitor.id,
          detail: `monitor ${monitorIndex} (${monitor.opcode}) id ${JSON.stringify(monitor.id)} collides with block id`,
        })
      }
    }
    if (!isDeclarationMonitor(monitor)) continue
    const isList = monitor.opcode === 'data_listcontents'
    const candidates =
      monitor.spriteName === null || monitor.spriteName.length === 0
        ? stage
          ? [stage]
          : []
        : project.targets.filter(
            (target) => !target.isStage && target.name === monitor.spriteName
          )
    const found =
      candidates.length > 0 &&
      (candidates.some((target) =>
        hasScratchRecordKey(
          isList ? target.lists : target.variables,
          monitor.id
        )
      ) ||
        (isList ? stageLists.has(monitor.id) : stageVariables.has(monitor.id)))
    if (!found)
    {
      issues.push({
        kind: 'monitor-declaration',
        ownerId: String(monitorIndex),
        detail: `monitor ${monitorIndex} (${monitor.opcode}) references undeclared id ${JSON.stringify(monitor.id)}`,
      })
    }
  }
}

// verify every block, shadow, comment, procedure-argument, declaration & data-monitor id reference resolves
export function verifyProjectIdReferences(
  project: ProjectJson
): ProjectIdReferenceIssue[]
{
  const issues: ProjectIdReferenceIssue[] = []
  const stage = project.targets.find((target) => target.isStage)
  const stageVariables = new Set(scratchRecordKeys(stage?.variables))
  const stageLists = new Set(scratchRecordKeys(stage?.lists))
  const allBroadcasts = new Set(
    project.targets.flatMap((target) => scratchRecordKeys(target.broadcasts))
  )
  const allDeclarations = new Set(
    project.targets.flatMap((target) =>
      DECLARATION_KINDS.flatMap((kind) => scratchRecordKeys(target[kind]))
    )
  )

  for (const [targetIndex, target] of project.targets.entries())
  {
    verifyTargetIdReferences(
      target,
      targetIndex,
      stageVariables,
      stageLists,
      allBroadcasts,
      allDeclarations,
      issues
    )
  }
  verifyMonitorReferences(project, stage, stageVariables, stageLists, issues)
  return issues
}

// compact every enabled id namespace, asserting exact inverse equality per pass & full reference integrity after
export function compactProjectIds(
  project: ProjectJson,
  options: CompactProjectIdsOptions = {}
): CompactProjectIdsResult
{
  const enableBlocks = options.blocks ?? true
  const enableDeclarations = options.declarations ?? true
  const enableComments = options.comments ?? true
  const enableArguments = options.arguments ?? true
  const checkRefs = options.verifyReferences ?? true

  let current = structuredClone(project)
  const counts: CompactProjectIdsCounts = {
    blocks: 0,
    declarations: 0,
    comments: 0,
    arguments: 0,
  }

  if (enableBlocks)
  {
    const reservedBlocks = collectReservedBlockIds(current)
    for (const [index, target] of current.targets.entries())
      counts.blocks += compactTargetBlockIdsInPlace(
        target,
        reservedBlocks,
        options.onBlockIds?.bind(undefined, index)
      )
  }
  if (enableComments)
  {
    for (const [index, target] of current.targets.entries())
      counts.comments += compactTargetCommentIdsInPlace(
        target,
        options.onCommentIds?.bind(undefined, index)
      )
  }
  if (enableArguments)
  {
    for (const target of current.targets)
      counts.arguments += compactTargetArgumentIdsInPlace(target)
  }
  if (enableDeclarations)
  {
    const compacted = compactDeclarationIds(current)
    current = compacted.project
    counts.declarations = compacted.declarations
  }

  if (checkRefs)
  {
    const issues = verifyProjectIdReferences(current)
    if (issues.length > 0)
    {
      const sample = issues
        .slice(0, 5)
        .map((issue) =>
          issue.targetName
            ? `${issue.targetName} (${issue.kind}): ${issue.detail}`
            : `${issue.kind}: ${issue.detail}`
        )
        .join('; ')
      throw new Error(
        `Compacted project failed reference verification (${issues.length} issue${issues.length === 1 ? '' : 's'}): ${sample}`
      )
    }
  }

  return {
    project: current,
    counts,
    blocks: counts.blocks,
    declarations: counts.declarations,
    comments: counts.comments,
    arguments: counts.arguments,
  }
}
