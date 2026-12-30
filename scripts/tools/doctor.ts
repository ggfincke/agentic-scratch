// scripts/tools/doctor.ts
// verify toolkit toolchain, build stamp, extensions, & capabilities; stamp builds

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statfsSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

import {
  type AuthoritativeBuildStamp,
  type BuildStampVerification,
  computeToolkitIdentity,
  DEFAULT_TOOLKIT_ROOT,
  REQUIRED_BROWSER_BUNDLES,
  type ToolkitIdentity,
  verifyAuthoritativeBuildStamp,
  verifyLockfileMatchesInstalled,
  writeAuthoritativeBuildStamp,
} from './toolkit-identity.js'

export const DOCTOR_REPORT_SCHEMA_VERSION = 1 as const

export type DoctorCheckStatus = 'ok' | 'warn' | 'fail'

export interface DoctorCheck
{
  readonly id: string
  readonly name: string
  readonly required: boolean
  readonly status: DoctorCheckStatus
  readonly summary: string
  readonly remediation: string | null
  readonly details: Readonly<Record<string, unknown>>
}

export interface ToolkitCapabilities
{
  readonly authoritativeBuild: boolean
  readonly tsCompilerAndPacker: boolean
  readonly vmLane: boolean
  readonly browserLane: boolean
  readonly turbowarpExtensions: boolean
  readonly writableAuthoring: boolean
  readonly pythonAuthoring: boolean
  readonly nativePcmAudioDecode: boolean
  readonly ffmpegAudioDecode: boolean
  readonly flacAudioEncode: boolean
}

export interface DoctorReport
{
  readonly schemaVersion: typeof DOCTOR_REPORT_SCHEMA_VERSION
  readonly checkedAt: string
  readonly toolkitRoot: string
  readonly ok: boolean
  readonly strictOk: boolean
  readonly summary: {
    readonly total: number
    readonly ok: number
    readonly warn: number
    readonly fail: number
  }
  readonly identity: {
    readonly schemaVersion: ToolkitIdentity['schemaVersion']
    readonly identitySha256: string
    readonly revision: ToolkitIdentity['revision']
    readonly buildConfigSha256: string
    readonly sourceSha256: string
    readonly distJsSha256: string | null
    readonly distDeclarationsSha256: string | null
    readonly distSha256: string | null
    readonly dependenciesDigest: string
    readonly workspacePackages: readonly string[]
  }
  readonly buildStamp: {
    readonly status: BuildStampVerification['status']
    readonly valid: boolean
    readonly stampPath: string
    readonly stampedAt: string | null
    readonly reasons: readonly string[]
  }
  readonly capabilities: ToolkitCapabilities
  readonly checks: readonly DoctorCheck[]
}

export interface StampCommandResult
{
  readonly ok: boolean
  readonly stampPath: string
  readonly stamp: AuthoritativeBuildStamp | null
  readonly error: string | null
}

interface CommandProbe
{
  readonly found: boolean
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error: string | null
}

interface ExtensionSourceEntry
{
  id?: unknown
  url?: unknown
  path?: unknown
  bytes?: unknown
  sha256?: unknown
  upstreamPath?: unknown
  upstreamSha256?: unknown
}

interface AllowlistEntry
{
  readonly id: string
  readonly url: string
  readonly scriptSha256: string
}

const LINUX_LOCAL_FS_TYPES: readonly number[] = [
  0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x858458f6, 0x794c7630,
  0xca451a4e, 0xf2f52010,
]

const BROWSER_PROBE_TIMEOUT_MS = 15_000
const BROWSER_CLOSE_TIMEOUT_MS = 5_000
const MAX_ERROR_MESSAGE_CHARS = 400
const RENDERED_BROWSER_GL_ARGS: readonly string[] = Object.freeze([
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
])

interface PlaywrightBrowserLike
{
  version?: () => string
  close: () => Promise<void>
}

interface PlaywrightChromiumLike
{
  executablePath?: () => string
  launch?: (options: {
    headless: boolean
    timeout: number
    args: string[]
  }) => Promise<PlaywrightBrowserLike>
}

function stripAnsiAndControlChars(input: string): string
{
  return stripVTControlCharacters(input)
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])\p{Cc}/gu, '')
}

function sanitizeBoundedError(
  input: string,
  maxChars: number = MAX_ERROR_MESSAGE_CHARS
): string
{
  const collapsed = stripAnsiAndControlChars(input).replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(0, maxChars - 3))}...`
}

function sanitizePlaywrightError(input: string): string
{
  const cleaned = stripAnsiAndControlChars(input)
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[╔╚║═─┌└│]+/u.test(line))
  const joined = lines.length > 0 ? lines.join(' | ') : cleaned
  return sanitizeBoundedError(joined)
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T>
{
  let timer: NodeJS.Timeout | undefined
  try
  {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) =>
      {
        timer = setTimeout(() =>
        {
          reject(new Error(`${label} timed out after ${String(timeoutMs)}ms`))
        }, timeoutMs)
        timer.unref()
      }),
    ])
  }
  finally
  {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function probeCommand(
  command: string,
  args: readonly string[],
  cwd?: string
): CommandProbe
{
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error)
  {
    const err = result.error as NodeJS.ErrnoException
    return {
      found: err.code !== 'ENOENT',
      status: result.status,
      stdout: (result.stdout ?? '').trim(),
      stderr: (result.stderr ?? '').trim(),
      error: sanitizeBoundedError(err.message),
    }
  }
  return {
    found: true,
    status: result.status,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
    error: null,
  }
}

function firstLine(text: string): string
{
  return text.split(/\r?\n/u)[0]?.trim() ?? ''
}

function parseNodeVersion(version: string): {
  major: number
  minor: number
  patch: number
}
{
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version)
  if (!match) return { major: 0, minor: 0, patch: 0 }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

function checkNode(toolkitRoot: string): DoctorCheck
{
  const nvmrcPath = join(toolkitRoot, '.nvmrc')
  const nvmrc = existsSync(nvmrcPath)
    ? readFileSync(nvmrcPath, 'utf8').trim()
    : null
  const parsedNvmrc = nvmrc !== null ? Number.parseInt(nvmrc, 10) : Number.NaN
  const expectedMajor = Number.isInteger(parsedNvmrc) ? parsedNvmrc : 24
  const parsed = parseNodeVersion(process.version)
  // jsdom 31 needs 24.15 or later
  const ok =
    parsed.major === expectedMajor &&
    (expectedMajor !== 24 || parsed.minor >= 15)
  return {
    id: 'node',
    name: `Node.js ${String(expectedMajor)}`,
    required: true,
    status: ok ? 'ok' : 'fail',
    summary: ok
      ? `Node.js ${process.version} (ABI ${process.versions.modules})`
      : `Node.js ${process.version} found; Node ${String(expectedMajor)}${expectedMajor === 24 ? ' (24.15 or later)' : ''} is required`,
    remediation: ok
      ? null
      : `Switch to Node ${String(expectedMajor)} (pinned in .nvmrc) before running setup or builds.`,
    details: {
      version: process.version,
      major: parsed.major,
      minor: parsed.minor,
      patch: parsed.patch,
      expectedMajor,
      nvmrc,
      abi: process.versions.modules,
      executablePath: process.execPath,
      platform: process.platform,
      arch: process.arch,
    },
  }
}

function checkNpm(toolkitRoot: string, identity: ToolkitIdentity): DoctorCheck
{
  const probe = probeCommand('npm', ['--version'], toolkitRoot)
  const version =
    probe.status === 0 && probe.stdout !== '' ? firstLine(probe.stdout) : null
  const lockSync = verifyLockfileMatchesInstalled(toolkitRoot, identity)
  const ok = version !== null && lockSync.ok

  const problems: string[] = []
  if (version === null) problems.push(probe.error ?? 'npm executable not found')
  if (lockSync.missingRequired.length > 0)
    problems.push(`missing packages: ${lockSync.missingRequired.join(', ')}`)
  if (lockSync.mismatches.length > 0)
  {
    const preview = lockSync.mismatches
      .slice(0, 5)
      .map(
        (entry) =>
          `${entry.name} (${entry.installed ?? 'missing'} != ${entry.expected})`
      )
      .join(', ')
    problems.push(`lockfile drift: ${preview}`)
  }

  const npmRemediation = ok
    ? null
    : version === null
      ? 'Install Node.js with npm on PATH, then run `npm ci` in the toolkit repository.'
      : !lockSync.lockfilePresent
        ? 'Restore `package-lock.json` and run `npm ci` in the toolkit repository.'
        : 'Run `npm ci` in the toolkit repository.'

  return {
    id: 'npm',
    name: 'npm & dependencies',
    required: true,
    status: ok ? 'ok' : 'fail',
    summary: ok ? `npm ${version} w/ synced node_modules` : problems.join('; '),
    remediation: npmRemediation,
    details: {
      version,
      lockfilePresent: lockSync.lockfilePresent,
      missingRequired: lockSync.missingRequired,
      versionMismatches: lockSync.mismatches,
    },
  }
}

function parsePythonMinor(versionOutput: string): {
  version: string | null
  major: number
  minor: number
}
{
  const match = /Python\s+(\d+)\.(\d+)\.(\d+)/u.exec(versionOutput)
  if (!match) return { version: null, major: 0, minor: 0 }
  return {
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number(match[1]),
    minor: Number(match[2]),
  }
}

function checkUvPython(toolkitRoot: string): {
  check: DoctorCheck
  pythonAuthoringReady: boolean
}
{
  const uvProbe = probeCommand('uv', ['--version'], toolkitRoot)
  const uvVersion =
    uvProbe.status === 0 && uvProbe.stdout !== ''
      ? firstLine(uvProbe.stdout)
      : null

  const pyVersionFile = join(toolkitRoot, '.python-version')
  const pinnedPython = existsSync(pyVersionFile)
    ? readFileSync(pyVersionFile, 'utf8').trim()
    : '3.14'

  let pythonPath: string | null = null
  let pythonVersion: string | null = null
  let pythonIs314 = false

  if (uvVersion !== null)
  {
    const findProbe = probeCommand(
      'uv',
      ['python', 'find', '--no-python-downloads', '3.14'],
      toolkitRoot
    )
    if (findProbe.status === 0 && findProbe.stdout !== '')
    {
      pythonPath = firstLine(findProbe.stdout)
      const verProbe = probeCommand(
        pythonPath,
        ['-B', '--version'],
        toolkitRoot
      )
      const parsed = parsePythonMinor(
        verProbe.stdout !== '' ? verProbe.stdout : verProbe.stderr
      )
      pythonVersion = parsed.version
      pythonIs314 = parsed.major === 3 && parsed.minor === 14
    }
    else
    {
      const runProbe = probeCommand(
        'uv',
        [
          'run',
          '--no-project',
          '--offline',
          '--no-python-downloads',
          '--python',
          '3.14',
          'python',
          '-B',
          '--version',
        ],
        toolkitRoot
      )
      const parsed = parsePythonMinor(
        runProbe.stdout !== '' ? runProbe.stdout : runProbe.stderr
      )
      pythonVersion = parsed.version
      pythonIs314 = parsed.major === 3 && parsed.minor === 14
    }
  }

  const pyprojectPresent = existsSync(join(toolkitRoot, 'pyproject.toml'))
  const venvPythonPath =
    process.platform === 'win32'
      ? join(toolkitRoot, '.venv', 'Scripts', 'python.exe')
      : join(toolkitRoot, '.venv', 'bin', 'python')
  let venvPythonVersion: string | null = null
  let venvIs314 = false
  let scratchAgentVersion: string | null = null
  let scratchAgentSpecFound = false

  if (pyprojectPresent && existsSync(venvPythonPath))
  {
    const venvVerProbe = probeCommand(
      venvPythonPath,
      ['-B', '--version'],
      toolkitRoot
    )
    const parsedVenv = parsePythonMinor(
      venvVerProbe.stdout !== '' ? venvVerProbe.stdout : venvVerProbe.stderr
    )
    venvPythonVersion = parsedVenv.version
    venvIs314 = parsedVenv.major === 3 && parsedVenv.minor === 14

    const metaProbe = probeCommand(
      venvPythonPath,
      [
        '-B',
        '-c',
        'import importlib.metadata, importlib.util, json; ' +
          'v = importlib.metadata.version("scratch-agent"); ' +
          'spec = importlib.util.find_spec("scratch_agent"); ' +
          'print(json.dumps({"version": v, "spec": spec.origin if spec else None}))',
      ],
      toolkitRoot
    )
    if (metaProbe.status === 0 && metaProbe.stdout !== '')
    {
      try
      {
        const parsed = JSON.parse(firstLine(metaProbe.stdout)) as {
          version?: unknown
          spec?: unknown
        }
        if (typeof parsed.version === 'string')
          scratchAgentVersion = parsed.version
        scratchAgentSpecFound =
          parsed.spec ===
          join(toolkitRoot, 'python', 'scratch_agent', '__init__.py')
      }
      catch
      {
        scratchAgentVersion = null
      }
    }
  }

  const problems: string[] = []
  if (uvVersion === null) problems.push('uv executable not found')
  if (!pythonIs314)
    problems.push(
      `Python 3.14 not available via uv${pythonVersion ? ` (found ${pythonVersion})` : ''}`
    )
  if (pyprojectPresent)
  {
    if (!existsSync(venvPythonPath))
      problems.push('.venv not synced for pyproject.toml')
    else if (!venvIs314)
      problems.push(
        `.venv uses Python ${venvPythonVersion ?? 'unknown'}, expected 3.14`
      )
    else if (scratchAgentVersion === null || !scratchAgentSpecFound)
      problems.push('scratch-agent editable package not installed in .venv')
  }

  const ok = problems.length === 0
  const pythonAuthoringReady =
    ok && (!pyprojectPresent || scratchAgentVersion !== null)
  const syncCmd = 'uv sync --locked'

  const uvRemediation = ok
    ? null
    : uvVersion === null
      ? pyprojectPresent
        ? `Install uv and Python 3.14, then run \`${syncCmd}\`.`
        : 'Install uv and Python 3.14 (`uv python install 3.14`).'
      : !pythonIs314
        ? pyprojectPresent
          ? `Install Python 3.14 (\`uv python install 3.14\`) and run \`${syncCmd}\`.`
          : 'Install Python 3.14 (`uv python install 3.14`).'
        : `Run \`${syncCmd}\` to sync the Python 3.14 \`.venv\` and editable \`scratch-agent\` package.`

  return {
    pythonAuthoringReady,
    check: {
      id: 'uv-python',
      name: 'uv & Python 3.14',
      required: true,
      status: ok ? 'ok' : 'fail',
      summary: ok
        ? `${uvVersion}, Python ${pythonVersion}${scratchAgentVersion ? `, scratch-agent ${scratchAgentVersion} (.venv)` : ''}`
        : problems.join('; '),
      remediation: uvRemediation,
      details: {
        uvVersion,
        pinnedPython,
        pythonPath,
        pythonVersion,
        pyprojectPresent,
        venvPythonPath: pyprojectPresent ? venvPythonPath : null,
        venvPythonVersion,
        scratchAgentVersion,
        scratchAgentSpecFound,
      },
    },
  }
}

function checkBuildStamp(verification: BuildStampVerification): DoctorCheck
{
  const ok = verification.valid
  const remediation = ok
    ? null
    : verification.current.revision.status === 'error'
      ? 'Fix the Git repository inspection error, then run `npm run build:authoritative` to rebuild & stamp the toolkit.'
      : 'Run `npm run build:authoritative` to rebuild & stamp the toolkit.'
  return {
    id: 'build-stamp',
    name: 'Authoritative build stamp',
    required: true,
    status: ok ? 'ok' : 'fail',
    summary: ok
      ? `valid stamp (${verification.current.identitySha256.slice(0, 12)}, stamped ${verification.stamp?.stampedAt ?? 'unknown'})`
      : `${verification.status}: ${verification.reasons.join('; ')}`,
    remediation,
    details: {
      status: verification.status,
      stampPath: verification.stampPath,
      stampedAt: verification.stamp?.stampedAt ?? null,
      identitySha256: verification.current.identitySha256,
      stampedIdentitySha256: verification.stamp?.identitySha256 ?? null,
      reasons: verification.reasons,
      missingDistOutputs: verification.current.missingDistOutputs,
    },
  }
}

async function checkPlaywrightBrowser(
  toolkitRoot: string,
  identity: ToolkitIdentity
): Promise<{
  check: DoctorCheck
  browserReady: boolean
}>
{
  const missingBundles = REQUIRED_BROWSER_BUNDLES.filter((relPath) =>
    identity.missingDistOutputs.includes(relPath)
  )
  const playwrightVersion = identity.dependencies.required.playwright ?? null
  let executablePath: string | null = null
  let executableExists = false
  let executableRunnable = false
  let executableIdentity: string | null = null
  let headlessLaunchReady = false
  let browserVersion: string | null = null
  let launchDurationMs: number | null = null
  let launchError: string | null = null
  let loadError: string | null = null
  let chromium: PlaywrightChromiumLike | null = null

  try
  {
    const req = createRequire(join(toolkitRoot, 'package.json'))
    const pw = req('playwright') as { chromium?: PlaywrightChromiumLike }
    if (typeof pw.chromium?.launch !== 'function')
      throw new Error('playwright chromium.launch is unavailable')
    chromium = pw.chromium

    if (typeof pw.chromium.executablePath === 'function')
    {
      executablePath = pw.chromium.executablePath()
      executableExists = existsSync(executablePath)
      if (executableExists)
      {
        if (process.platform === 'win32')
        {
          executableRunnable = true
        }
        else
        {
          try
          {
            accessSync(executablePath, constants.X_OK)
            executableRunnable = true
          }
          catch
          {
            executableRunnable = false
          }
        }
        const match = executablePath
          .split(/[\\/]/u)
          .find((segment) =>
            /^chromium(?:_headless_shell)?-\d+$/u.test(segment)
          )
        executableIdentity = match ?? 'chromium-bundled'
      }
    }
  }
  catch (err)
  {
    loadError = sanitizeBoundedError(
      err instanceof Error ? err.message : String(err)
    )
  }

  // probe actual headless launch + close w/ rendered lane GL args under timeout
  if (loadError === null && chromium?.launch)
  {
    const started = Date.now()
    let browser: PlaywrightBrowserLike | null = null
    let outerTimedOut = false
    const launchPromise = chromium.launch({
      headless: true,
      timeout: BROWSER_PROBE_TIMEOUT_MS,
      args: [...RENDERED_BROWSER_GL_ARGS],
    })
    void launchPromise.then(
      (lateBrowser) =>
      {
        if (outerTimedOut) void lateBrowser.close().catch(() =>
        {})
      },
      () =>
      {}
    )
    try
    {
      browser = await withTimeout(
        launchPromise,
        BROWSER_PROBE_TIMEOUT_MS + 2_000,
        'Playwright headless Chromium launch'
      )
      browserVersion =
        typeof browser.version === 'function' ? browser.version() : null
      await withTimeout(
        browser.close(),
        BROWSER_CLOSE_TIMEOUT_MS,
        'Playwright headless Chromium close'
      )
      browser = null
      headlessLaunchReady = true
    }
    catch (err)
    {
      outerTimedOut = true
      launchError = sanitizePlaywrightError(
        err instanceof Error ? err.message : String(err)
      )
      if (browser !== null)
      {
        try
        {
          await withTimeout(
            browser.close(),
            BROWSER_CLOSE_TIMEOUT_MS,
            'Playwright headless Chromium close'
          )
        }
        catch
        {
          // preserve the primary launch/close diagnostic
        }
      }
    }
    finally
    {
      launchDurationMs = Date.now() - started
    }
  }

  const browserIdentity =
    executableIdentity ??
    (headlessLaunchReady ? 'chromium-headless-shell' : null)

  const problems: string[] = []
  if (loadError !== null) problems.push(`playwright load failed: ${loadError}`)
  else if (!headlessLaunchReady)
    problems.push(
      `Playwright headless Chromium launch failed: ${launchError ?? 'unknown error'}`
    )
  if (missingBundles.length > 0)
    problems.push(`missing browser bundles: ${missingBundles.join(', ')}`)

  const ok = problems.length === 0
  const remediation = ok
    ? null
    : loadError !== null
      ? 'Run `npm ci` to install Playwright, then `npx playwright install chromium`.'
      : !headlessLaunchReady && missingBundles.length > 0
        ? 'Run `npx playwright install chromium` (and `npx playwright install-deps chromium` on Linux if needed), then `npm run build:authoritative`.'
        : !headlessLaunchReady
          ? 'Run `npx playwright install chromium` (and `npx playwright install-deps chromium` on Linux if needed).'
          : 'Run `npm run build:authoritative` to build browser bundles.'

  const versionNote = browserVersion ? `, Chromium ${browserVersion}` : ''
  return {
    browserReady: ok,
    check: {
      id: 'playwright-browser',
      name: 'Playwright Chromium browser',
      required: true,
      status: ok ? 'ok' : 'fail',
      summary: ok
        ? `playwright ${playwrightVersion ?? 'unknown'} (${browserIdentity ?? 'chromium-headless'}${versionNote}; headless launch verified)`
        : problems.join('; '),
      remediation,
      details: {
        playwrightVersion,
        executablePath,
        executableExists,
        executableRunnable,
        browserIdentity,
        headlessLaunchReady,
        browserVersion,
        launchDurationMs,
        launchError,
        missingBundles,
        loadError,
      },
    },
  }
}

async function checkTurboWarpExtensions(toolkitRoot: string): Promise<{
  check: DoctorCheck
  extensionsReady: boolean
}>
{
  const vendorDir = join(
    toolkitRoot,
    'packages',
    'runner',
    'vendor',
    'turbowarp-extensions'
  )
  const sourcesPath = join(vendorDir, 'SOURCES.json')
  const problems: string[] = []
  let allowlistLoaded = false
  let allowlist: readonly AllowlistEntry[] = []

  try
  {
    const req = createRequire(join(toolkitRoot, 'package.json'))
    const sb3Entry = req.resolve('@scratch-agent/sb3')
    const sb3 = (await import(pathToFileURL(sb3Entry).href)) as {
      TURBOWARP_EXTENSION_ALLOWLIST_V1?: unknown
    }
    if (
      Array.isArray(sb3.TURBOWARP_EXTENSION_ALLOWLIST_V1) &&
      sb3.TURBOWARP_EXTENSION_ALLOWLIST_V1.length > 0
    )
    {
      allowlist = sb3.TURBOWARP_EXTENSION_ALLOWLIST_V1 as AllowlistEntry[]
      allowlistLoaded = true
    }
    else
    {
      problems.push(
        'loaded @scratch-agent/sb3 did not export a non-empty TURBOWARP_EXTENSION_ALLOWLIST_V1'
      )
    }
  }
  catch (err)
  {
    problems.push(
      `could not load @scratch-agent/sb3 allowlist (${sanitizeBoundedError(err instanceof Error ? err.message : String(err))})`
    )
  }

  let sourceFiles: ExtensionSourceEntry[] = []
  if (!existsSync(sourcesPath))
  {
    problems.push(
      'missing packages/runner/vendor/turbowarp-extensions/SOURCES.json'
    )
  }
  else
  {
    try
    {
      const parsed = JSON.parse(readFileSync(sourcesPath, 'utf8')) as {
        files?: unknown
      }
      if (!Array.isArray(parsed.files))
        problems.push('SOURCES.json is missing a files array')
      else sourceFiles = parsed.files as ExtensionSourceEntry[]
    }
    catch (err)
    {
      problems.push(
        `unreadable SOURCES.json (${sanitizeBoundedError(err instanceof Error ? err.message : String(err))})`
      )
    }
  }

  const byId = new Map<string, ExtensionSourceEntry>()
  for (const entry of sourceFiles)
  {
    if (typeof entry.id === 'string') byId.set(entry.id, entry)
  }

  const verifiedExtensions: Array<{
    id: string
    url: string
    path: string
    bytes: number
    sha256: string
    verified: boolean
  }> = []

  if (allowlistLoaded)
  {
    const allowlistIds = new Set(allowlist.map((entry) => entry.id))
    for (const sourceId of byId.keys())
    {
      if (!allowlistIds.has(sourceId))
        problems.push(`SOURCES.json lists un-allowlisted extension ${sourceId}`)
    }

    for (const entry of allowlist)
    {
      const sourceEntry = byId.get(entry.id)
      const urlBasename = basename(new URL(entry.url).pathname)
      const scriptPath = join(vendorDir, urlBasename)
      let entryOk = true
      let byteLength = 0
      let actualSha = ''

      if (!sourceEntry)
      {
        problems.push(`extension ${entry.id} missing from SOURCES.json`)
        entryOk = false
      }
      else
      {
        if (sourceEntry.url !== entry.url)
        {
          problems.push(`extension ${entry.id} URL differs from SOURCES.json`)
          entryOk = false
        }
        if (sourceEntry.path !== urlBasename)
        {
          problems.push(
            `extension ${entry.id} path ${String(sourceEntry.path)} differs from ${urlBasename}`
          )
          entryOk = false
        }
        if (sourceEntry.sha256 !== entry.scriptSha256)
        {
          problems.push(
            `extension ${entry.id} SOURCES.json sha256 differs from loaded allowlist`
          )
          entryOk = false
        }
      }

      if (!existsSync(scriptPath))
      {
        problems.push(`missing vendored script ${urlBasename} for ${entry.id}`)
        entryOk = false
      }
      else
      {
        const bytes = readFileSync(scriptPath)
        byteLength = bytes.byteLength
        actualSha = createHash('sha256').update(bytes).digest('hex')
        if (actualSha !== entry.scriptSha256)
        {
          problems.push(
            `vendored ${urlBasename} sha256 mismatch (got ${actualSha.slice(0, 12)}, expected ${entry.scriptSha256.slice(0, 12)})`
          )
          entryOk = false
        }
        if (
          sourceEntry &&
          typeof sourceEntry.bytes === 'number' &&
          sourceEntry.bytes !== byteLength
        )
        {
          problems.push(
            `vendored ${urlBasename} byte length mismatch (${String(byteLength)} != ${String(sourceEntry.bytes)})`
          )
          entryOk = false
        }
      }

      if (
        sourceEntry &&
        typeof sourceEntry.upstreamPath === 'string' &&
        typeof sourceEntry.upstreamSha256 === 'string'
      )
      {
        const upstreamFile = join(vendorDir, sourceEntry.upstreamPath)
        if (!existsSync(upstreamFile))
        {
          problems.push(
            `missing upstream reference ${sourceEntry.upstreamPath} for ${entry.id}`
          )
          entryOk = false
        }
        else
        {
          const upstreamSha = createHash('sha256')
            .update(readFileSync(upstreamFile))
            .digest('hex')
          if (upstreamSha !== sourceEntry.upstreamSha256)
          {
            problems.push(
              `upstream reference ${sourceEntry.upstreamPath} sha256 mismatch`
            )
            entryOk = false
          }
        }
      }

      verifiedExtensions.push({
        id: entry.id,
        url: entry.url,
        path: urlBasename,
        bytes: byteLength,
        sha256: actualSha || entry.scriptSha256,
        verified: entryOk,
      })
    }
  }

  const ok = allowlistLoaded && problems.length === 0
  return {
    extensionsReady: ok,
    check: {
      id: 'turbowarp-extensions',
      name: 'Loaded TurboWarp extension integrity',
      required: true,
      status: ok ? 'ok' : 'fail',
      summary: ok
        ? `${String(verifiedExtensions.length)} vendored extension(s) match loaded allowlist & SOURCES.json`
        : problems.join('; '),
      remediation: ok
        ? null
        : 'Rebuild @scratch-agent/sb3 (`npm run build:authoritative`) & verify packages/runner/vendor/turbowarp-extensions/ against its pins.',
      details: {
        allowlistLoaded,
        allowlistCount: allowlist.length,
        sourcesCount: sourceFiles.length,
        verifiedExtensions,
        problems,
      },
    },
  }
}

async function checkFsExt(toolkitRoot: string): Promise<{
  check: DoctorCheck
  writableAuthoringReady: boolean
}>
{
  const evalPkgPath = join(toolkitRoot, 'packages', 'eval', 'package.json')
  let expectedVersion = '2.1.1'
  if (existsSync(evalPkgPath))
  {
    try
    {
      const evalPkg = JSON.parse(readFileSync(evalPkgPath, 'utf8')) as {
        optionalDependencies?: Record<string, string>
      }
      const pinned = evalPkg.optionalDependencies?.['fs-ext']
      if (typeof pinned === 'string') expectedVersion = pinned
    }
    catch
    {
      // keep default pin
    }
  }

  const platformSupported =
    process.platform === 'darwin' || process.platform === 'linux'
  let installedVersion: string | null = null
  let flockSyncAvailable = false
  let localFilesystemSupported = false
  let error: string | null = null

  if (!platformSupported)
  {
    error = `native directory locking requires macOS or Linux (current platform: ${process.platform})`
  }
  else
  {
    try
    {
      const req = createRequire(
        existsSync(evalPkgPath)
          ? evalPkgPath
          : join(toolkitRoot, 'package.json')
      )
      const pkg = req('fs-ext/package.json') as { version?: unknown }
      if (typeof pkg.version === 'string') installedVersion = pkg.version
      if (installedVersion !== expectedVersion)
        throw new Error(
          `fs-ext@${installedVersion ?? 'unknown'} differs from pin ${expectedVersion}`
        )
      const loaded = req('fs-ext') as { flockSync?: unknown }
      flockSyncAvailable = typeof loaded.flockSync === 'function'
      if (!flockSyncAvailable)
        throw new Error('fs-ext loaded without flockSync export')

      // prefer @scratch-agent/eval's own filesystem check when built
      let checkedViaEval = false
      try
      {
        const rootReq = createRequire(join(toolkitRoot, 'package.json'))
        const evalEntry = rootReq.resolve('@scratch-agent/eval')
        const evalMod = (await import(pathToFileURL(evalEntry).href)) as {
          assertNativeArtifactFilesystemV1?: (root: string) => void
        }
        if (typeof evalMod.assertNativeArtifactFilesystemV1 === 'function')
        {
          evalMod.assertNativeArtifactFilesystemV1(toolkitRoot)
          localFilesystemSupported = true
          checkedViaEval = true
        }
      }
      catch (evalErr)
      {
        if (
          evalErr instanceof Error &&
          evalErr.name === 'NativeArtifactLockErrorV1'
        )
        {
          throw evalErr
        }
      }
      if (!checkedViaEval)
      {
        if (process.platform === 'linux')
        {
          const fsType = Number(statfsSync(toolkitRoot).type) >>> 0
          localFilesystemSupported = LINUX_LOCAL_FS_TYPES.includes(fsType)
          if (!localFilesystemSupported)
            throw new Error(
              `toolkit root filesystem type 0x${fsType.toString(16)} is not a lock-capable local filesystem`
            )
        }
        else
        {
          localFilesystemSupported = true
        }
      }
    }
    catch (err)
    {
      error = sanitizeBoundedError(
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  const ok =
    platformSupported &&
    installedVersion === expectedVersion &&
    flockSyncAvailable &&
    localFilesystemSupported &&
    error === null

  return {
    writableAuthoringReady: ok,
    check: {
      id: 'fs-ext',
      name: `Native locking (fs-ext@${expectedVersion})`,
      required: false,
      status: ok ? 'ok' : 'warn',
      summary: ok
        ? `fs-ext@${installedVersion} w/ flockSync on lock-capable local filesystem`
        : `writable authoring unavailable (${error ?? 'fs-ext missing'}); read-only inspection remains available`,
      remediation: ok
        ? null
        : 'Install native build tools on local macOS/Linux and run `npm ci` (fs-ext@2.1.1 is approved in allowScripts).',
      details: {
        expectedVersion,
        installedVersion,
        platformSupported,
        flockSyncAvailable,
        localFilesystemSupported,
        error,
      },
    },
  }
}

function checkFfmpeg(toolkitRoot: string): {
  check: DoctorCheck
  available: boolean
}
{
  const executable = process.env.FFMPEG_PATH || 'ffmpeg'
  const probe = probeCommand(executable, ['-version'], toolkitRoot)
  const banner = firstLine(probe.stdout)
  const available = probe.status === 0 && /^ffmpeg version /u.test(banner)
  return {
    available,
    check: {
      id: 'ffmpeg',
      name: 'FFmpeg audio decoder',
      required: false,
      status: available ? 'ok' : 'warn',
      summary: available
        ? banner
        : 'ffmpeg not found; native PCM WAV decode works, MP3/IMA-ADPCM/resampling disabled',
      remediation: available
        ? null
        : 'Install ffmpeg (optional; only needed for MP3, IMA-ADPCM WAV, or sample-rate/channel conversion).',
      details: {
        executable,
        available,
        versionLine: banner || null,
      },
    },
  }
}

function checkFlac(toolkitRoot: string): {
  check: DoctorCheck
  available: boolean
}
{
  const executable = 'flac'
  const probe = probeCommand(executable, ['--version'], toolkitRoot)
  const banner = firstLine(probe.stdout)
  const available = probe.status === 0 && /^flac\s+\S+/iu.test(banner)
  return {
    available,
    check: {
      id: 'flac',
      name: 'FLAC audio encoder',
      required: false,
      status: available ? 'ok' : 'warn',
      summary: available
        ? banner
        : 'flac not found; lossless FLAC audio encoding for TurboWarp archives disabled',
      remediation: available
        ? null
        : 'Install flac (optional; required for TurboWarp FLAC sound encoding & pin checks).',
      details: {
        executable,
        available,
        versionLine: banner || null,
      },
    },
  }
}

export async function runDoctor(options?: {
  toolkitRoot?: string
  stampPath?: string
}): Promise<DoctorReport>
{
  const toolkitRoot = resolve(options?.toolkitRoot ?? DEFAULT_TOOLKIT_ROOT)
  const identity = computeToolkitIdentity(toolkitRoot)
  const stampVerification = verifyAuthoritativeBuildStamp(toolkitRoot, {
    stampPath: options?.stampPath,
    current: identity,
  })

  const nodeCheck = checkNode(toolkitRoot)
  const npmCheck = checkNpm(toolkitRoot, identity)
  const uvResult = checkUvPython(toolkitRoot)
  const stampCheck = checkBuildStamp(stampVerification)
  const browserResult = await checkPlaywrightBrowser(toolkitRoot, identity)
  const extensionsResult = await checkTurboWarpExtensions(toolkitRoot)
  const fsExtResult = await checkFsExt(toolkitRoot)
  const ffmpegResult = checkFfmpeg(toolkitRoot)
  const flacResult = checkFlac(toolkitRoot)

  const checks: DoctorCheck[] = [
    nodeCheck,
    npmCheck,
    uvResult.check,
    stampCheck,
    browserResult.check,
    extensionsResult.check,
    fsExtResult.check,
    ffmpegResult.check,
    flacResult.check,
  ]

  const coreDistReady =
    identity.missingDistOutputs.length === 0 &&
    identity.distJsSha256 !== null &&
    identity.distDeclarationsSha256 !== null
  const tsCompilerAndPacker =
    nodeCheck.status === 'ok' && npmCheck.status === 'ok' && coreDistReady
  const vmLane =
    tsCompilerAndPacker &&
    identity.dependencies.required['@scratch/scratch-vm'] !== null
  const browserLane = vmLane && browserResult.browserReady

  const capabilities: ToolkitCapabilities = {
    authoritativeBuild: stampVerification.valid,
    tsCompilerAndPacker,
    vmLane,
    browserLane,
    turbowarpExtensions: browserLane && extensionsResult.extensionsReady,
    writableAuthoring:
      tsCompilerAndPacker && fsExtResult.writableAuthoringReady,
    pythonAuthoring: uvResult.pythonAuthoringReady,
    nativePcmAudioDecode: tsCompilerAndPacker,
    ffmpegAudioDecode: ffmpegResult.available,
    flacAudioEncode: flacResult.available,
  }

  let okCount = 0
  let warnCount = 0
  let failCount = 0
  for (const check of checks)
  {
    if (check.status === 'ok') okCount += 1
    else if (check.status === 'warn') warnCount += 1
    else failCount += 1
  }

  return {
    schemaVersion: DOCTOR_REPORT_SCHEMA_VERSION,
    checkedAt: new Date().toISOString(),
    toolkitRoot,
    ok: failCount === 0,
    strictOk: failCount === 0 && warnCount === 0,
    summary: {
      total: checks.length,
      ok: okCount,
      warn: warnCount,
      fail: failCount,
    },
    identity: {
      schemaVersion: identity.schemaVersion,
      identitySha256: identity.identitySha256,
      revision: identity.revision,
      buildConfigSha256: identity.buildConfigSha256,
      sourceSha256: identity.sourceSha256,
      distJsSha256: identity.distJsSha256,
      distDeclarationsSha256: identity.distDeclarationsSha256,
      distSha256: identity.distSha256,
      dependenciesDigest: identity.dependencies.dependenciesDigest,
      workspacePackages: identity.workspacePackages,
    },
    buildStamp: {
      status: stampVerification.status,
      valid: stampVerification.valid,
      stampPath: stampVerification.stampPath,
      stampedAt: stampVerification.stamp?.stampedAt ?? null,
      reasons: stampVerification.reasons,
    },
    capabilities,
    checks,
  }
}

export function formatDoctorReport(report: DoctorReport): string
{
  const lines: string[] = []
  const rev =
    report.identity.revision.status === 'error'
      ? `git-error (${report.identity.revision.error ?? 'unknown error'})`
      : report.identity.revision.head
        ? `${report.identity.revision.head.slice(0, 12)}${report.identity.revision.dirty ? ' (dirty)' : ''}`
        : 'non-git'
  lines.push(
    `agentic-scratch doctor: ${report.ok ? 'OK' : 'FAILED'} ` +
      `(${String(report.summary.ok)} ok, ${String(report.summary.warn)} warn, ${String(report.summary.fail)} fail)`
  )
  lines.push(`  root:     ${report.toolkitRoot}`)
  lines.push(`  revision: ${rev}`)
  lines.push(`  identity: ${report.identity.identitySha256.slice(0, 16)}`)
  lines.push('')
  lines.push('Checks:')
  for (const check of report.checks)
  {
    const badge = check.status.toUpperCase().padEnd(4)
    const scope = check.required ? 'req' : 'opt'
    lines.push(`  [${badge}] (${scope}) ${check.id}: ${check.summary}`)
    if (check.remediation !== null)
      lines.push(`         fix: ${check.remediation}`)
  }
  lines.push('')
  lines.push('Capabilities:')
  for (const [name, enabled] of Object.entries(report.capabilities))
  {
    lines.push(`  ${enabled ? 'yes' : 'no '}  ${name}`)
  }
  return `${lines.join('\n')}\n`
}

interface ParsedArgs
{
  stamp: boolean
  json: boolean
  strict: boolean
  help: boolean
  toolkitRoot?: string
  stampPath?: string
}

function usage(): string
{
  return [
    'usage: node --import tsx scripts/tools/doctor.ts [--stamp | --json] [--strict] [--root <dir>] [--stamp-path <file>]',
    '',
    '  --stamp             write .tmp/authoritative-build-stamp.json for the current build',
    '  --json              emit structured JSON on stdout',
    '  --strict            exit 1 on optional capability warnings as well as failures',
    '  --root <dir>        override toolkit root directory',
    '  --stamp-path <file> override build stamp path (outside repo or git-ignored/skipped)',
    '  -h, --help          show this help message',
  ].join('\n')
}

function parseCliArgs(argv: readonly string[]): ParsedArgs
{
  const parsed: ParsedArgs = {
    stamp: false,
    json: false,
    strict: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1)
  {
    const arg = argv[i]
    if (arg === '--stamp') parsed.stamp = true
    else if (arg === '--json') parsed.json = true
    else if (arg === '--strict') parsed.strict = true
    else if (arg === '--help' || arg === '-h') parsed.help = true
    else if (arg === '--root')
    {
      const next = argv[i + 1]
      if (!next || next.startsWith('-'))
        throw new Error('missing value for --root')
      parsed.toolkitRoot = next
      i += 1
    }
    else if (arg === '--stamp-path')
    {
      const next = argv[i + 1]
      if (!next || next.startsWith('-'))
        throw new Error('missing value for --stamp-path')
      parsed.stampPath = next
      i += 1
    }
    else
    {
      throw new Error(`unknown option: ${arg ?? ''}`)
    }
  }
  return parsed
}

async function runCli(argv: readonly string[]): Promise<number>
{
  let args: ParsedArgs
  try
  {
    args = parseCliArgs(argv)
  }
  catch (err)
  {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n${usage()}\n`
    )
    return 2
  }

  if (args.help)
  {
    process.stdout.write(`${usage()}\n`)
    return 0
  }

  const toolkitRoot = resolve(args.toolkitRoot ?? DEFAULT_TOOLKIT_ROOT)

  if (args.stamp)
  {
    try
    {
      const stamp = writeAuthoritativeBuildStamp(toolkitRoot, {
        stampPath: args.stampPath,
      })
      const result: StampCommandResult = {
        ok: true,
        stampPath: stamp.stampPath,
        stamp,
        error: null,
      }
      if (args.json)
      {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      }
      else
      {
        process.stdout.write(
          `stamped authoritative build -> ${stamp.stampPath} ` +
            `(identity ${stamp.identitySha256.slice(0, 16)}, ` +
            `${String(stamp.workspacePackages.length)} packages)\n`
        )
      }
      return 0
    }
    catch (err)
    {
      const message = sanitizeBoundedError(
        err instanceof Error ? err.message : String(err)
      )
      const result: StampCommandResult = {
        ok: false,
        stampPath: args.stampPath ?? '.tmp/authoritative-build-stamp.json',
        stamp: null,
        error: message,
      }
      if (args.json)
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      else process.stderr.write(`${message}\n`)
      return 1
    }
  }

  const report = await runDoctor({
    toolkitRoot,
    stampPath: args.stampPath,
  })
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.stdout.write(formatDoctorReport(report))

  if (args.strict) return report.strictOk ? 0 : 1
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
      process.stderr.write(
        `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      )
      process.exitCode = 1
    })
}
