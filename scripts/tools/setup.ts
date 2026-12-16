// scripts/tools/setup.ts
// orchestrate documented toolkit installation (npm ci, uv sync, browser, build, doctor)

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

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
  readonly stderrTail: string | null
  readonly stdoutTail: string | null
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

const MAX_CAPTURE_BYTES = 16_384
const MAX_DIAGNOSTIC_LINES = 20
const MAX_DIAGNOSTIC_CHARS = 1_600
const MAX_REASON_DETAIL_CHARS = 240

interface BoundedTailCollector
{
  push(chunk: Buffer): void
  read(): string
  readonly truncated: boolean
}

interface StepCommandOutcome
{
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly error: Error | null
  readonly stderrTail: string | null
  readonly stdoutTail: string | null
}

function stripAnsiAndControlChars(input: string): string
{
  return stripVTControlCharacters(input)
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])\p{Cc}/gu, '')
}

function sanitizeSingleLine(input: string, maxChars: number): string
{
  const collapsed = stripAnsiAndControlChars(input).replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 3))}...`
}

function createBoundedTail(maxBytes: number): BoundedTailCollector
{
  let buffer: Buffer = Buffer.alloc(0)
  let truncated = false

  return {
    get truncated(): boolean
    {
      return truncated
    },
    push(chunk: Buffer): void
    {
      if (chunk.byteLength === 0) return
      if (chunk.byteLength >= maxBytes)
      {
        buffer = Buffer.from(chunk.subarray(chunk.byteLength - maxBytes))
        truncated = true
        return
      }
      const combined =
        buffer.byteLength === 0
          ? Buffer.from(chunk)
          : Buffer.concat([buffer, chunk])
      if (combined.byteLength > maxBytes)
      {
        buffer = Buffer.from(combined.subarray(combined.byteLength - maxBytes))
        truncated = true
      }
      else
      {
        buffer = combined
      }
    },
    read(): string
    {
      if (buffer.byteLength === 0) return ''
      let start = 0
      // skip leading UTF-8 continuation bytes after a mid-codepoint byte cut
      while (
        start < buffer.byteLength &&
        start < 3 &&
        (buffer[start]! & 0xc0) === 0x80
      )
      {
        start += 1
      }
      return buffer.subarray(start).toString('utf8')
    },
  }
}

function formatBoundedDiagnostic(
  raw: string,
  byteTruncated: boolean
): string | null
{
  const cleaned = stripAnsiAndControlChars(raw)
  const lines = cleaned
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  if (lines.length === 0) return null

  let wasTruncated = byteTruncated
  const kept =
    lines.length > MAX_DIAGNOSTIC_LINES
      ? ((wasTruncated = true),
        lines.slice(lines.length - MAX_DIAGNOSTIC_LINES))
      : lines
  let body = kept.join('\n')
  const marker = '...[truncated]\n'
  if (body.length > MAX_DIAGNOSTIC_CHARS)
  {
    wasTruncated = true
    const keepLen = Math.max(0, MAX_DIAGNOSTIC_CHARS - marker.length)
    body = body.slice(body.length - keepLen)
  }
  if (!wasTruncated) return body
  const keepLen = Math.max(0, MAX_DIAGNOSTIC_CHARS - marker.length)
  if (body.length > keepLen) body = body.slice(body.length - keepLen)
  return `${marker}${body}`
}

function reasonExcerpt(diagnostic: string | null): string | null
{
  if (diagnostic === null) return null
  const lines = diagnostic
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== '...[truncated]')
  if (lines.length === 0) return null
  const last = sanitizeSingleLine(
    lines[lines.length - 1]!,
    MAX_REASON_DETAIL_CHARS
  )
  if (lines.length === 1 || last.length >= MAX_REASON_DETAIL_CHARS - 16)
    return last
  const prevBudget = MAX_REASON_DETAIL_CHARS - last.length - 3
  const prev = sanitizeSingleLine(lines[lines.length - 2]!, prevBudget)
  return prev.length > 0 ? `${prev} | ${last}` : last
}

function runStepCommand(
  step: SetupStepPlan,
  toolkitRoot: string,
  jsonMode: boolean
): Promise<StepCommandOutcome>
{
  return new Promise((resolveOutcome) =>
  {
    let settled = false
    const stdoutCollector = jsonMode
      ? createBoundedTail(MAX_CAPTURE_BYTES)
      : null
    const stderrCollector = jsonMode
      ? createBoundedTail(MAX_CAPTURE_BYTES)
      : null

    let child: ReturnType<typeof spawn>
    try
    {
      child = spawn(step.command, [...step.args], {
        cwd: toolkitRoot,
        stdio: jsonMode ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      })
    }
    catch (err)
    {
      resolveOutcome({
        exitCode: null,
        signal: null,
        error: err instanceof Error ? err : new Error(String(err)),
        stderrTail: null,
        stdoutTail: null,
      })
      return
    }

    if (stdoutCollector && child.stdout)
    {
      child.stdout.on('data', (chunk: Buffer | string) =>
      {
        stdoutCollector.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
        )
      })
      child.stdout.on('error', () =>
      {})
    }
    if (stderrCollector && child.stderr)
    {
      child.stderr.on('data', (chunk: Buffer | string) =>
      {
        stderrCollector.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
        )
      })
      child.stderr.on('error', () =>
      {})
    }

    const finish = (outcome: StepCommandOutcome): void =>
    {
      if (settled) return
      settled = true
      resolveOutcome(outcome)
    }

    child.on('error', (err) =>
    {
      finish({
        exitCode: null,
        signal: null,
        error: err,
        stderrTail: stderrCollector
          ? formatBoundedDiagnostic(
              stderrCollector.read(),
              stderrCollector.truncated
            )
          : null,
        stdoutTail: stdoutCollector
          ? formatBoundedDiagnostic(
              stdoutCollector.read(),
              stdoutCollector.truncated
            )
          : null,
      })
    })

    child.on('close', (code, signal) =>
    {
      const failed = code !== 0 || signal !== null
      finish({
        exitCode: code,
        signal,
        error: null,
        stderrTail:
          failed && stderrCollector
            ? formatBoundedDiagnostic(
                stderrCollector.read(),
                stderrCollector.truncated
              )
            : null,
        stdoutTail:
          failed && stdoutCollector
            ? formatBoundedDiagnostic(
                stdoutCollector.read(),
                stdoutCollector.truncated
              )
            : null,
      })
    })
  })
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
        step.id === 'authoritative-build' ||
        step.id === 'doctor')
  )
  if (needsNpm && !commandAvailable(commandName('npm'), ['--version']))
  {
    return (
      `npm executable not found on PATH. Install Node.js ${String(targetMajor)} ` +
      'with npm before running setup.'
    )
  }

  const needsNpx = steps.some(
    (step) => !step.skipped && step.id === 'playwright-browser'
  )
  if (needsNpx && !commandAvailable(commandName('npx'), ['--version']))
  {
    return (
      `npx executable not found on PATH. Install Node.js ${String(targetMajor)} ` +
      'with npm/npx, or pass --skip-browser when Playwright Chromium is already installed.'
    )
  }

  const needsUv = steps.some((step) => !step.skipped && step.id === 'uv-sync')
  const needsDoctor = steps.some(
    (step) => !step.skipped && step.id === 'doctor'
  )
  if (
    (needsUv || needsDoctor) &&
    !commandAvailable(commandName('uv'), ['--version'])
  )
  {
    if (needsUv)
    {
      return (
        'uv executable not found on PATH. Install uv (required for Python 3.14 ' +
        'and doctor verification). Use --skip-uv only when .venv is already ' +
        'synced on a provisioned host, or pass both --skip-uv and --skip-doctor ' +
        'for a partial Node-only install.'
      )
    }
    return (
      'uv executable not found on PATH; --skip-uv skips synchronization on an ' +
      'already provisioned host, but final doctor verification still requires ' +
      'uv and Python 3.14. Install uv, or also pass --skip-doctor for a ' +
      'partial Node-only install.'
    )
  }

  return null
}

export async function runSetup(
  options: SetupOptions = {}
): Promise<SetupReport>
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
        stderrTail: null,
        stdoutTail: null,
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
        stderrTail: null,
        stdoutTail: null,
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
    const run = await runStepCommand(step, toolkitRoot, jsonMode)
    const durationMs = Date.now() - started

    if (run.error || run.signal !== null || run.exitCode !== 0)
    {
      const baseReason = run.error
        ? sanitizeSingleLine(run.error.message, MAX_REASON_DETAIL_CHARS)
        : run.signal !== null
          ? `terminated by signal ${run.signal}`
          : `exited w/ status ${String(run.exitCode)}`
      const excerpt = reasonExcerpt(run.stderrTail ?? run.stdoutTail)
      const reason = excerpt !== null ? `${baseReason}: ${excerpt}` : baseReason
      results.push({
        id: step.id,
        title: step.title,
        command: step.command,
        args: step.args,
        status: 'failed',
        exitCode: run.exitCode,
        durationMs,
        reason,
        stderrTail: run.stderrTail,
        stdoutTail: run.stdoutTail,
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
      stderrTail: null,
      stdoutTail: null,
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
    'usage: node [--experimental-strip-types | --import tsx] scripts/tools/setup.ts [options]',
    '',
    '  --dry-run        print planned setup steps without executing commands',
    '  --skip-npm       skip `npm ci` (when node_modules is already synced)',
    '  --skip-uv        skip `uv sync --locked` (when .venv is ready; pair w/ --skip-doctor for partial Node-only install)',
    '  --skip-browser   skip `npx playwright install chromium` (when browser is already installed)',
    '  --skip-build     skip `npm run build:authoritative` (when build stamp is already fresh)',
    '  --skip-doctor    skip final `doctor.ts` verification (allows partial installs)',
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

async function runCli(argv: readonly string[]): Promise<number>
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

  const report = await runSetup(parsed.options)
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
  runCli(process.argv.slice(2))
    .then((code) =>
    {
      process.exitCode = code
    })
    .catch((err: unknown) =>
    {
      const message = sanitizeSingleLine(
        err instanceof Error ? err.message : String(err),
        MAX_REASON_DETAIL_CHARS
      )
      if (process.argv.includes('--json'))
      {
        const report: SetupReport = {
          ok: false,
          dryRun: false,
          toolkitRoot: DEFAULT_TOOLKIT_ROOT,
          steps: [],
          error: message,
        }
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      }
      else
      {
        process.stderr.write(`${message}\n`)
      }
      process.exitCode = 1
    })
}
