// scripts/semantic-edit/replay.ts
// replay retained edit sessions w/ zero agent executions

import { replaySemanticEditRunV1 } from '@scratch-agent/edit'
import {
  RESOURCE_PROFILE_NAMES_V1,
  resourceProfileV1,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'

interface CliOptions
{
  runRoot: string
  outRoot?: string
  // the operator's grant for the recorded run; a run root never supplies one
  resourceProfile?: ResourceProfileNameV1
}

const FLAGS = ['--run', '--out', '--resource-profile'] as const

const USAGE = `usage: npm run semantic-edit-replay -- --run <edit-run-dir> [--out <report-dir>] [--resource-profile <${RESOURCE_PROFILE_NAMES_V1.join('|')}>]`

function fail(message: string): never
{
  throw new Error(`${message}\n${USAGE}`)
}

function resourceProfile(value: string): ResourceProfileNameV1
{
  try
  {
    return resourceProfileV1(value as ResourceProfileNameV1).name
  }
  catch
  {
    return fail(
      `--resource-profile must be one of ${RESOURCE_PROFILE_NAMES_V1.join(', ')}`
    )
  }
}

function parseArgs(argv: string[]): CliOptions
{
  const values = new Map<(typeof FLAGS)[number], string>()
  for (let index = 0; index < argv.length; index++)
  {
    const flag = FLAGS.find((candidate) => candidate === argv[index])
    if (flag === undefined) fail(`unknown argument: ${argv[index]}`)
    const value = argv[++index]
    if (!value || value.startsWith('--'))
      fail(`${flag} requires a non-empty value`)
    if (values.has(flag)) fail(`${flag} may be supplied only once`)
    values.set(flag, value)
  }
  const runRoot = values.get('--run')
  if (!runRoot) fail('--run is required')
  const outRoot = values.get('--out')
  const profile = values.get('--resource-profile')
  return {
    runRoot,
    ...(outRoot ? { outRoot } : {}),
    ...(profile ? { resourceProfile: resourceProfile(profile) } : {}),
  }
}

async function main(): Promise<void>
{
  const options = parseArgs(process.argv.slice(2))
  const { report, outRoot } = await replaySemanticEditRunV1(options)
  const acceptance = report.acceptance
  process.stdout.write(
    [
      `${acceptance.passed ? 'PASSED' : 'FAILED'} SEMANTIC EDIT REPLAY`,
      `source run: ${report.sourceRunId}`,
      `resource profile: ${options.resourceProfile ?? 'standard'}`,
      `run root: ${report.runRoot}`,
      `exact matches: ${acceptance.exactMatches}/${acceptance.total}`,
      `agent invocations: ${acceptance.agentExecutions}`,
      `store write attempts: ${acceptance.storeWriteAttempts}`,
      `reconstructed external observations: ${acceptance.reconstructedExternalObservations}`,
      ...report.sessions.map(
        (session) =>
          `session ${session.sessionId}: ${session.matched ? 'exact' : 'FAILED'} ${session.state} revisions=${session.revisions} certificates=${session.certificates} exports=${session.exports} published=${session.publishedSha256 ?? 'none'} report=${session.reportComplete ? 'complete' : 'INCOMPLETE'}`
      ),
      ...report.sessions.flatMap((session) =>
        session.failures.map((failure) => `  ${session.sessionKey}: ${failure}`)
      ),
      ...(outRoot ? [`reports: ${outRoot}`] : []),
    ].join('\n') + '\n'
  )
  if (!acceptance.passed) process.exitCode = 1
}

main().catch((error: unknown) =>
{
  const message = error instanceof Error ? error.message : 'unknown error'
  process.stderr.write(`semantic-edit-replay: ${message}\n`)
  process.exitCode = 1
})
