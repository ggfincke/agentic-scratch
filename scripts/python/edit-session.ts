// scripts/python/edit-session.ts
// one python-owned semantic edit session over the production project-edit host

import { randomBytes } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import {
  replaySemanticEditRunV1,
  type EditToolName,
  type EditToolResultV1,
  type HeadProjectionV1,
  type SemanticEditOperationGoalV1,
  type SemanticEditOperationV1,
} from '@scratch-agent/edit'
import { HARD_SB3_LIMITS, type ResourceProfileNameV1 } from '@scratch-agent/sb3'

import {
  canonicalSha256,
  captureSemanticEditAuthorityV1,
  createSemanticEditRunLayoutV1,
  ensurePrivateDirectory,
  readBoundedJsonV1,
  readBoundedRegularFileV1,
  semanticEditStaticAuthorityV1,
  sha256,
  writeExclusive,
  writeGeneratedSemanticEditInputsV1,
  writeJsonExclusive,
  type SemanticEditRunLayoutV1,
} from '../semantic-edit/harness.js'
import { writeSemanticEditBenchmarkFixtureV1 } from '../semantic-edit/benchmark-fixtures.js'
import {
  createSemanticEditMcpDriverV1,
  prepareSemanticEditMcpHostV1,
  type PreparedSemanticEditMcpHostV1,
  type SemanticEditMcpDriverV1,
} from '../semantic-edit/mcp-driver.js'
import {
  PythonEditRefusalV1,
  compilePythonEditContractV1,
  writePythonEditRegistrationBundleV1,
  type PythonEditChangeV1,
} from './edit-contract.js'

export { PythonEditRefusalV1 }

export interface PythonEditOpenArgsV1
{
  readonly resourceProfile?: ResourceProfileNameV1
  readonly toolkitRoot: string
  readonly sourcePath: string
  readonly sessionRoot: string
  readonly change: PythonEditChangeV1
  readonly outputBasename: string
  readonly scenarioTicks: number
  readonly callTimeoutMs: number
}

// the session's retained identity & head; persisted after each stateful call
interface PythonEditStateV1
{
  readonly schemaVersion: 1
  readonly runId: string
  readonly sourcePath: string
  readonly sourceSha256: string
  readonly inputPath: string
  readonly outputBasename: string
  readonly contract: {
    readonly registrationId: string
    readonly semanticContractSha256: string
    readonly evaluationPlanId: string
    readonly targetOrdinal: number
    readonly opId: string
    readonly newName: string
  }
  readonly host: PreparedSemanticEditMcpHostV1
  readonly callTimeoutMs: number
  readonly projectSessionId: string
  readonly sessionId: string
  readonly head: HeadProjectionV1
  readonly certificateSha256: string | null
  readonly exported: { readonly path: string; readonly sha256: string } | null
}

type SuccessData = Record<string, unknown>

const STATE_FILE = 'bridge-state.json'
// the production host's artifact store directory under the readable root
const EDIT_ARTIFACT_STORE_DIRECTORY = 'edit-artifacts'
const MAX_STATE_BYTES = 4 * 1024 * 1024
const MAX_INSPECT_ROWS = 2000
// leave room for retained evidence ids on post-apply pages under the 64 KiB MCP cap
const PAGE_SIZE = 16

function record(value: unknown, label: string): Record<string, unknown>
{
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} is not an object`)
  return value as Record<string, unknown>
}

function newRequestId(): string
{
  return `request_${randomBytes(24).toString('hex')}`
}

// names the inspect query on a host failure so a python caller sees which
// planning stage broke; refusals already carry their own code
async function labelHostFailure<T>(
  label: string,
  call: Promise<T>
): Promise<T>
{
  try
  {
    return await call
  }
  catch (error)
  {
    if (error instanceof PythonEditRefusalV1 || !(error instanceof Error))
      throw error
    error.message = `${label}: ${error.message}`
    throw error
  }
}

function editData<N extends EditToolName>(
  result: Extract<EditToolResultV1, { readonly tool: N }>,
  tool: N
): SuccessData
{
  if (!result.ok)
    throw new PythonEditRefusalV1(
      tool,
      result.error.code,
      result.error.safeMessage
    )
  return record((result as { readonly data: unknown }).data, `${tool} data`)
}

function projectData(value: unknown, tool: string): SuccessData
{
  const envelope = record(value, `${tool} result`)
  if (envelope.tool === tool && Object.hasOwn(envelope, 'data'))
    return record(envelope.data, `${tool} data`)
  const error = record(envelope.error ?? {}, `${tool} error`)
  throw new PythonEditRefusalV1(
    tool,
    String(error.code ?? 'project.refused'),
    String(error.message ?? error.safeMessage ?? `${tool} refused`)
  )
}

function headFromIdentity(value: unknown, label: string): HeadProjectionV1
{
  const head = record(record(value, `${label} identity`).postHead, label)
  if (
    typeof head.revisionId !== 'string' ||
    !Number.isSafeInteger(head.revisionNumber)
  )
    throw new Error(`${label} post head is incomplete`)
  return head as unknown as HeadProjectionV1
}

function expectedHead(sessionId: string, head: HeadProjectionV1)
{
  return {
    sessionId,
    expectedSourceArtifactSha256: head.sourceArtifactSha256,
    expectedRevisionNumber: head.revisionNumber,
    expectedRevisionId: head.revisionId,
    expectedCandidateSha256: head.candidateSha256,
    expectedAssetManifestSha256: head.assetManifestSha256,
    expectedChangeContractSha256: head.changeContractSha256,
    expectedCapabilityProfileSha256: head.capabilityProfileSha256,
  }
}

function setPointer(
  target: Record<string, unknown>,
  pointer: string,
  value: unknown
): void
{
  if (!pointer.startsWith('/') || pointer.includes('*'))
    throw new Error(`planning returned an unsupported destination ${pointer}`)
  const parts = pointer
    .slice(1)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
  let current = target
  for (const part of parts.slice(0, -1))
  {
    const existing = current[part]
    if (existing === undefined)
    {
      const nested: Record<string, unknown> = Object.create(null)
      current[part] = nested
      current = nested
    }
    else current = record(existing, `planning destination ${pointer}`)
  }
  const leaf = parts.at(-1)
  if (!leaf) throw new Error('planning destination has no leaf')
  current[leaf] = structuredClone(value)
}

function sessionRunLayout(sessionRoot: string, runId: string)
{
  return createSemanticEditRunLayoutV1(sessionRoot, runId)
}

function readState(sessionRoot: string): PythonEditStateV1
{
  const value = record(
    readBoundedJsonV1(
      join(sessionRoot, STATE_FILE),
      'python edit bridge state',
      MAX_STATE_BYTES
    ),
    'python edit bridge state'
  )
  if (value.schemaVersion !== 1 || typeof value.runId !== 'string')
    throw new Error('python edit bridge state is not schema version 1')
  return value as unknown as PythonEditStateV1
}

function writeState(sessionRoot: string, state: PythonEditStateV1): void
{
  const path = join(sessionRoot, STATE_FILE)
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  })
  renameSync(temporary, path)
}

// the production host pins exactly two rows, behavior & greenfield media; the
// media row is the toolkit's own generic template contract, never used here
async function writeContractRegistry(
  layout: SemanticEditRunLayoutV1,
  compiled: Awaited<ReturnType<typeof compilePythonEditContractV1>>
): Promise<{
  readonly registryPath: string
  readonly mediaContract: Awaited<
    ReturnType<typeof writeSemanticEditBenchmarkFixtureV1>
  >['mediaContract']
}>
{
  const fixtureRoot = join(layout.configRoot, 'media-template-fixture')
  const fixtureLayout = Object.freeze({
    ...layout,
    inputRoot: join(fixtureRoot, 'input'),
    assetInputRoot: join(fixtureRoot, 'asset-input'),
  })
  ensurePrivateDirectory(fixtureLayout.inputRoot)
  ensurePrivateDirectory(fixtureLayout.assetInputRoot)
  const fixture = await writeSemanticEditBenchmarkFixtureV1({
    root: join(fixtureRoot, 'registry-source'),
    inputs: await writeGeneratedSemanticEditInputsV1(fixtureLayout),
  })
  const fixtureManifest = record(
    readBoundedJsonV1(fixture.registryPath, 'media fixture registry'),
    'media fixture registry'
  )
  const mediaRow = record(
    (fixtureManifest.registrations as unknown[])[1],
    'media fixture registry row'
  )
  const registryRoot = join(layout.configRoot, 'registry-source')
  ensurePrivateDirectory(registryRoot)
  const editRow = writePythonEditRegistrationBundleV1(
    registryRoot,
    'python-edit',
    compiled
  )
  const mediaPaths = [
    String(mediaRow.registrationRelativePath),
    ...(mediaRow.retainedPolicyRelativePaths as string[]),
  ]
  for (const relativePath of mediaPaths)
  {
    ensurePrivateDirectory(dirname(join(registryRoot, relativePath)))
    copyFileSync(
      join(dirname(fixture.registryPath), relativePath),
      join(registryRoot, relativePath),
      constants.COPYFILE_EXCL
    )
  }
  const registryPath = join(registryRoot, 'contract-registry.json')
  writeJsonExclusive(registryPath, {
    schemaVersion: 1,
    kind: 'production-edit-contract-registry-v1',
    registrations: [
      editRow,
      {
        registrationRelativePath: mediaPaths[0],
        retainedPolicyRelativePaths: mediaPaths.slice(1),
      },
    ],
  })
  return { registryPath, mediaContract: fixture.mediaContract }
}

function publishedPath(
  outputRoot: string,
  outputBasename: string,
  expected: { readonly sha256: string; readonly byteLength: number }
): string
{
  const root = realpathSync(outputRoot)
  const entries = readdirSync(root, { withFileTypes: true }).slice(0, 64)
  for (const entry of entries)
  {
    if (!entry.isDirectory() || !entry.name.startsWith('edit-')) continue
    const candidate = join(root, entry.name, outputBasename)
    const info = lstatSync(candidate, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size !== expected.byteLength) continue
    const bytes = readBoundedRegularFileV1(
      candidate,
      HARD_SB3_LIMITS.maxCompressedBytes,
      'published project'
    )
    if (sha256(bytes) === expected.sha256) return realpathSync(candidate)
  }
  throw new Error('published project is absent from the output root')
}

export class PythonEditSessionV1
{
  #state: PythonEditStateV1
  #driver: SemanticEditMcpDriverV1 | null
  #lastPreview: SuccessData | null = null
  #terminal = false

  private constructor(
    readonly toolkitRoot: string,
    readonly sessionRoot: string,
    readonly layout: SemanticEditRunLayoutV1,
    state: PythonEditStateV1,
    driver: SemanticEditMcpDriverV1
  )
  {
    this.#state = state
    this.#driver = driver
  }

  static async open(args: PythonEditOpenArgsV1): Promise<PythonEditSessionV1>
  {
    for (const path of [args.toolkitRoot, args.sourcePath, args.sessionRoot])
      if (!isAbsolute(path)) throw new Error('bridge paths must be absolute')
    const sessionRoot = resolve(args.sessionRoot)
    if (existsSync(join(sessionRoot, STATE_FILE)))
      throw new PythonEditRefusalV1(
        'open',
        'python.session_root_not_empty',
        'session root already holds an edit session'
      )
    const sourceBytes = readBoundedRegularFileV1(
      args.sourcePath,
      HARD_SB3_LIMITS.maxCompressedBytes,
      'source project'
    )
    const sourceSha256 = sha256(sourceBytes)
    const compiled = await compilePythonEditContractV1({
      resourceProfile: args.resourceProfile,
      sourceBytes,
      sourceSha256,
      change: args.change,
      outputBasename: args.outputBasename,
      scenarioTicks: args.scenarioTicks,
    })
    const runId = `python-edit-${randomBytes(8).toString('hex')}`
    const layout = sessionRunLayout(sessionRoot, runId)
    const inputPath = join(layout.inputRoot, basename(args.sourcePath))
    writeExclusive(inputPath, sourceBytes)
    const copied = readBoundedRegularFileV1(
      inputPath,
      HARD_SB3_LIMITS.maxCompressedBytes,
      'private source copy'
    )
    if (sha256(copied) !== sourceSha256)
      throw new Error('private source copy differs from the selected source')
    const registry = await writeContractRegistry(layout, compiled)
    const authority = captureSemanticEditAuthorityV1(layout.runRoot, 'start')
    const host = prepareSemanticEditMcpHostV1({
      resourceProfile: args.resourceProfile,
      layout,
      principalSha256: canonicalSha256({
        schemaVersion: 1,
        boundary: 'python-local-semantic-edit',
        runId,
      }),
      pinnedScratchRuntimeSourceSha256: canonicalSha256({
        schemaVersion: 1,
        sourceTreeSha256: authority.source.treeSha256,
        versions: semanticEditStaticAuthorityV1().versions,
      }),
      authoritativeBuildManifestSha256: authority.executableManifest.sha256,
      behaviorContract: {
        registrationId: compiled.registration.registrationId,
        semanticContractSha256: compiled.registration.semanticContractSha256,
        evaluationPlanId: compiled.evaluationPlanId,
      },
      mediaContract: registry.mediaContract,
      contractRegistryPath: registry.registryPath,
      evidenceSummaryRelativePath:
        'evidence/python-edit-accepted-evidence-0.json',
    })
    const driver = await PythonEditSessionV1.#connect(
      args.toolkitRoot,
      layout,
      host,
      args.callTimeoutMs
    )
    try
    {
      const opened = projectData(
        (await driver.callProject('project_open', { inputPath })).result,
        'project_open'
      )
      if (
        typeof opened.sessionId !== 'string' ||
        record(opened.input, 'project input').sha256 !== sourceSha256
      )
        throw new Error('project_open did not retain the exact private copy')
      const begun = editData(
        (
          await driver.callEdit('edit_begin', {
            schemaVersion: 1,
            requestId: newRequestId(),
            baseline: {
              kind: 'projectSession',
              projectSessionId: opened.sessionId,
              expectedSourceArtifactSha256: sourceSha256,
            },
            changeContractRegistrationId: compiled.registration.registrationId,
            expectedSemanticContractSha256:
              compiled.registration.semanticContractSha256,
          })
        ).result,
        'edit_begin'
      )
      const identity = record(begun.identity, 'edit_begin identity')
      const state: PythonEditStateV1 = {
        schemaVersion: 1,
        runId,
        sourcePath: args.sourcePath,
        sourceSha256,
        inputPath,
        outputBasename: args.outputBasename,
        contract: {
          registrationId: compiled.registration.registrationId,
          semanticContractSha256: compiled.registration.semanticContractSha256,
          evaluationPlanId: compiled.evaluationPlanId,
          targetOrdinal: compiled.targetOrdinal,
          opId: compiled.opId,
          newName: compiled.newName,
        },
        host,
        callTimeoutMs: args.callTimeoutMs,
        projectSessionId: opened.sessionId,
        sessionId: String(identity.sessionId),
        head: headFromIdentity(identity, 'edit_begin'),
        certificateSha256: null,
        exported: null,
      }
      writeState(sessionRoot, state)
      return new PythonEditSessionV1(
        args.toolkitRoot,
        sessionRoot,
        layout,
        state,
        driver
      )
    }
    catch (error)
    {
      await PythonEditSessionV1.#retainAndClose(layout, driver, 'open')
      throw error
    }
  }

  // read-only exact replay of every retained session under a session root; the
  // production host cannot resume a session left open by a dead host, so this
  // reports what was retained & published instead of reattaching
  static async report(
    sessionRoot: string,
    resourceProfile?: ResourceProfileNameV1
  ): Promise<Record<string, unknown>>
  {
    const root = resolve(sessionRoot)
    const state = readState(root)
    const storeRoot = join(
      root,
      state.runId,
      'roots/readable-artifact',
      EDIT_ARTIFACT_STORE_DIRECTORY
    )
    const replay = existsSync(storeRoot)
      ? (await replaySemanticEditRunV1({ runRoot: storeRoot, resourceProfile }))
          .report
      : null
    let exported = state.exported
    const retained = replay?.sessions.find(
      (session) => session.sessionId === state.sessionId
    )
    // a host may have committed the receipt just before the bridge died
    if (
      !exported &&
      retained?.matched &&
      retained.state === 'closed-exported' &&
      retained.exports === 1 &&
      retained.exportReceiptSha256 &&
      retained.publishedSha256 === state.head.candidateSha256 &&
      retained.publishedByteLength !== null &&
      basename(state.outputBasename) === state.outputBasename
    )
    {
      const sha256 = retained.publishedSha256
      try
      {
        const path = publishedPath(
          join(root, state.runId, 'roots/output'),
          state.outputBasename,
          {
            sha256,
            byteLength: retained.publishedByteLength,
          }
        )
        exported = { path, sha256 }
      }
      catch
      {
        // the retained receipt still reports publication when the file was subsequently moved
      }
    }
    return {
      sessionId: state.sessionId,
      runRoot: join(root, state.runId),
      sourcePath: state.sourcePath,
      sourceSha256: state.sourceSha256,
      outputBasename: state.outputBasename,
      lastKnownHead: state.head,
      exported,
      replay,
    }
  }

  static async #connect(
    toolkitRoot: string,
    layout: SemanticEditRunLayoutV1,
    host: PreparedSemanticEditMcpHostV1,
    callTimeoutMs: number
  ): Promise<SemanticEditMcpDriverV1>
  {
    const driver = createSemanticEditMcpDriverV1({
      repositoryRoot: toolkitRoot,
      layout,
      preparedHost: host,
      hostBootstrapPath: host.descriptorPath,
      maximumCallDurationMs: callTimeoutMs,
      serverPath: join(toolkitRoot, 'packages/mcp/dist/transport/server.js'),
    })
    await driver.connect()
    return driver
  }

  static async #retainAndClose(
    layout: SemanticEditRunLayoutV1,
    driver: SemanticEditMcpDriverV1,
    label: string
  ): Promise<void>
  {
    try
    {
      await driver.close()
    }
    finally
    {
      const suffix = `${label}-${randomBytes(4).toString('hex')}`
      writeJsonExclusive(
        join(layout.evidenceRoot, `mcp-trace-${suffix}.json`),
        driver.trace()
      )
      writeJsonExclusive(join(layout.evidenceRoot, `server-${suffix}.json`), {
        schemaVersion: 1,
        stderr: driver.stderrEvidence(),
        process: driver.processObservation(),
      })
    }
  }

  get #live(): SemanticEditMcpDriverV1
  {
    if (this.#driver === null) throw new Error('edit bridge host is stopped')
    return this.#driver
  }

  #persist(patch: Partial<PythonEditStateV1>): void
  {
    this.#state = { ...this.#state, ...patch }
    writeState(this.sessionRoot, this.#state)
  }

  #expected()
  {
    return expectedHead(this.#state.sessionId, this.#state.head)
  }

  // a revision change also clears any certificate in the same state write, so
  // no intermediate state pairs the new head w/ the old certificate
  #advance(data: SuccessData, label: string, revisionChange: boolean): void
  {
    this.#persist({
      head: headFromIdentity(data.identity, label),
      ...(revisionChange ? { certificateSha256: null } : {}),
    })
  }

  describe(): Record<string, unknown>
  {
    return {
      sessionId: this.#state.sessionId,
      runRoot: this.layout.runRoot,
      sourcePath: this.#state.sourcePath,
      sourceSha256: this.#state.sourceSha256,
      outputBasename: this.#state.outputBasename,
      registrationId: this.#state.contract.registrationId,
      head: this.#state.head,
      exported: this.#state.exported,
    }
  }

  async status(): Promise<SuccessData>
  {
    const data = editData(
      (
        await this.#live.callEdit('edit_status', {
          schemaVersion: 1,
          lookup: 'session',
          sessionId: this.#state.sessionId,
        })
      ).result,
      'edit_status'
    )
    if (data.head !== undefined)
      this.#persist({ head: data.head as HeadProjectionV1 })
    return data
  }

  async inspect(query: Record<string, unknown>): Promise<SuccessData[]>
  {
    const rows: SuccessData[] = []
    let cursor: string | undefined
    do
    {
      const data = editData(
        (
          await this.#live.callEdit('edit_inspect', {
            schemaVersion: 1,
            revisionSelection: 'currentHead',
            ...this.#expected(),
            query: query as never,
            page: { pageSize: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
          })
        ).result,
        'edit_inspect'
      )
      const collection = record(data.collection, 'inspection collection')
      for (const item of collection.items as unknown[])
        rows.push(record(item, 'inspection row'))
      cursor =
        typeof collection.nextCursor === 'string'
          ? collection.nextCursor
          : undefined
      if (rows.length > MAX_INSPECT_ROWS)
        throw new PythonEditRefusalV1(
          'edit_inspect',
          'python.inspect_too_large',
          `inspection exceeds ${MAX_INSPECT_ROWS} rows; narrow the query`
        )
    } while (cursor)
    return rows
  }

  async #planningPage(
    query: Record<string, unknown>
  ): Promise<{ header: SuccessData; items: SuccessData[] }>
  {
    const items: SuccessData[] = []
    let header: SuccessData | null = null
    let cursor: string | undefined
    do
    {
      const data = editData(
        (
          await labelHostFailure(
            `edit_inspect ${String(query.planningStage)}`,
            this.#live.callEdit('edit_inspect', {
              schemaVersion: 1,
              revisionSelection: 'currentHead',
              ...this.#expected(),
              query: query as never,
              page: { pageSize: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
            })
          )
        ).result,
        'edit_inspect'
      )
      const pageHeader = record(data.planningHeader, 'planning header')
      if (header === null) header = pageHeader
      else if (canonicalSha256(header) !== canonicalSha256(pageHeader))
        throw new Error('operation planning header changed across pages')
      const collection = record(data.collection, 'planning collection')
      for (const item of collection.items as unknown[])
        items.push(record(item, 'planning row'))
      cursor =
        typeof collection.nextCursor === 'string'
          ? collection.nextCursor
          : undefined
    } while (cursor)
    if (header === null) throw new Error('operation planning has no header')
    return { header, items }
  }

  // follows the target cursor under the same expected head until the contracted
  // ordinal appears, since a page holds at most PAGE_SIZE rows & fewer when the
  // response byte cap shortens it
  async #targetHandle(): Promise<Record<string, unknown>>
  {
    let target: Record<string, unknown> | undefined
    let cursor: string | undefined
    do
    {
      const data = editData(
        (
          await labelHostFailure(
            'edit_inspect targets',
            this.#live.callEdit('edit_inspect', {
              schemaVersion: 1,
              revisionSelection: 'currentHead',
              ...this.#expected(),
              issueHandles: true,
              query: { kind: 'targets' },
              page: { pageSize: PAGE_SIZE, ...(cursor ? { cursor } : {}) },
            })
          )
        ).result,
        'edit_inspect'
      )
      const collection = record(data.collection, 'target collection')
      target = (collection.items as Record<string, unknown>[]).find(
        (item) =>
          item.itemKind === 'entity' &&
          item.entityKind === 'target' &&
          record(item.location ?? {}, 'target location')
            .serializedTargetOrdinal === this.#state.contract.targetOrdinal
      )
      cursor =
        typeof collection.nextCursor === 'string'
          ? collection.nextCursor
          : undefined
    } while (target === undefined && cursor)
    if (
      !target ||
      typeof target.handle !== 'string' ||
      typeof target.semanticFingerprint !== 'string'
    )
      throw new PythonEditRefusalV1(
        'edit_inspect',
        'python.target_unavailable',
        'the contracted sprite has no exact handle at the current head'
      )
    return {
      entityKind: 'target',
      refKind: 'handle',
      token: target.handle,
      expectedSemanticFingerprint: target.semanticFingerprint,
    }
  }

  async #planOperation(): Promise<SemanticEditOperationV1>
  {
    const goal = {
      kind: 'target.renameSprite',
      opId: this.#state.contract.opId,
      newName: this.#state.contract.newName,
      target: await this.#targetHandle(),
    } as unknown as SemanticEditOperationGoalV1
    const choices = await this.#planningPage({
      kind: 'operationPlanningFacts',
      planningStage: 'enumerateChoices',
      plannedPrefix: [],
      goal,
    })
    if (
      typeof choices.header.choiceSetSha256 !== 'string' ||
      choices.header.totalChoiceCount !== 0
    )
      throw new Error('contracted rename unexpectedly requires choices')
    const facts = await this.#planningPage({
      kind: 'operationPlanningFacts',
      planningStage: 'completeChoices',
      plannedPrefix: [],
      goal,
      expectedChoiceSetSha256: choices.header.choiceSetSha256,
      choices: [],
    })
    if (typeof facts.header.planningFactSetSha256 !== 'string')
      throw new Error('operation planning fact header is incomplete')
    const operation = structuredClone(goal) as unknown as Record<
      string,
      unknown
    >
    for (const row of facts.items)
    {
      if (row.availability !== 'available')
        throw new PythonEditRefusalV1(
          'edit_inspect',
          String(row.refusalCode ?? 'edit.planning_unavailable'),
          `planning fact ${String(row.destination)} is ${String(row.availability)}`
        )
      const value = record(row.value, 'planning fact value')
      setPointer(operation, String(row.destination), value.value)
    }
    operation.expectedPlanningFactSetSha256 = facts.header.planningFactSetSha256
    return operation as unknown as SemanticEditOperationV1
  }

  async preview(): Promise<SuccessData>
  {
    const operation = await this.#planOperation()
    const data = editData(
      (
        await this.#live.callEdit('edit_preview', {
          schemaVersion: 1,
          sessionId: this.#state.sessionId,
          requestId: newRequestId(),
          batch: {
            schemaVersion: 1,
            expected: {
              ...this.#expected(),
              expectedCapabilitySnapshotSha256:
                this.#state.head.capabilitySnapshotSha256,
            },
            operations: [operation],
          },
        })
      ).result,
      'edit_preview'
    )
    this.#lastPreview = data
    return data
  }

  async apply(preview: SuccessData | null): Promise<SuccessData>
  {
    const selected = preview ?? this.#lastPreview
    if (selected === null)
      throw new PythonEditRefusalV1(
        'edit_apply',
        'python.preview_missing',
        'apply needs a preview from this session'
      )
    const data = editData(
      (
        await this.#live.callEdit('edit_apply', {
          schemaVersion: 1,
          requestId: newRequestId(),
          ...this.#expected(),
          previewId: String(selected.previewId),
          applyGuardSha256: String(selected.applyGuardSha256),
          expectedResolvedPlanSha256: String(selected.resolvedPlanSha256),
        })
      ).result,
      'edit_apply'
    )
    this.#lastPreview = null
    this.#advance(data, 'edit_apply', true)
    return data
  }

  async checkpoint(label: string, note: string | null): Promise<SuccessData>
  {
    const data = editData(
      (
        await this.#live.callEdit('edit_checkpoint', {
          schemaVersion: 1,
          requestId: newRequestId(),
          label,
          ...(note === null ? {} : { note }),
          ...this.#expected(),
        })
      ).result,
      'edit_checkpoint'
    )
    this.#advance(data, 'edit_checkpoint', false)
    return data
  }

  async undo(): Promise<SuccessData>
  {
    const data = editData(
      (
        await this.#live.callEdit('edit_undo', {
          schemaVersion: 1,
          requestId: newRequestId(),
          ...this.#expected(),
          expectedUndoableApplyRevisionId: this.#state.head.revisionId,
        })
      ).result,
      'edit_undo'
    )
    this.#advance(data, 'edit_undo', true)
    return data
  }

  async rollback(checkpoint: Record<string, unknown>): Promise<SuccessData>
  {
    if (
      typeof checkpoint.checkpointId !== 'string' ||
      typeof checkpoint.checkpointSha256 !== 'string'
    )
      throw new PythonEditRefusalV1(
        'edit_rollback',
        'python.checkpoint_invalid',
        'rollback needs a checkpoint returned by checkpoint()'
      )
    const data = editData(
      (
        await this.#live.callEdit('edit_rollback', {
          schemaVersion: 1,
          requestId: newRequestId(),
          ...this.#expected(),
          target: {
            kind: 'checkpoint',
            checkpointId: checkpoint.checkpointId,
            expectedCheckpointSha256: checkpoint.checkpointSha256,
          },
        })
      ).result,
      'edit_rollback'
    )
    this.#advance(data, 'edit_rollback', true)
    return data
  }

  async evaluate(): Promise<SuccessData>
  {
    const data = editData(
      (
        await this.#live.callEdit('edit_evaluate', {
          schemaVersion: 1,
          action: 'start',
          requestId: newRequestId(),
          evaluationPlanId: this.#state.contract.evaluationPlanId,
          ...this.#expected(),
        })
      ).result,
      'edit_evaluate'
    )
    const certificate = record(data.certificate ?? {}, 'certificate')
    this.#persist({
      certificateSha256:
        certificate.state === 'present' &&
        certificate.status === 'passed' &&
        typeof certificate.certificateSha256 === 'string'
          ? certificate.certificateSha256
          : null,
    })
    return data
  }

  async export(): Promise<SuccessData>
  {
    if (this.#state.certificateSha256 === null)
      throw new PythonEditRefusalV1(
        'edit_export',
        'python.certificate_missing',
        'export needs a passing evaluate() at the current head'
      )
    const data = editData(
      (
        await this.#live.callEdit('edit_export', {
          schemaVersion: 1,
          requestId: newRequestId(),
          certificateSha256: this.#state.certificateSha256,
          output: { kind: 'basename', basename: this.#state.outputBasename },
          ...this.#expected(),
        })
      ).result,
      'edit_export'
    )
    this.#terminal = true
    const published = {
      sha256: String(data.publishedSha256),
      byteLength: Number(data.publishedByteLength),
    }
    const path = publishedPath(
      this.layout.outputRoot,
      this.#state.outputBasename,
      published
    )
    this.#persist({ exported: { path, sha256: published.sha256 } })
    return { ...data, publishedPath: path }
  }

  async close(reason: string): Promise<SuccessData>
  {
    const data = editData(
      (
        await this.#live.callEdit('edit_close', {
          schemaVersion: 1,
          requestId: newRequestId(),
          reason,
          ...this.#expected(),
        })
      ).result,
      'edit_close'
    )
    this.#terminal = true
    return data
  }

  // ! the production host only terminalizes cleanly once every session is
  // ! closed, so an open session is closed unexported before the host stops
  async shutdown(): Promise<void>
  {
    if (!this.#terminal && this.#driver !== null)
    {
      try
      {
        await this.close('bridge shutdown')
      }
      catch (error)
      {
        console.error('close before shutdown failed', error)
      }
    }
    const driver = this.#driver
    this.#driver = null
    if (driver !== null)
      await PythonEditSessionV1.#retainAndClose(this.layout, driver, 'host')
  }
}
