// scripts/python/inspect.ts
// write a read-only .sb3 inspection report for the python api & print one bounded control line

import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

import {
  ProjectIR,
  computeProjectDelta,
  summarizeProject,
} from '@scratch-agent/ir'
import { targetEntityEvidenceSetV1 } from '@scratch-agent/ir/edit'
import {
  readAuthoringHostConfigurationV1,
  resolveAuthoringResourceProfileV1,
} from '@scratch-agent/mcp'
import {
  admitSb3ForEdit,
  resourceProfileV1,
  resolveEditAdmissionLimits,
  resolveHardBoundedSb3Limits,
} from '@scratch-agent/sb3'
import {
  analyzeStaticProject,
  emitProjectScratchblocks,
} from '@scratch-agent/static'
import { countBySeverity, validateProject } from '@scratch-agent/validate'

const OPTIONS = new Set([
  'input',
  'baseline',
  'report-dir',
  'host-config',
  'host-sha256',
])
const MAX_CONTROL_LINE_BYTES = 16 * 1024

type Options = Record<string, string>

function argvOptions(): Options
{
  const args: Options = {}
  for (let index = 2; index < process.argv.length; index += 2)
  {
    const key = process.argv[index]?.replace(/^--/u, '')
    const value = process.argv[index + 1]
    if (
      !key ||
      !OPTIONS.has(key) ||
      value === undefined ||
      value.startsWith('--') ||
      Object.hasOwn(args, key)
    )
      throw new Error('unknown, duplicate or incomplete inspection option')
    args[key] = value
  }
  if (!args.input || !args['report-dir'])
    throw new Error('--input and --report-dir are required')
  return args
}

const sha256 = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

// reuse the same operator grant as the authoring session for both archives
async function admissionOptions(args: Options)
{
  if (Boolean(args['host-config']) !== Boolean(args['host-sha256']))
    throw new Error('host configuration requires a pinned digest')
  const host = args['host-config']
    ? await readAuthoringHostConfigurationV1(
        args['host-config'],
        args['host-sha256']
      )
    : undefined
  const resourceProfile = resolveAuthoringResourceProfileV1(
    host?.configuration.resourceProfile,
    process.env
  )
  const permissions = host?.configuration.permissions
  const limits = resolveHardBoundedSb3Limits(
    {
      ...resourceProfileV1(resourceProfile).archiveDefaults,
      ...permissions?.archiveLimits,
    },
    resourceProfile
  )
  const editLimits = resolveEditAdmissionLimits(
    permissions?.editLimits,
    resourceProfile
  )
  return { resourceProfile, limits, editLimits }
}

// absolute regular files only, read once so the hash names the inspected bytes
async function readSb3(
  path: string,
  options: Awaited<ReturnType<typeof admissionOptions>>
)
{
  if (!isAbsolute(path) || !path.endsWith('.sb3'))
    throw new Error('inspection inputs must be absolute .sb3 paths')
  const info = await lstat(path)
  if (!info.isFile()) throw new Error(`${path} is not a regular file`)
  if (info.size > options.limits.maxCompressedBytes)
    throw new Error('input exceeds the selected archive byte limit')
  const bytes = await readFile(path)
  const admission = await admitSb3ForEdit(bytes, options)
  const ir = ProjectIR.fromProjectJson(admission.project, admission.assets)
  return { bytes, ir, sha256: sha256(bytes) }
}

// every script of every target; the python view applies its own line budget
function scratchblocks(ir: ProjectIR)
{
  const targets = emitProjectScratchblocks(ir.toProjectJson()).targets
  const totalLines = targets.reduce(
    (sum, target) =>
      sum +
      target.scripts.reduce(
        (lines, script) => lines + script.split('\n').length,
        0
      ),
    0
  )
  return { targets, totalLines }
}

async function main(): Promise<void>
{
  const args = argvOptions()
  const reportDir = args['report-dir']!
  const directory = await lstat(reportDir)
  if (!isAbsolute(reportDir) || !directory.isDirectory())
    throw new Error('--report-dir must be an absolute real directory')
  const admission = await admissionOptions(args)
  const input = await readSb3(args.input!, admission)
  const baseline = args.baseline
    ? await readSb3(args.baseline, admission)
    : null
  const validated = validateProject(input.ir)
  const analyzed = analyzeStaticProject(input.ir)
  const delta = baseline
    ? {
        baselineSha256: baseline.sha256,
        ...computeProjectDelta(baseline.ir, input.ir),
      }
    : null
  const report = {
    schemaVersion: 1,
    kind: 'scratch-agent-inspection-v1',
    input: args.input,
    admission,
    sha256: input.sha256,
    byteLength: input.bytes.length,
    targetFingerprints: Object.fromEntries(
      targetEntityEvidenceSetV1(input.ir.json).map((entry) => [
        input.ir.json.targets[entry.targetIndex]!.name,
        entry.semanticFingerprintSha256,
      ])
    ),
    summary: summarizeProject(input.ir),
    scratchblocks: scratchblocks(input.ir),
    diagnosticCounts: {
      validate: validated.counts,
      static: countBySeverity(analyzed.diagnostics),
    },
    diagnostics: [
      ...validated.diagnostics.map((entry) => ({
        layer: 'validate',
        ...entry,
      })),
      ...analyzed.diagnostics.map((entry) => ({ layer: 'static', ...entry })),
    ],
    metrics: analyzed.metrics,
    delta,
  }
  const bytes = Buffer.from(`${JSON.stringify(report)}\n`)
  const path = join(
    reportDir,
    `${input.sha256.slice(0, 12)}-${randomUUID()}.json`
  )
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
  const control = JSON.stringify({
    schemaVersion: 1,
    kind: 'scratch-agent-inspection-control-v1',
    report: path,
    reportSha256: sha256(bytes),
    reportByteLength: bytes.length,
    sha256: input.sha256,
    diagnosticCounts: report.diagnosticCounts,
    scratchblocksLines: report.scratchblocks.totalLines,
    deltaSummary: delta?.summary ?? null,
  })
  if (Buffer.byteLength(control) > MAX_CONTROL_LINE_BYTES)
    throw new Error('inspection control line exceeds 16 KiB')
  process.stdout.write(`${control}\n`)
}

main().catch((error: unknown) =>
{
  console.error(
    JSON.stringify({
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    })
  )
  process.exitCode = 1
})
