// tests/mcp/edit-profile-recovery.test.ts
// host-only resource grants reach edit-source leases & resolve once from config & environment

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  ProjectSessionRegistry,
  resolveAuthoringResourceProfileV1,
  type ProjectSessionRegistryOptions,
} from '@scratch-agent/mcp'
import { buildFixtureSb3, packSb3, unpackSb3 } from '@scratch-agent/sb3'

interface ListTarget
{
  isStage: boolean
  lists?: Record<string, [string, number[]]>
}

function sha256(value: Uint8Array): string
{
  return createHash('sha256').update(value).digest('hex')
}

function notEditable(error: unknown): boolean
{
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'mcp.edit-source-not-editable'
  )
}

// one item past the standard 25,000 edit admission bound
async function listHeavyFixture(): Promise<Uint8Array>
{
  const fixture = await buildFixtureSb3()
  const unpacked = await unpackSb3(fixture.sb3)
  const project = JSON.parse(unpacked.projectJsonText) as {
    targets: ListTarget[]
  }
  const stage = project.targets.find((target) => target.isStage)
  assert.ok(stage)
  stage.lists = {
    ...stage.lists,
    'probe-list': [
      'probe',
      Array.from({ length: 25_001 }, (_, index) => index % 10),
    ],
  }
  return packSb3(JSON.stringify(project), unpacked.assets)
}

test('only a host large-project grant leases a 25,001-item list for editing', async (t) =>
{
  const root = mkdtempSync(join(tmpdir(), 'edit-profile-lease-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = {
    inputRoot: join(root, 'input'),
    outputRoot: join(root, 'output'),
    artifactRoot: join(root, 'artifacts'),
  }
  for (const path of Object.values(paths)) mkdirSync(path)
  const bytes = await listHeavyFixture()
  const inputPath = join(paths.inputRoot, 'list-heavy.sb3')
  writeFileSync(inputPath, bytes)

  const standardGrants: ProjectSessionRegistryOptions[] = [
    {},
    { resourceProfile: 'standard' },
  ]
  for (const options of standardGrants)
  {
    const registry = new ProjectSessionRegistry(paths, options)
    const opened = await registry.open(inputPath)
    assert.equal(opened.input.sha256, sha256(bytes))
    let leased = false
    await assert.rejects(
      () =>
        registry.withEditSourceLeaseV1(opened.sessionId, async () =>
        {
          leased = true
        }),
      notEditable
    )
    assert.equal(leased, false)
  }

  const elevated = new ProjectSessionRegistry(paths, {
    resourceProfile: 'large-project',
  })
  const opened = await elevated.open(inputPath)
  const lease = await elevated.withEditSourceLeaseV1(
    opened.sessionId,
    async (held) => ({
      sha256: held.sha256,
      byteLength: held.byteLength,
      bytesSha256: sha256(held.bytes),
      semanticSourceSha256: held.semanticSourceSha256,
      recheck: held.recheck().ok,
    })
  )
  assert.equal(lease.sha256, sha256(bytes))
  assert.equal(lease.bytesSha256, sha256(bytes))
  assert.equal(lease.byteLength, bytes.byteLength)
  assert.match(lease.semanticSourceSha256, /^[0-9a-f]{64}$/u)
  assert.equal(lease.recheck, true)
})

test('authoring resolves one effective profile from pinned config & environment', () =>
{
  assert.equal(resolveAuthoringResourceProfileV1(undefined, {}), 'standard')
  assert.equal(
    resolveAuthoringResourceProfileV1(undefined, {
      SCRATCH_AGENT_RESOURCE_PROFILE: 'large-project',
    }),
    'large-project'
  )
  assert.equal(
    resolveAuthoringResourceProfileV1('compact-media', {}),
    'compact-media'
  )
  assert.equal(
    resolveAuthoringResourceProfileV1('large-project', {
      SCRATCH_AGENT_RESOURCE_PROFILE: 'large-project',
    }),
    'large-project'
  )
  assert.throws(
    () =>
      resolveAuthoringResourceProfileV1('standard', {
        SCRATCH_AGENT_RESOURCE_PROFILE: 'large-project',
      }),
    /conflicting resource profiles/u
  )
  assert.throws(() =>
    resolveAuthoringResourceProfileV1(undefined, {
      SCRATCH_AGENT_RESOURCE_PROFILE: 'unbounded',
    })
  )
})
