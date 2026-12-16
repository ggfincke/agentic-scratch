// scripts/tools/setup.ts
// orchestrate documented toolkit installation (npm ci, uv sync, browser, build, doctor)

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_TOOLKIT_ROOT = resolve(import.meta.dirname, '../..')

export type SetupStepId =
  'npm-ci' | 'uv-sync' | 'playwright-browser' | 'authoritative-build' | 'doctor'

export interface SetupStepPlan
{
  readonly id: SetupStepId
  readonly title: string
  readonly command: string
  readonly args: readonly string[]
  readonly skipped: boolean
  readonly skipReason: string | null
}

export interface SetupStepResult
{
  readonly id: SetupStepId
  readonly title: string
  readonly command: string
  readonly args: readonly string[]
  readonly status: 'ok' | 'skipped' | 'failed' | 'dry-run'
  readonly exitCode: number | null
  readonly durationMs: number
  readonly reason: string | null
}

export interface SetupOptions
{
  readonly toolkitRoot?: string
  readonly dryRun?: boolean
  readonly json?: boolean
  readonly skipNpm?: boolean
  readonly skipUv?: boolean
  readonly skipBrowser?: boolean
  readonly skipBuild?: boolean
  readonly skipDoctor?: boolean
}

export interface SetupReport
{
  readonly ok: boolean
  readonly dryRun: boolean
  readonly toolkitRoot: string
  readonly steps: readonly SetupStepResult[]
  readonly error: string | null
}

function commandName(base: 'npm' | 'npx' | 'uv'): string
{
  if (process.platform === 'win32' && (base === 'npm' || base === 'npx'))
    return `${base}.cmd`
  return base
}

function commandAvailable(command: string, args: readonly string[]): boolean
{
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  return !result.error && result.status === 0
}

function expectedNodeMajor(toolkitRoot: string): number
{
  const nvmrcPath = join(toolkitRoot, '.nvmrc')
  if (!existsSync(nvmrcPath)) return 24
  const parsed = Number.parseInt(readFileSync(nvmrcPath, 'utf8').trim(), 10)
  return Number.isInteger(parsed) ? parsed : 24
}

export function planSetupSteps(options: SetupOptions = {}): SetupStepPlan[]
{
  const toolkitRoot = resolve(options.toolkitRoot ?? DEFAULT_TOOLKIT_ROOT)
  const hasPyproject = existsSync(join(toolkitRoot, 'pyproject.toml'))

  // a missing lock is an installation error, never a reason to update it
  const npm = commandName('npm')
  const npx = commandName('npx')
  const uv = commandName('uv')

  return [
    {
      id: 'npm-ci',
      title: 'Install pinned npm dependencies',
      command: npm,
      args: ['ci'],
      skipped: options.skipNpm === true,
      skipReason: options.skipNpm ? '--skip-npm' : null,
    },
    {
      id: 'uv-sync',
      title: 'Sync Python 3.14 virtualenv & scratch-agent client',
      command: uv,
      args: ['sync', '--locked'],
      skipped: options.skipUv === true || !hasPyproject,
      skipReason: options.skipUv
        ? '--skip-uv'
        : !hasPyproject
          ? 'pyproject.toml not present'
          : null,
    },
    {
      id: 'playwright-browser',
      title: 'Install Playwright Chromium browser binary',
      command: npx,
      args: ['playwright', 'install', 'chromium'],
      skipped: options.skipBrowser === true,
      skipReason: options.skipBrowser ? '--skip-browser' : null,
    },
    {
      id: 'authoritative-build',
      title: 'Run authoritative TypeScript & browser build + stamp',
      command: npm,
      args: ['run', 'build:authoritative'],
      skipped: options.skipBuild === true,
      skipReason: options.skipBuild ? '--skip-build' : null,
    },
    {
      id: 'doctor',
      title: 'Verify installation w/ toolkit doctor',
      command: process.execPath,
      args: ['--import', 'tsx', 'scripts/tools/doctor.ts'],
      skipped: options.skipDoctor === true,
      skipReason: options.skipDoctor ? '--skip-doctor' : null,
    },
  ]
}

function checkPrerequisites(
  toolkitRoot: string,
  steps: readonly SetupStepPlan[]
): string | null
{
  const targetMajor = expectedNodeMajor(toolkitRoot)
  const currentMajor = Number.parseInt(
    process.versions.node.split('.')[0] ?? '0',
    10
  )
  if (currentMajor !== targetMajor)
  {
    return (
      `Node.js ${process.version} found; Node ${String(targetMajor)} ` +
      '(pinned in .nvmrc) is required for setup.'
    )
  }

  const needsNpm = steps.some(
    (step) =>
      !step.skipped &&
      (step.id === 'npm-ci' ||
        step.id === 'playwright-browser' ||
        step.id === 'authoritative-build')
  )
  if (needsNpm && !commandAvailable(commandName('npm'), ['--version']))
    return 'npm executable not found on PATH.'

  const needsUv = steps.some((step) => !step.skipped && step.id === 'uv-sync')
  if (needsUv && !commandAvailable(commandName('uv'), ['--version']))
    return 'uv executable not found on PATH; install uv or pass --skip-uv.'

  return null
}

export function runSetup(options: SetupOptions = {}): SetupReport
{
  const toolkitRoot = resolve(options.toolkitRoot ?? DEFAULT_TOOLKIT_ROOT)
  const dryRun = options.dryRun === true
  const jsonMode = options.json === true
  const planned = planSetupSteps({ ...options, toolkitRoot })

  if (dryRun)
  {
    return {
      ok: true,
      dryRun: true,
      toolkitRoot,
      steps: planned.map((step) => ({
        id: step.id,
        title: step.title,
        command: step.command,
        args: step.args,
        status: step.skipped ? 'skipped' : 'dry-run',
        exitCode: null,
        durationMs: 0,
        reason: step.skipReason,
      })),
      error: null,
    }
  }

  const prereqError = checkPrerequisites(toolkitRoot, planned)
  if (prereqError !== null)
  {
    return {
      ok: false,
      dryRun: false,
      toolkitRoot,
      steps: [],
      error: prereqError,
    }
  }

  const results: SetupStepResult[] = []
  for (const step of planned)
  {
    if (step.skipped)
    {
      results.push({
        id: step.id,
        title: step.title,
        command: step.command,
        args: step.args,
        status: 'skipped',
        exitCode: null,
        durationMs: 0,
        reason: step.skipReason,
      })
      continue
    }

    if (!jsonMode)
    {
      process.stdout.write(
        `\n==> [${step.id}] ${step.title}\n    $ ${step.command} ${step.args.join(' ')}\n`
      )
    }

    const started = Date.now()
    const run = spawnSync(step.command, step.args, {
      cwd: toolkitRoot,
      stdio: jsonMode ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      encoding: 'utf8',
    })
    const durationMs = Date.now() - started

    if (run.error || run.status !== 0)
    {
      const reason = run.error
        ? run.error.message
        : `exited w/ status ${String(run.status)}`
      results.push({
        id: step.id,
        title: step.title,
        command: step.command,
        args: step.args,
        status: 'failed',
        exitCode: run.status,
        durationMs,
        reason,
      })
      return {
        ok: false,
        dryRun: false,
        toolkitRoot,
        steps: results,
        error: `step ${step.id} failed: ${reason}`,
      }
    }

    results.push({
      id: step.id,
      title: step.title,
      command: step.command,
      args: step.args,
      status: 'ok',
      exitCode: 0,
      durationMs,
      reason: null,
    })
  }

  return {
    ok: true,
    dryRun: false,
    toolkitRoot,
    steps: results,
    error: null,
  }
}

function usage(): string
{
  return [
    'usage: node [--import tsx] scripts/tools/setup.ts [options]',
    '',
    '  --dry-run        print planned setup steps without executing commands',
    '  --skip-npm       skip `npm ci`',
    '  --skip-uv        skip `uv sync`',
    '  --skip-browser   skip `npx playwright install chromium`',
    '  --skip-build     skip `npm run build:authoritative`',
    '  --skip-doctor    skip final `doctor.ts` verification',
    '  --json           emit structured JSON report on stdout',
    '  --root <dir>     override toolkit root directory',
    '  -h, --help       show this help message',
  ].join('\n')
}

function parseCliArgs(argv: readonly string[]): {
  options: SetupOptions
  help: boolean
}
{
  let dryRun = false
  let json = false
  let skipNpm = false
  let skipUv = false
  let skipBrowser = false
  let skipBuild = false
  let skipDoctor = false
  let toolkitRoot: string | undefined
  let help = false

  for (let i = 0; i < argv.length; i += 1)
  {
    const arg = argv[i]
    if (arg === '--dry-run') dryRun = true
    else if (arg === '--json') json = true
    else if (arg === '--skip-npm') skipNpm = true
    else if (arg === '--skip-uv') skipUv = true
    else if (arg === '--skip-browser') skipBrowser = true
    else if (arg === '--skip-build') skipBuild = true
    else if (arg === '--skip-doctor') skipDoctor = true
    else if (arg === '-h' || arg === '--help') help = true
    else if (arg === '--root')
    {
      const next = argv[i + 1]
      if (!next || next.startsWith('-'))
        throw new Error('missing value for --root')
      toolkitRoot = next
      i += 1
    }
    else
    {
      throw new Error(`unknown option: ${arg ?? ''}`)
    }
  }

  return {
    help,
    options: {
      toolkitRoot,
      dryRun,
      json,
      skipNpm,
      skipUv,
      skipBrowser,
      skipBuild,
      skipDoctor,
    },
  }
}

function formatSetupReport(report: SetupReport): string
{
  const lines: string[] = []
  const header = report.dryRun
    ? 'agentic-scratch setup (dry-run)'
    : report.ok
      ? 'agentic-scratch setup: OK'
      : 'agentic-scratch setup: FAILED'
  lines.push(header)
  lines.push(`  root: ${report.toolkitRoot}`)
  for (const step of report.steps)
  {
    const cmd = `${step.command} ${step.args.join(' ')}`
    const note = step.reason ? ` (${step.reason})` : ''
    lines.push(
      `  [${step.status.toUpperCase().padEnd(7)}] ${step.id}: ${cmd}${note}`
    )
  }
  if (report.error !== null) lines.push(`  error: ${report.error}`)
  return `${lines.join('\n')}\n`
}

function runCli(argv: readonly string[]): number
{
  let parsed: { options: SetupOptions; help: boolean }
  try
  {
    parsed = parseCliArgs(argv)
  }
  catch (err)
  {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n${usage()}\n`
    )
    return 2
  }

  if (parsed.help)
  {
    process.stdout.write(`${usage()}\n`)
    return 0
  }

  const report = runSetup(parsed.options)
  if (parsed.options.json)
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else if (report.dryRun || !report.ok)
    process.stdout.write(formatSetupReport(report))
  else process.stdout.write(`\n${formatSetupReport(report)}`)

  return report.ok ? 0 : 1
}

function isDirectExecution(): boolean
{
  const entry = process.argv[1]
  if (!entry) return false
  return resolve(entry) === fileURLToPath(import.meta.url)
}

if (isDirectExecution())
{
  process.exitCode = runCli(process.argv.slice(2))
}
