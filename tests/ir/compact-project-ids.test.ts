// tests/ir/compact-project-ids.test.ts
// compaction keeps references, vm behavior & source-map links across packing, serialization & zip64

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  compactBlockIds,
  compactDeclarationIds,
  compactProjectIds,
  roundTripSb3,
  verifyProjectIdReferences,
  type CompactProjectIdsOptions,
} from '@scratch-agent/ir'
import {
  remapWorkspaceSourceMapV2,
  type WorkspaceIdRenamesV2,
  type WorkspaceSourceMapV2,
} from '@scratch-agent/ir/authoring'
import { createVmWithEvidence } from '@scratch-agent/runner'
import {
  HARD_SB3_LIMITS,
  packSb3,
  unpackSb3,
  validateSb3,
  type Asset,
  type Block,
  type Monitor,
  type ProjectJson,
  type Target,
} from '@scratch-agent/sb3'

import { fixturePath } from '../helpers/repo-paths.js'

const PACK_OPTS = {
  projectJsonDate: new Date('2000-01-01T00:00:00Z'),
  assetDate: new Date(0),
  projectJsonCompressionLevel: 9,
  assetCompressionLevel: 6,
}

const MUT = {
  tagName: 'mutation',
  children: [],
  proccode: 'bump %s',
  argumentids: '["arg_long"]',
  warp: 'false',
}

const makeBlock = (opcode: string, patch: Partial<Block>): Block => ({
  opcode,
  next: null,
  parent: null,
  inputs: {},
  fields: {},
  shadow: false,
  topLevel: !patch.parent,
  ...patch,
})

const makeMonitor = (id: string, spriteName: string | null): Monitor => ({
  id,
  mode: spriteName ? 'list' : 'default',
  opcode: spriteName ? 'data_listcontents' : 'data_variable',
  params: spriteName ? { LIST: 'bag' } : { VARIABLE: 'score' },
  spriteName,
  value: spriteName ? [] : 1,
  width: 0,
  height: 0,
  x: 5,
  y: 5,
  visible: true,
})

async function loadFixture()
{
  const raw = await unpackSb3(readFileSync(fixturePath('comments.sb3')))
  const project = JSON.parse(raw.projectJsonText) as ProjectJson
  const [stage, sprite] = [project.targets[0]!, project.targets[1]!]
  stage.variables = { sv_long: ['score', 1] }
  stage.broadcasts = { sb_long: 'go' }
  sprite.lists = { ll_long: ['bag', []] }
  const protoMut = {
    ...MUT,
    argumentnames: '["d"]',
    argumentdefaults: '["1"]',
  }
  Object.assign(sprite.blocks, {
    def_long: makeBlock('procedures_definition', {
      next: 'chg_long',
      inputs: { custom_block: [1, 'proto_long'] },
    }),
    proto_long: makeBlock('procedures_prototype', {
      parent: 'def_long',
      shadow: true,
      mutation: protoMut,
    }),
    chg_long: makeBlock('data_changevariableby', {
      parent: 'def_long',
      next: 'call_long',
      inputs: { VALUE: [3, [13, 'bag', 'll_long'], [4, '1']] },
      fields: { VARIABLE: ['score', 'sv_long'] },
    }),
    call_long: makeBlock('procedures_call', {
      parent: 'chg_long',
      inputs: { arg_long: [1, [11, 'go', 'sb_long']] },
      mutation: MUT,
    }),
  })
  project.monitors = [makeMonitor('sv_long', null)]
  project.monitors.push(makeMonitor('ll_long', 'Sprite1'))
  return { project, assets: raw.assets }
}

const fixtureReady = loadFixture()

test('compacted references survive packing, VM serialization & checks', async () =>
{
  const { project, assets } = await fixtureReady
  const opts = { comments: false, arguments: false }
  const partial = compactProjectIds(project, opts)
  assert.equal(partial.comments + partial.arguments, 0)
  assert.deepEqual(verifyProjectIdReferences(partial.project), [])

  const compacted = compactProjectIds(project)
  assert.ok(compacted.blocks > 0 && compacted.declarations === 3)
  assert.ok(compacted.comments > 0 && compacted.arguments === 1)

  const json = JSON.stringify(compacted.project)
  const packed = await packSb3(json, assets, PACK_OPTS)
  assert.equal((await validateSb3(packed)).ok, true)

  const { vm } = await createVmWithEvidence(packed)
  let serialized: ProjectJson
  try
  {
    serialized = JSON.parse((vm as unknown as { toJSON(): string }).toJSON())
  }
  finally
  {
    vm.quit()
  }
  assert.deepEqual(verifyProjectIdReferences(serialized), [])
  const varKeys = (src: ProjectJson) => Object.keys(src.targets[0]!.variables)
  const monIds = (src: ProjectJson) => src.monitors?.map((entry) => entry.id)
  assert.deepEqual(varKeys(serialized), varKeys(compacted.project))
  assert.deepEqual(monIds(serialized), monIds(compacted.project))
  const byOp = (opcode: string) =>
    Object.values(serialized.targets[1]!.blocks).find(
      (entry): entry is Block =>
        !Array.isArray(entry) && entry.opcode === opcode
    )
  assert.equal(byOp('procedures_prototype')?.mutation?.argumentids, '["a"]')
  assert.equal(byOp('procedures_call')?.mutation?.argumentids, '["a"]')
  assert.deepEqual(Object.keys(byOp('procedures_call')?.inputs ?? {}), ['a'])

  const broken = structuredClone(project)
  broken.monitors![0]!.id = 'missing_decl'
  ;(broken.targets[1]!.blocks.def_long as Block).next = 'missing_block'
  assert.throws(() => compactProjectIds(broken), /reference verification/)
})

test('compacted project round-trips losslessly with ZIP64 entry count', async () =>
{
  const { project, assets } = await fixtureReady
  const { project: compacted } = compactProjectIds(project)
  const padded: Asset[] = [...assets]
  const empty = new Uint8Array(0)
  for (let i = 0; padded.length < 0xffff - 1; i++)
    padded.push({ path: `z${i.toString(36)}.txt`, bytes: empty })

  const archive = await packSb3(JSON.stringify(compacted), padded, PACK_OPTS)
  const end = archive.byteLength - 22
  const view = new DataView(archive.buffer, archive.byteOffset, archive.length)
  assert.equal(view.getUint16(end + 10, true), 0xffff)
  assert.equal(view.getUint32(end - 20, true), 0x07064b50)
  assert.equal(view.getUint32(end - 76, true), 0x06064b50)
  assert.equal(view.getBigUint64(end - 44, true), 0xffffn)

  const rt = await roundTripSb3(archive, { limits: HARD_SB3_LIMITS })
  assert.equal(rt.lossless, true)
  assert.equal(rt.stats.assets, 0xffff - 1)
  const unpacked = await unpackSb3(archive, { limits: HARD_SB3_LIMITS })
  const issues = verifyProjectIdReferences(JSON.parse(unpacked.projectJsonText))
  assert.deepEqual(issues, [])
})

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'
const SVG_MD5 = createHash('md5').update(SVG).digest('hex')
const SVG_ASSET: Asset = {
  path: `${SVG_MD5}.svg`,
  bytes: new TextEncoder().encode(SVG),
}

const makeTarget = (
  patch: Partial<Target> & Pick<Target, 'isStage' | 'name'>
) =>
  ({
    variables: {},
    lists: {},
    broadcasts: {},
    blocks: {},
    comments: {},
    currentCostume: 0,
    costumes: [
      {
        name: 'c',
        assetId: SVG_MD5,
        dataFormat: 'svg',
        md5ext: `${SVG_MD5}.svg`,
        rotationCenterX: 0,
        rotationCenterY: 0,
      },
    ],
    sounds: [],
    volume: 100,
    ...patch,
  }) as Target

// stage flag broadcasts go; the sprite's commented hat doubles its local x (initially 1) beside a palette reporter
// * the hat & x are the most used ids, so an unreserved allocator gives the hat the monitor's id
function broadcastProject(monitored: boolean): ProjectJson
{
  const stage = makeTarget({
    isStage: true,
    name: 'Stage',
    layerOrder: 0,
    tempo: 60,
    videoTransparency: 50,
    videoState: 'on',
    textToSpeechLanguage: null,
    broadcasts: { msg_long: 'go' },
    blocks: {
      flag_long: makeBlock('event_whenflagclicked', {
        next: 'bc_long',
        x: 0,
        y: 0,
      }),
      bc_long: makeBlock('event_broadcast', {
        parent: 'flag_long',
        inputs: { BROADCAST_INPUT: [1, [11, 'go', 'msg_long']] },
      }),
    },
  })
  const sprite = makeTarget({
    isStage: false,
    name: 'S',
    layerOrder: 1,
    visible: true,
    x: 0,
    y: 0,
    size: 100,
    direction: 90,
    draggable: false,
    rotationStyle: 'all around',
    variables: { var_x_long: ['x', 1] },
    blocks: {
      hat_long: makeBlock('event_whenbroadcastreceived', {
        next: 'chg_long',
        fields: { BROADCAST_OPTION: ['go', 'msg_long'] },
        comment: 'note_long',
        x: 0,
        y: 0,
      }),
      chg_long: makeBlock('data_changevariableby', {
        parent: 'hat_long',
        inputs: { VALUE: [3, [12, 'x', 'var_x_long'], [4, '1']] },
        fields: { VARIABLE: ['x', 'var_x_long'] },
      }),
      reporter_long: [12, 'x', 'var_x_long', 40, 40],
    },
    comments: {
      note_long: {
        blockId: 'hat_long',
        text: 'doubles x',
        x: 80,
        y: 0,
        width: 200,
        height: 200,
        minimized: false,
      },
      loose_long: {
        blockId: null,
        text: 'section',
        x: 400,
        y: 0,
        width: 200,
        height: 200,
        minimized: false,
      },
    },
  })
  const monitor: Monitor = {
    ...makeMonitor('var_x_long', 'S'),
    mode: 'default',
    opcode: 'data_variable',
    params: { VARIABLE: 'x' },
    value: 1,
    sliderMin: 0,
    sliderMax: 100,
    isDiscrete: true,
  }
  return {
    targets: [stage, sprite],
    monitors: monitored ? [monitor] : [],
    extensions: [],
    meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
  } as ProjectJson
}

interface SteppedVm
{
  greenFlag(): void
  runtime: {
    _step(): void
    targets: { variables: Record<string, { name: string; value: unknown }> }[]
  }
}

// x after each of four official-vm steps from the green flag
async function stepX(project: ProjectJson): Promise<unknown[]>
{
  const packed = await packSb3(JSON.stringify(project), [SVG_ASSET], PACK_OPTS)
  const { vm } = await createVmWithEvidence(packed)
  const stepped = vm as unknown as SteppedVm
  const values: unknown[] = []
  try
  {
    stepped.greenFlag()
    for (let step = 0; step < 4; step++)
    {
      stepped.runtime._step()
      const x = stepped.runtime.targets
        .flatMap((target) => Object.values(target.variables))
        .find((variable) => variable.name === 'x')
      values.push(x?.value)
    }
  }
  finally
  {
    vm.quit()
  }
  return values
}

const PASSES: Record<string, CompactProjectIdsOptions> = {
  full: {},
  partial: { comments: false, arguments: false },
}

test('compaction keeps broadcast behavior beside a visible monitor in the vm', async () =>
{
  const project = broadcastProject(true)
  const before = await stepX(project)
  assert.ok(before.includes(2), `original stepped ${before}`)

  // a hat holding the monitor's id is the collision the checker must name
  const collided = structuredClone(project)
  const { hat_long: hat, ...rest } = collided.targets[1]!.blocks
  collided.targets[1]!.blocks = { var_x_long: hat!, ...rest }
  ;(rest.chg_long as Block).parent = 'var_x_long'
  collided.targets[1]!.comments!.note_long!.blockId = 'var_x_long'
  const kinds = verifyProjectIdReferences(collided).map((issue) => issue.kind)
  assert.ok(kinds.includes('block-monitor-collision'), `${kinds}`)

  for (const [pass, opts] of Object.entries(PASSES))
  {
    const { project: compacted } = compactProjectIds(
      structuredClone(project),
      opts
    )
    const monitorIds = compacted.monitors!.map((monitor) => monitor.id)
    for (const target of compacted.targets)
    {
      for (const id of monitorIds)
        assert.equal(
          id in target.blocks,
          false,
          `${pass}: block reuses monitor ${id}`
        )
    }
    assert.deepEqual(await stepX(compacted), before, pass)
  }
})

test('palette reporters & script blocks stay disjoint from declarations w/o monitors', async () =>
{
  const project = broadcastProject(false)
  const before = await stepX(project)
  assert.ok(before.includes(2), `original stepped ${before}`)
  for (const [pass, opts] of Object.entries(PASSES))
  {
    const { project: compacted } = compactProjectIds(
      structuredClone(project),
      opts
    )
    assert.deepEqual(verifyProjectIdReferences(compacted), [], pass)
    const declarations = new Set(
      compacted.targets.flatMap((target) => [
        ...Object.keys(target.variables),
        ...Object.keys(target.lists ?? {}),
        ...Object.keys(target.broadcasts ?? {}),
      ])
    )
    const sprite = compacted.targets[1]!
    const reporter = Object.values(sprite.blocks).find((entry) =>
      Array.isArray(entry)
    ) as readonly unknown[] | undefined
    assert.ok(declarations.has(reporter?.[2] as string), pass)
    for (const target of compacted.targets)
    {
      for (const id of Object.keys(target.blocks))
        assert.equal(
          declarations.has(id),
          false,
          `${pass}: block ${id} reuses a declaration`
        )
    }
    assert.deepEqual(await stepX(compacted), before, pass)
  }
})

test('block & comment renames keep a remapped source map linked to the final project', () =>
{
  const project = broadcastProject(true)
  const map: WorkspaceSourceMapV2 = {
    schemaVersion: 1,
    kind: 'scratch-workspace-source-map',
    planSha256: 'plan',
    candidateSha256: 'candidate',
    settingsComment: null,
    sectionComments: [{ targetIndex: 1, commentId: 'loose_long' }],
    entries: [
      {
        ownerKind: 'script',
        logicalId: 'bump',
        targetIndex: 1,
        blockId: 'hat_long',
        x: 0,
        y: 0,
        aliases: { change: 'chg_long', inlined: null },
        commentIds: ['note_long'],
      },
    ],
    diagnostics: [
      {
        code: 'comment.overlap',
        targetIndex: 1,
        commentId: 'note_long',
        otherCommentId: 'loose_long',
        blockId: 'chg_long',
        message: 'fixture diagnostic',
      },
    ],
    overlapSummary: {
      sampleLimit: 1024,
      sampled: 1,
      total: 1,
      truncated: false,
    },
  }

  const renames = new Map<number, WorkspaceIdRenamesV2>()
  const record = (
    index: number,
    kind: 'blocks' | 'comments',
    ids: ReadonlyMap<string, string>
  ) => renames.set(index, { ...renames.get(index), [kind]: ids })
  const { project: compacted } = compactProjectIds(structuredClone(project), {
    onBlockIds: (index, ids) => record(index, 'blocks', ids),
    onCommentIds: (index, ids) => record(index, 'comments', ids),
  })
  const remapped = remapWorkspaceSourceMapV2(map, renames, 'final')

  const sprite = compacted.targets[1]!
  const comments = sprite.comments ?? {}
  const [entry] = remapped.entries
  assert.notEqual(entry!.blockId, 'hat_long')
  assert.equal(
    (sprite.blocks[entry!.blockId] as Block).opcode,
    'event_whenbroadcastreceived'
  )
  const change = entry!.aliases.change!
  assert.equal((sprite.blocks[change] as Block).opcode, 'data_changevariableby')
  assert.equal(entry!.aliases.inlined, null)
  const [note] = entry!.commentIds
  assert.notEqual(note, 'note_long')
  assert.equal(comments[note!]?.blockId, entry!.blockId)
  assert.equal((sprite.blocks[entry!.blockId] as Block).comment, note)
  const [section] = remapped.sectionComments!
  assert.equal(comments[section!.commentId]?.text, 'section')
  const [diagnostic] = remapped.diagnostics
  assert.equal(diagnostic!.blockId, change)
  assert.deepEqual(
    [diagnostic!.commentId, diagnostic!.otherCommentId],
    [note, section!.commentId]
  )
  assert.equal(remapped.finalSha256, 'final')
})

test('compaction never assigns or keeps the toolbox id "of"', async () =>
{
  // "of" is the 1175th generated id, so 1,200 entries reach it
  const names = ['of', ...Array.from({ length: 1199 }, (_, i) => `long_${i}`)]

  const crowdedBlocks = broadcastProject(false)
  for (const id of names)
    crowdedBlocks.targets[1]!.blocks[id] = makeBlock('motion_ifonedgebounce', {
      x: 0,
      y: 0,
    })
  const crowdedVariables = broadcastProject(false)
  for (const id of names) crowdedVariables.targets[1]!.variables[id] = [id, 0]

  // each allocator runs alone, so neither can lean on the other's reservations
  const blocks = compactBlockIds(crowdedBlocks).project
  const variables = compactDeclarationIds(crowdedVariables).project
  assert.equal('of' in blocks.targets[1]!.blocks, false)
  assert.equal('of' in variables.targets[1]!.variables, false)

  for (const project of [blocks, variables])
  {
    assert.deepEqual(verifyProjectIdReferences(project), [])
    const packed = await packSb3(
      JSON.stringify(project),
      [SVG_ASSET],
      PACK_OPTS
    )
    assert.equal((await roundTripSb3(packed)).lossless, true)
  }
})
