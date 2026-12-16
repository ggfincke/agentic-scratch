// tests/ir/compact-project-ids.test.ts
// compaction references survive packing, vm serialization & zip64 round-trip

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
  compactProjectIds,
  roundTripSb3,
  verifyProjectIdReferences,
} from '@scratch-agent/ir'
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
