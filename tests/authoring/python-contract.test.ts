// tests/authoring/python-contract.test.ts
// pin python-authored workspace sources to their hand-written TS equivalent, from JSON text to lowered blocks

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { ProjectIR, blankProject } from '@scratch-agent/ir'
import {
  compileScratchWorkspaceV2,
  type ScratchWorkspaceManifestV2,
  type WorkspaceBlockV2,
  type WorkspaceProcedureFileV2,
  type WorkspaceScriptFileV2,
  type WorkspaceSourceFileV2,
} from '@scratch-agent/ir/authoring'
import { targetEntityEvidenceSetV1 } from '@scratch-agent/ir/edit'
import { unpackSb3 } from '@scratch-agent/sb3'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SCRIPT = fileURLToPath(new URL('./python-contract.py', import.meta.url))

type Value = WorkspaceBlockV2 | number | string | { valueKind: string }
type SbInput = [number, unknown, unknown?]
interface SbBlock
{
  opcode: string
  inputs: Record<string, SbInput>
  fields: Record<string, unknown>
  mutation?: Record<string, string>
}

function sha256(bytes: Uint8Array): string
{
  return createHash('sha256').update(bytes).digest('hex')
}

function input(value: Value)
{
  if (typeof value === 'object' && 'valueKind' in value) return value
  if (typeof value === 'object') return { valueKind: 'block', value }
  return { valueKind: 'literal', value }
}

// written w/ inputs ahead of fields, so equal lowering never rests on python's key order
function block(
  opcode: string,
  inputs: Record<string, Value> = {},
  fields: Record<string, unknown> = {}
): WorkspaceBlockV2
{
  return {
    nodeKind: 'ordinary',
    opcode,
    inputs: Object.entries(inputs).map(([name, value]) => ({
      name,
      value: input(value),
    })),
    fields: Object.entries(fields).map(([name, value]) => ({
      name,
      value: value as never,
    })),
  } as WorkspaceBlockV2
}

const declaration = (id: string) => ({
  valueKind: 'entity',
  value: { entityKind: 'declaration', id },
})
const variable = (id: string) =>
  block('data_variable', {}, { VARIABLE: declaration(id) })
const set = (id: string, value: Value) =>
  block('data_setvariableto', { VALUE: value }, { VARIABLE: declaration(id) })
const param = (id: string) =>
  ({ nodeKind: 'parameterReporter', parameterId: id }) as WorkspaceBlockV2
const sequence = (blocks: WorkspaceBlockV2[]) => ({
  valueKind: 'statementSequence',
  value: { blocks },
})
const call = (amount: Value, tag: Value, on: Value) =>
  ({
    nodeKind: 'procedureCall',
    procedureId: 'step',
    arguments: [
      { parameterId: 'amount', value: input(amount) },
      { parameterId: 'tag', value: input(tag) },
      { parameterId: 'on', value: input(on) },
    ],
  }) as WorkspaceBlockV2

const STEP: WorkspaceProcedureFileV2 = {
  schemaVersion: 2,
  kind: 'procedure',
  signature: {
    warp: true,
    parts: [
      { kind: 'label', text: 'step by' },
      {
        kind: 'parameter',
        localKey: 'amount',
        name: 'amount',
        parameterType: 'number',
        defaultValue: 1.5,
      },
      { kind: 'label', text: 'tag' },
      {
        kind: 'parameter',
        localKey: 'tag',
        name: 'tag',
        parameterType: 'stringOrNumber',
        defaultValue: 7,
      },
      { kind: 'label', text: 'if' },
      {
        kind: 'parameter',
        localKey: 'on',
        name: 'on',
        parameterType: 'boolean',
        defaultValue: true,
      },
    ],
  },
  body: {
    blocks: [
      block('control_if_else', {
        CONDITION: param('on'),
        SUBSTACK: sequence([
          block(
            'data_changevariableby',
            { VALUE: param('amount') },
            { VARIABLE: declaration('score') }
          ),
        ]),
        SUBSTACK2: sequence([
          set(
            'label',
            block('operator_join', {
              STRING1: param('tag'),
              STRING2: param('amount'),
            })
          ),
        ]),
      }),
    ],
  },
}

const FLAG: WorkspaceScriptFileV2 = {
  schemaVersion: 2,
  kind: 'script',
  root: {
    rootKind: 'eventScript',
    hat: block('event_whenflagclicked'),
    body: {
      blocks: [
        set('a', 0.1 + 0.2),
        set('b', 2.5e-8),
        set('score', -0),
        set('label', 2 ** 53 - 1),
        block('control_if', {
          CONDITION: block('operator_lt', {
            OPERAND1: block('operator_add', { NUM1: variable('a'), NUM2: 1 }),
            OPERAND2: variable('b'),
          }),
          SUBSTACK: sequence([
            call(
              block('operator_multiply', { NUM1: variable('a'), NUM2: 2 }),
              7,
              block('operator_gt', {
                OPERAND1: variable('a'),
                OPERAND2: variable('b'),
              })
            ),
          ]),
        }),
        block('control_if', {
          CONDITION: block('operator_lt', {
            OPERAND1: variable('a'),
            OPERAND2: -9,
          }),
          SUBSTACK: sequence([
            call(
              5,
              'x',
              block('operator_equals', {
                OPERAND1: variable('b'),
                OPERAND2: 1,
              })
            ),
          ]),
        }),
        set(
          'label',
          block('operator_subtract', { NUM1: variable('a'), NUM2: 1e-7 })
        ),
      ],
    },
  },
}

const ORDERED = {
  b: 1,
  10: 2,
  '2': 3,
  '01': 4,
  '4294967295': 5,
  a: [
    0.1 + 0.2,
    1e21,
    1e-7,
    1.5e-6,
    -0,
    5.0,
    2 ** 53 + 1,
    1 / 3,
    123456789012345680000,
    -2.5e-300,
    NaN,
    Infinity,
  ],
}

function authorPython(): {
  sources: Record<string, string>
  ordered: string
} | null
{
  const run = spawnSync(
    'uv',
    ['run', '--offline', '--locked', 'python', '-B', SCRIPT],
    { cwd: ROOT, encoding: 'utf8' }
  )
  if (run.error && (run.error as NodeJS.ErrnoException).code === 'ENOENT')
    return null
  assert.equal(run.status, 0, run.stderr)
  return JSON.parse(run.stdout) as {
    sources: Record<string, string>
    ordered: string
  }
}

async function compile(sources: Record<string, string>)
{
  const baselineBytes = await blankProject().toSb3()
  const baseline = await ProjectIR.fromSb3(baselineBytes)
  const fingerprint = targetEntityEvidenceSetV1(baseline.json)[0]!
    .semanticFingerprintSha256
  const files: WorkspaceSourceFileV2[] = [
    { path: 'baseline.sb3', bytes: baselineBytes },
    ...Object.entries(sources).map(([path, text]) => ({
      path,
      bytes: Buffer.from(text),
    })),
  ]
  const manifest: ScratchWorkspaceManifestV2 = {
    schemaVersion: 2,
    baseline: {
      kind: 'selectedProject',
      path: 'baseline.sb3',
      expectedArtifactSha256: sha256(baselineBytes),
    },
    targets: [
      {
        id: 'stage',
        kind: 'stage',
        name: 'Stage',
        existing: { expectedSemanticFingerprintSha256: fingerprint },
        logicMode: 'replace',
        declarations: ['a', 'b', 'score', 'label'].map((id) => ({
          id,
          kind: 'variable' as const,
          name: id,
        })),
        procedures: [{ id: 'step', path: 'step.json' }],
        scripts: [{ id: 'flag', path: 'flag.json' }],
      },
    ],
    runtimeTargets: [
      {
        schemaVersion: 1,
        runtime: 'scratch-official',
        scheduler: 'deterministic',
        tickRate: 30,
      },
    ],
  }
  const result = await compileScratchWorkspaceV2({
    manifest,
    files,
    baselineBytes,
    preparedAssets: [],
  })
  return (await unpackSb3(result.candidateBytes)).projectJsonText
}

test('python authoring serializes, validates and lowers exactly as the equivalent TS workspace', async (t) =>
{
  const python = authorPython()
  if (python === null)
  {
    t.skip('uv is not on PATH')
    return
  }
  // python text is what JSON.stringify writes for it: js number text, integer-like keys first
  assert.equal(python.ordered, JSON.stringify(ORDERED))
  for (const text of Object.values(python.sources))
    assert.equal(text, JSON.stringify(JSON.parse(text)))
  // the same nodes as the TS source on disk, w/ explicit V operands in written order & typed call arguments
  const typescript = {
    'step.json': JSON.stringify(STEP),
    'flag.json': JSON.stringify(FLAG),
  }
  for (const [path, text] of Object.entries(typescript))
    assert.deepEqual(JSON.parse(python.sources[path]!), JSON.parse(text))
  assert.notEqual(typescript['flag.json'], python.sources['flag.json'])

  const lowered = await compile(python.sources)
  assert.equal(lowered, await compile(typescript))
  const stage = (
    JSON.parse(lowered) as {
      targets: { blocks: Record<string, SbBlock> }[]
    }
  ).targets[0]!
  const blocks = Object.values(stage.blocks)
  const ofOpcode = (opcode: string) =>
    blocks.filter((entry) => entry.opcode === opcode)
  const variableName = (entry: SbInput) => (entry[1] as [number, string])[1]

  // (a + 1) < b, then the reflected -9 > a as a < -9
  const [sum, reflected] = ofOpcode('operator_lt')
  assert.equal(
    stage.blocks[sum!.inputs.OPERAND1![1] as string]!.opcode,
    'operator_add'
  )
  assert.equal(variableName(sum!.inputs.OPERAND2!), 'b')
  assert.equal(variableName(reflected!.inputs.OPERAND1!), 'a')
  assert.deepEqual(reflected!.inputs.OPERAND2![1], [10, -9])
  const [greater] = ofOpcode('operator_gt')
  assert.equal(variableName(greater!.inputs.OPERAND1!), 'a')
  assert.equal(variableName(greater!.inputs.OPERAND2!), 'b')

  const [prototype] = ofOpcode('procedures_prototype')
  assert.equal(prototype!.mutation!.proccode, 'step by %n tag %s if %b')
  const calls = ofOpcode('procedures_call')
  assert.equal(calls.length, 2)
  for (const entry of calls)
    assert.equal(entry.mutation!.proccode, 'step by %n tag %s if %b')
  const literals = blocks
    .flatMap((entry) => Object.values(entry.inputs ?? {}))
    .map((entry) => entry[1])
    .filter((value) => Array.isArray(value) && value[0] !== 12)
    .map((value) => (value as [number, unknown])[1])
  for (const value of [0.1 + 0.2, 2.5e-8, 2 ** 53 - 1, 1e-7])
    assert.ok(literals.includes(value), `literal ${value} lowers unchanged`)
})
