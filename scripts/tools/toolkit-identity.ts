// scripts/tools/toolkit-identity.ts
// compute deterministic toolkit identity & authoritative build stamps

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { portableRelativePath } from '../lib/path.js'

export const DEFAULT_TOOLKIT_ROOT = resolve(import.meta.dirname, '../..')
export const TOOLKIT_IDENTITY_SCHEMA_VERSION = 1 as const
export const BUILD_STAMP_RELATIVE_PATH = '.tmp/authoritative-build-stamp.json'

export const REQUIRED_BROWSER_BUNDLES: readonly string[] = Object.freeze([
  'packages/runner/dist/browser/page.js',
  'packages/runner/dist/browser/official-page.js',
  'packages/runner/dist/browser/hash-parity-page.js',
  'packages/runner/dist/browser/debug-page.js',
  'packages/runner/dist/browser/official-debug-page.js',
  'packages/runner/dist/development/viewer-page.js',
])

const BUILD_CONFIG_PATHS: readonly string[] = Object.freeze([
  'tsconfig.base.json',
  'tsconfig.json',
  'tsconfig.scripts.json',
  'scripts/build/build-browser.mjs',
])

const WORKSPACE_SCOPE = '@scratch-agent/'

const SKIPPED_TOP_DIRS = new Set([
  '.git',
  '.tmp',
  '.venv',
  '.agents',
  '.claude',
  '.playwright',
  'dev-docs',
  'node_modules',
  'playwright',
  'playwright-report',
  'review',
  'runs',
  'test-results',
  'venv',
])

const SKIPPED_TOP_FILES = new Set([
  '.eslintcache',
  'AGENTS.md',
  'CLAUDE.md',
  'skills-lock.json',
])

const SKIPPED_SEGMENTS = new Set(['.git', '__pycache__', 'node_modules'])

interface PackageJsonShape
{
  name?: unknown
  version?: unknown
  main?: unknown
  types?: unknown
  exports?: unknown
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const RESERVED_STAMP_ROOT_FILES = new Set([
  ...BUILD_CONFIG_PATHS,
  'package.json',
  'package-lock.json',
  'pyproject.toml',
  'uv.lock',
  '.nvmrc',
  '.python-version',
])

const MAX_ERROR_MESSAGE_CHARS = 300

export type ToolkitRevisionStatus = 'ok' | 'non-git' | 'error'

export interface ToolkitRevisionIdentity
{
  readonly status: ToolkitRevisionStatus
  readonly isGitRepo: boolean
  readonly head: string | null
  readonly dirty: boolean
  readonly dirtyDigest: string | null
  readonly error: string | null
}

export interface ToolkitPackageDigest
{
  readonly name: string
  readonly directory: string
  readonly sourceSha256: string
  readonly sourceFileCount: number
  readonly distJsSha256: string | null
  readonly distJsFileCount: number
  readonly distDeclarationsSha256: string | null
  readonly distDeclarationsFileCount: number
}

export interface ToolkitLocksIdentity
{
  readonly packageJsonSha256: string
  readonly packageLockSha256: string | null
  readonly installedPackageLockSha256: string | null
  readonly pyprojectSha256: string | null
  readonly uvLockSha256: string | null
  readonly locksDigest: string
}

export interface ToolkitDependenciesIdentity
{
  readonly required: Readonly<Record<string, string | null>>
  readonly optional: Readonly<Record<string, string | null>>
  readonly missingRequired: readonly string[]
  readonly locks: ToolkitLocksIdentity
  readonly dependenciesDigest: string
}

export interface ToolkitIdentity
{
  readonly schemaVersion: typeof TOOLKIT_IDENTITY_SCHEMA_VERSION
  readonly toolkitRoot: string
  readonly revision: ToolkitRevisionIdentity
  readonly workspacePackages: readonly string[]
  readonly packages: readonly ToolkitPackageDigest[]
  readonly buildConfigSha256: string
  readonly sourceSha256: string
  readonly distJsSha256: string | null
  readonly distDeclarationsSha256: string | null
  readonly distSha256: string | null
  readonly missingDistOutputs: readonly string[]
  readonly dependencies: ToolkitDependenciesIdentity
  readonly identitySha256: string
}

export interface AuthoritativeBuildStamp
{
  readonly schemaVersion: typeof TOOLKIT_IDENTITY_SCHEMA_VERSION
  readonly stampedAt: string
  readonly stampPath: string
  readonly nodeVersion: string
  readonly nodeAbi: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly revision: ToolkitRevisionIdentity
  readonly workspacePackages: readonly string[]
  readonly packages: readonly ToolkitPackageDigest[]
  readonly buildConfigSha256: string
  readonly sourceSha256: string
  readonly distJsSha256: string
  readonly distDeclarationsSha256: string
  readonly distSha256: string
  readonly dependenciesDigest: string
  readonly locks: ToolkitLocksIdentity
  readonly installedPackages: Readonly<Record<string, string>>
  readonly optionalPackages: Readonly<Record<string, string | null>>
  readonly identitySha256: string
}

export type BuildStampStatus = 'valid' | 'missing' | 'invalid' | 'stale'

export interface BuildStampVerification
{
  readonly status: BuildStampStatus
  readonly valid: boolean
  readonly stampPath: string
  readonly stamp: AuthoritativeBuildStamp | null
  readonly current: ToolkitIdentity
  readonly reasons: readonly string[]
}

export interface LockfileVersionMismatch
{
  readonly name: string
  readonly expected: string
  readonly installed: string | null
}

export interface LockfileSyncResult
{
  readonly lockfilePresent: boolean
  readonly ok: boolean
  readonly missingRequired: readonly string[]
  readonly mismatches: readonly LockfileVersionMismatch[]
}

function compareCodeUnits(a: string, b: string): number
{
  return a < b ? -1 : a > b ? 1 : 0
}

function canonicalJson(value: unknown): string
{
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort(compareCodeUnits)
  const pairs = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`
  )
  return `{${pairs.join(',')}}`
}

function sha256Json(value: unknown): string
{
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function sha256FileIfPresent(filePath: string): string | null
{
  if (!existsSync(filePath)) return null
  const info = lstatSync(filePath)
  if (!info.isFile()) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function readJsonFile<T>(filePath: string): T
{
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function buildStampPath(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT
): string
{
  return resolve(toolkitRoot, BUILD_STAMP_RELATIVE_PATH)
}

// skip runtime-generated, cache, & local-only paths so they never dirty stamps
export function isSkippedRuntimePath(relPath: string): boolean
{
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (normalized === '') return true
  const segments = normalized.split('/')
  const top = segments[0] ?? ''
  if (segments.length === 1 && SKIPPED_TOP_FILES.has(top)) return true
  if (SKIPPED_TOP_DIRS.has(top)) return true
  if (top === 'packages' && segments[2] === 'dist') return true
  if (normalized.startsWith('examples/python-starter/runs/')) return true
  if (
    normalized.startsWith('examples/python-starter/') &&
    normalized.endsWith('.sb3')
  )
    return true
  for (const segment of segments)
  {
    if (SKIPPED_SEGMENTS.has(segment)) return true
    if (segment.endsWith('.egg-info')) return true
  }
  const leaf = segments[segments.length - 1] ?? ''
  if (
    leaf === '.DS_Store' ||
    leaf.endsWith('.tsbuildinfo') ||
    leaf.endsWith('.pyc') ||
    leaf.endsWith('.pyo') ||
    leaf.endsWith('.log')
  )
    return true
  return false
}

function walkFiles(
  toolkitRoot: string,
  directory: string,
  predicate: (relPath: string, name: string) => boolean
): string[]
{
  if (!existsSync(directory)) return []
  const collected: string[] = []
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    compareCodeUnits(a.name, b.name)
  )
  for (const entry of entries)
  {
    const fullPath = join(directory, entry.name)
    const relPath = portableRelativePath(toolkitRoot, fullPath)
    if (entry.isDirectory())
    {
      if (SKIPPED_SEGMENTS.has(entry.name) || entry.name.endsWith('.egg-info'))
        continue
      collected.push(...walkFiles(toolkitRoot, fullPath, predicate))
    }
    else if (entry.isFile() && predicate(relPath, entry.name))
    {
      collected.push(relPath)
    }
  }
  return collected
}

function hashFileList(
  toolkitRoot: string,
  relPaths: readonly string[]
): string
{
  const sorted = [...new Set(relPaths)].sort(compareCodeUnits)
  const hash = createHash('sha256')
  for (const relPath of sorted)
  {
    const bytes = readFileSync(join(toolkitRoot, relPath))
    hash.update(`${relPath}\0${String(bytes.byteLength)}\0`).update(bytes)
  }
  return hash.digest('hex')
}

function isDistJsFile(name: string): boolean
{
  return name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.cjs')
}

function isDistDeclarationFile(name: string): boolean
{
  return (
    name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')
  )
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

interface GitCommandResult
{
  readonly ok: boolean
  readonly stdout: Buffer
  readonly stderr: string
  readonly status: number | null
  readonly code: string | null
  readonly error: string | null
}

function runGit(
  toolkitRoot: string,
  args: readonly string[]
): GitCommandResult
{
  const result = spawnSync('git', ['--no-pager', '-C', toolkitRoot, ...args], {
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C' },
  })
  const stdout = Buffer.isBuffer(result.stdout)
    ? result.stdout
    : Buffer.alloc(0)
  const rawStderr = Buffer.isBuffer(result.stderr)
    ? result.stderr.toString('utf8')
    : ''
  const stderr = sanitizeBoundedError(rawStderr)

  const failure = result.error as NodeJS.ErrnoException | undefined
  const error = failure
    ? sanitizeBoundedError(failure.message)
    : result.signal
      ? `terminated by signal ${result.signal}`
      : result.status !== 0
        ? stderr || `git exited w/ status ${String(result.status)}`
        : null
  return {
    ok: error === null,
    stdout,
    stderr,
    status: result.status,
    code: failure?.code ?? null,
    error,
  }
}

function hasGitMarker(dir: string): boolean
{
  try
  {
    lstatSync(join(dir, '.git'))
    return true
  }
  catch
  {
    return false
  }
}

function hasAncestorGitMarker(startDir: string): boolean
{
  let current = resolve(startDir)
  for (let depth = 0; depth < 256; depth += 1)
  {
    if (hasGitMarker(current)) return true
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
  return false
}

function revisionError(
  error: string,
  head: string | null = null
): ToolkitRevisionIdentity
{
  return {
    status: 'error',
    isGitRepo: true,
    head,
    dirty: false,
    dirtyDigest: null,
    error: sanitizeBoundedError(error),
  }
}

export function readToolkitRevision(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT
): ToolkitRevisionIdentity
{
  const root = resolve(toolkitRoot)
  const insideRes = runGit(root, ['rev-parse', '--is-inside-work-tree'])
  if (!insideRes.ok)
  {
    const nonRepoDetected =
      insideRes.code === 'ENOENT'
        ? !hasAncestorGitMarker(root)
        : insideRes.status === 128 &&
          /not a git repository \(or any /i.test(insideRes.stderr) &&
          !hasAncestorGitMarker(root)
    if (nonRepoDetected)
    {
      return {
        status: 'non-git',
        isGitRepo: false,
        head: null,
        dirty: false,
        dirtyDigest: null,
        error: null,
      }
    }
    const detail =
      insideRes.code === 'ENOENT'
        ? 'git executable not found while inspecting a git repository'
        : `git rev-parse --is-inside-work-tree failed: ${insideRes.error ?? 'unknown error'}`
    return revisionError(detail)
  }

  if (insideRes.stdout.toString('utf8').trim() !== 'true')
    return revisionError(
      'toolkit root is inside a git repository without a work tree'
    )

  const headRes = runGit(root, ['rev-parse', '--verify', 'HEAD'])
  if (!headRes.ok)
    return revisionError(
      `git rev-parse HEAD failed: ${headRes.error ?? 'unknown error'}`
    )

  const head = headRes.stdout.toString('utf8').trim()
  if (!/^[0-9a-f]{40,64}$/i.test(head))
    return revisionError(`unexpected git HEAD format: ${head}`)

  // disable external diff, textconv, & color so git config cannot skew digests
  const diffRes = runGit(root, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--binary',
    'HEAD',
  ])
  if (!diffRes.ok)
    return revisionError(
      `git diff HEAD failed: ${diffRes.error ?? 'unknown error'}`,
      head
    )

  const untrackedRes = runGit(root, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])
  if (!untrackedRes.ok)
    return revisionError(
      `git ls-files failed: ${untrackedRes.error ?? 'unknown error'}`,
      head
    )

  const diffBuf = diffRes.stdout
  const untracked = untrackedRes.stdout
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0 && !isSkippedRuntimePath(entry))
    .sort(compareCodeUnits)

  if (diffBuf.byteLength === 0 && untracked.length === 0)
  {
    return {
      status: 'ok',
      isGitRepo: true,
      head,
      dirty: false,
      dirtyDigest: null,
      error: null,
    }
  }

  const dirty = createHash('sha256')
  dirty.update(`diff\0${String(diffBuf.byteLength)}\0`).update(diffBuf)
  for (const relPath of untracked)
  {
    const fullPath = join(root, relPath)
    try
    {
      const info = lstatSync(fullPath)
      if (info.isSymbolicLink())
      {
        const target = readlinkSync(fullPath)
        dirty.update(`symlink\0${relPath}\0${target}\0`)
      }
      else if (info.isFile())
      {
        const bytes = readFileSync(fullPath)
        dirty
          .update(`file\0${relPath}\0${String(bytes.byteLength)}\0`)
          .update(bytes)
      }
      else
      {
        dirty.update(`other\0${relPath}\0`)
      }
    }
    catch (err)
    {
      const msg = err instanceof Error ? err.message : String(err)
      return revisionError(
        `failed to read untracked path ${relPath}: ${msg}`,
        head
      )
    }
  }
  return {
    status: 'ok',
    isGitRepo: true,
    head,
    dirty: true,
    dirtyDigest: dirty.digest('hex'),
    error: null,
  }
}

function collectExportTargets(
  exportsField: unknown,
  targets: Set<string>
): void
{
  if (typeof exportsField === 'string')
  {
    if (exportsField.startsWith('./')) targets.add(exportsField)
    return
  }
  if (!isRecord(exportsField)) return
  for (const value of Object.values(exportsField))
    collectExportTargets(value, targets)
}

function requiredPackageOutputs(
  toolkitRoot: string,
  pkgDir: string,
  manifest: PackageJsonShape
): string[]
{
  const targets = new Set<string>()
  if (typeof manifest.main === 'string') targets.add(manifest.main)
  if (typeof manifest.types === 'string') targets.add(manifest.types)
  collectExportTargets(manifest.exports, targets)
  return [...targets]
    .map((target) => portableRelativePath(toolkitRoot, resolve(pkgDir, target)))
    .sort(compareCodeUnits)
}

function discoverWorkspacePackageDirs(toolkitRoot: string): string[]
{
  const packagesRoot = join(toolkitRoot, 'packages')
  if (!existsSync(packagesRoot)) return []
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(packagesRoot, entry.name))
    .filter((dir) => existsSync(join(dir, 'package.json')))
    .sort((a, b) => compareCodeUnits(a, b))
}

function resolveInstalledPackageVersion(
  toolkitRoot: string,
  workspaceDirs: readonly string[],
  depName: string
): string | null
{
  const candidates = [
    join(toolkitRoot, 'node_modules', depName, 'package.json'),
    ...workspaceDirs.map((dir) =>
      join(dir, 'node_modules', depName, 'package.json')
    ),
  ]
  for (const candidate of candidates)
  {
    if (!existsSync(candidate)) continue
    try
    {
      const manifest = readJsonFile<PackageJsonShape>(candidate)
      if (typeof manifest.version === 'string') return manifest.version
    }
    catch
    {
      return null
    }
  }
  return null
}

function collectDependencies(
  toolkitRoot: string,
  rootManifest: PackageJsonShape,
  workspaceDirs: readonly string[],
  workspaceManifests: readonly PackageJsonShape[]
): ToolkitDependenciesIdentity
{
  const requiredNames = new Set<string>()
  const optionalNames = new Set<string>()

  const addManifestDeps = (manifest: PackageJsonShape): void =>
  {
    for (const dep of Object.keys(manifest.dependencies ?? {}))
      if (!dep.startsWith(WORKSPACE_SCOPE)) requiredNames.add(dep)
    for (const dep of Object.keys(manifest.devDependencies ?? {}))
      if (!dep.startsWith(WORKSPACE_SCOPE)) requiredNames.add(dep)
    for (const dep of Object.keys(manifest.optionalDependencies ?? {}))
      if (!dep.startsWith(WORKSPACE_SCOPE)) optionalNames.add(dep)
  }

  addManifestDeps(rootManifest)
  for (const manifest of workspaceManifests) addManifestDeps(manifest)
  for (const name of requiredNames) optionalNames.delete(name)

  const required: Record<string, string | null> = {}
  const missingRequired: string[] = []
  for (const name of [...requiredNames].sort(compareCodeUnits))
  {
    const version = resolveInstalledPackageVersion(
      toolkitRoot,
      workspaceDirs,
      name
    )
    required[name] = version
    if (version === null) missingRequired.push(name)
  }

  const optional: Record<string, string | null> = {}
  for (const name of [...optionalNames].sort(compareCodeUnits))
  {
    optional[name] = resolveInstalledPackageVersion(
      toolkitRoot,
      workspaceDirs,
      name
    )
  }

  const packageJsonSha256 = sha256FileIfPresent(
    join(toolkitRoot, 'package.json')
  )
  if (packageJsonSha256 === null)
    throw new Error(`missing root package.json at ${toolkitRoot}`)

  const packageLockSha256 = sha256FileIfPresent(
    join(toolkitRoot, 'package-lock.json')
  )
  const installedPackageLockSha256 = sha256FileIfPresent(
    join(toolkitRoot, 'node_modules', '.package-lock.json')
  )
  const pyprojectSha256 = sha256FileIfPresent(
    join(toolkitRoot, 'pyproject.toml')
  )
  const uvLockSha256 = sha256FileIfPresent(join(toolkitRoot, 'uv.lock'))

  const locksDigest = sha256Json({
    packageJsonSha256,
    packageLockSha256,
    installedPackageLockSha256,
    pyprojectSha256,
    uvLockSha256,
  })
  const locks: ToolkitLocksIdentity = {
    packageJsonSha256,
    packageLockSha256,
    installedPackageLockSha256,
    pyprojectSha256,
    uvLockSha256,
    locksDigest,
  }
  const dependenciesDigest = sha256Json({
    required,
    optional,
    locksDigest,
  })

  return {
    required,
    optional,
    missingRequired,
    locks,
    dependenciesDigest,
  }
}

export function computeToolkitIdentity(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT
): ToolkitIdentity
{
  const root = resolve(toolkitRoot)
  const rootManifest = readJsonFile<PackageJsonShape>(
    join(root, 'package.json')
  )
  const workspaceDirs = discoverWorkspacePackageDirs(root)
  const workspaceManifests = workspaceDirs.map((dir) =>
    readJsonFile<PackageJsonShape>(join(dir, 'package.json'))
  )

  const buildConfigRelPaths = BUILD_CONFIG_PATHS.filter((relPath) =>
    existsSync(join(root, relPath))
  )
  const buildConfigSha256 = hashFileList(root, buildConfigRelPaths)

  const missingDistOutputs: string[] = []
  const packages: ToolkitPackageDigest[] = []

  for (let i = 0; i < workspaceDirs.length; i += 1)
  {
    const pkgDir = workspaceDirs[i]!
    const manifest = workspaceManifests[i]!
    const relDir = portableRelativePath(root, pkgDir)
    const name = typeof manifest.name === 'string' ? manifest.name : relDir

    const topFiles = readdirSync(pkgDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          (entry.name === 'package.json' ||
            /^tsconfig(?:\.[^.]+)?\.json$/.test(entry.name))
      )
      .map((entry) => portableRelativePath(root, join(pkgDir, entry.name)))

    const srcFiles = walkFiles(
      root,
      join(pkgDir, 'src'),
      (relPath) => !isSkippedRuntimePath(relPath)
    )
    const vendorFiles = walkFiles(
      root,
      join(pkgDir, 'vendor'),
      (relPath) => !isSkippedRuntimePath(relPath)
    )
    const sourceFiles = [...topFiles, ...srcFiles, ...vendorFiles].sort(
      compareCodeUnits
    )
    const sourceSha256 = hashFileList(root, sourceFiles)

    const distDir = join(pkgDir, 'dist')
    const distJsFiles = walkFiles(root, distDir, (_rel, fileName) =>
      isDistJsFile(fileName)
    )
    const distDeclFiles = walkFiles(root, distDir, (_rel, fileName) =>
      isDistDeclarationFile(fileName)
    )

    for (const requiredOutput of requiredPackageOutputs(
      root,
      pkgDir,
      manifest
    ))
    {
      if (!existsSync(join(root, requiredOutput)))
        missingDistOutputs.push(requiredOutput)
    }

    packages.push({
      name,
      directory: relDir,
      sourceSha256,
      sourceFileCount: sourceFiles.length,
      distJsSha256:
        distJsFiles.length > 0 ? hashFileList(root, distJsFiles) : null,
      distJsFileCount: distJsFiles.length,
      distDeclarationsSha256:
        distDeclFiles.length > 0 ? hashFileList(root, distDeclFiles) : null,
      distDeclarationsFileCount: distDeclFiles.length,
    })
  }

  for (const bundleRelPath of REQUIRED_BROWSER_BUNDLES)
  {
    if (!existsSync(join(root, bundleRelPath)))
      missingDistOutputs.push(bundleRelPath)
  }
  missingDistOutputs.sort(compareCodeUnits)

  const workspacePackages = packages.map((entry) => entry.name)
  const sourceSha256 = sha256Json({
    buildConfigSha256,
    packages: packages.map((entry) => ({
      name: entry.name,
      directory: entry.directory,
      sourceSha256: entry.sourceSha256,
    })),
  })

  const allHaveDistJs =
    packages.length > 0 &&
    packages.every((entry) => entry.distJsSha256 !== null)
  const allHaveDistDecl =
    packages.length > 0 &&
    packages.every((entry) => entry.distDeclarationsSha256 !== null)

  const distJsSha256 =
    allHaveDistJs && missingDistOutputs.length === 0
      ? sha256Json(
          packages.map((entry) => ({
            name: entry.name,
            distJsSha256: entry.distJsSha256,
          }))
        )
      : null

  const distDeclarationsSha256 = allHaveDistDecl
    ? sha256Json(
        packages.map((entry) => ({
          name: entry.name,
          distDeclarationsSha256: entry.distDeclarationsSha256,
        }))
      )
    : null

  const distSha256 =
    distJsSha256 !== null &&
    distDeclarationsSha256 !== null &&
    missingDistOutputs.length === 0
      ? sha256Json({ distJsSha256, distDeclarationsSha256 })
      : null

  const revision = readToolkitRevision(root)
  const dependencies = collectDependencies(
    root,
    rootManifest,
    workspaceDirs,
    workspaceManifests
  )

  const identitySha256 = sha256Json({
    schemaVersion: TOOLKIT_IDENTITY_SCHEMA_VERSION,
    revision,
    buildConfigSha256,
    sourceSha256,
    distJsSha256,
    distDeclarationsSha256,
    distSha256,
    dependenciesDigest: dependencies.dependenciesDigest,
  })

  return {
    schemaVersion: TOOLKIT_IDENTITY_SCHEMA_VERSION,
    toolkitRoot: root,
    revision,
    workspacePackages,
    packages,
    buildConfigSha256,
    sourceSha256,
    distJsSha256,
    distDeclarationsSha256,
    distSha256,
    missingDistOutputs,
    dependencies,
    identitySha256,
  }
}

export function verifyLockfileMatchesInstalled(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT,
  identity?: ToolkitIdentity
): LockfileSyncResult
{
  const root = resolve(toolkitRoot)
  const current = identity ?? computeToolkitIdentity(root)
  const lockPath = join(root, 'package-lock.json')
  if (!existsSync(lockPath))
  {
    return {
      lockfilePresent: false,
      ok: false,
      missingRequired: current.dependencies.missingRequired,
      mismatches: [],
    }
  }

  const lockfile = readJsonFile<{
    packages?: Record<string, { version?: unknown }>
  }>(lockPath)
  const lockPackages = lockfile.packages ?? {}
  const mismatches: LockfileVersionMismatch[] = []

  for (const [name, installed] of Object.entries(
    current.dependencies.required
  ))
  {
    const locked = lockPackages[`node_modules/${name}`]?.version
    if (typeof locked !== 'string' || installed !== locked)
      mismatches.push({
        name,
        expected: typeof locked === 'string' ? locked : 'missing',
        installed,
      })
  }

  return {
    lockfilePresent: true,
    ok:
      current.dependencies.missingRequired.length === 0 &&
      mismatches.length === 0,
    missingRequired: current.dependencies.missingRequired,
    mismatches,
  }
}

function parseRevision(raw: unknown): ToolkitRevisionIdentity | null
{
  if (!isRecord(raw)) return null
  if (raw.status !== 'ok' && raw.status !== 'non-git') return null
  if (typeof raw.isGitRepo !== 'boolean' || typeof raw.dirty !== 'boolean')
    return null
  if (raw.head !== null && typeof raw.head !== 'string') return null
  if (raw.dirtyDigest !== null && typeof raw.dirtyDigest !== 'string')
    return null
  if (raw.error !== null) return null
  return raw as unknown as ToolkitRevisionIdentity
}

function parseStamp(raw: unknown): AuthoritativeBuildStamp | null
{
  if (!isRecord(raw)) return null
  if (raw.schemaVersion !== TOOLKIT_IDENTITY_SCHEMA_VERSION) return null
  if (
    typeof raw.stampedAt !== 'string' ||
    typeof raw.stampPath !== 'string' ||
    typeof raw.nodeVersion !== 'string' ||
    typeof raw.nodeAbi !== 'string' ||
    typeof raw.buildConfigSha256 !== 'string' ||
    typeof raw.sourceSha256 !== 'string' ||
    typeof raw.distJsSha256 !== 'string' ||
    typeof raw.distDeclarationsSha256 !== 'string' ||
    typeof raw.distSha256 !== 'string' ||
    typeof raw.dependenciesDigest !== 'string' ||
    typeof raw.identitySha256 !== 'string'
  )
    return null
  if (!parseRevision(raw.revision) || !isRecord(raw.locks)) return null
  if (!Array.isArray(raw.workspacePackages) || !Array.isArray(raw.packages))
    return null
  if (!isRecord(raw.installedPackages) || !isRecord(raw.optionalPackages))
    return null
  return raw as unknown as AuthoritativeBuildStamp
}

function resolveRealTargetPath(targetPath: string): string
{
  const trailing: string[] = []
  let probe = resolve(targetPath)
  for (let depth = 0; depth < 256; depth += 1)
  {
    if (existsSync(probe))
    {
      let base: string
      try
      {
        base = realpathSync(probe)
      }
      catch
      {
        base = probe
      }
      return trailing.length === 0 ? base : join(base, ...trailing.reverse())
    }
    const parent = dirname(probe)
    if (parent === probe) break
    trailing.push(probe.slice(parent.length).replace(/^[\\/]+/, ''))
    probe = parent
  }
  return resolve(targetPath)
}

// reject tracked, hashed, or non-ignored in-tree paths that self-invalidate
function validateStampDestination(
  toolkitRoot: string,
  targetPath: string,
  revision: ToolkitRevisionIdentity
): string | null
{
  try
  {
    const info = lstatSync(targetPath)
    if (info.isDirectory()) return `stamp path "${targetPath}" is a directory`
    if (info.isSymbolicLink())
      return `stamp path "${targetPath}" must not be a symbolic link`
    if (!info.isFile())
      return `stamp path "${targetPath}" is not a regular file`
  }
  catch (err)
  {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT')
    {
      const msg = err instanceof Error ? err.message : String(err)
      return `cannot inspect stamp path "${targetPath}": ${sanitizeBoundedError(msg)}`
    }
  }

  let realRoot = resolve(toolkitRoot)
  try
  {
    realRoot = realpathSync(realRoot)
  }
  catch
  {
    // keep resolved root when realpath is unavailable
  }
  const realTarget = resolveRealTargetPath(targetPath)
  const rel = portableRelativePath(realRoot, realTarget)
  const insideRoot =
    rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
  if (!insideRoot) return null
  if (rel === '') return 'stamp path cannot be the toolkit root directory'

  const top = rel.split('/')[0] ?? ''
  if (top === '.git') return `stamp path "${rel}" must not be inside .git/`
  if (top === 'packages')
    return `stamp path "${rel}" must not be inside packages/`
  if (top === 'node_modules')
    return `stamp path "${rel}" must not be inside node_modules/`
  if (RESERVED_STAMP_ROOT_FILES.has(rel))
    return `stamp path "${rel}" must not overwrite a build config or manifest`

  if (revision.status === 'ok' && revision.isGitRepo)
  {
    const trackedRes = runGit(realRoot, [
      'ls-files',
      '--error-unmatch',
      '--',
      rel,
    ])
    if (trackedRes.ok)
      return `stamp path "${rel}" is tracked by git; write under .tmp/ or outside the repository`
    if (trackedRes.status !== 1)
      return `could not check git tracking for stamp path "${rel}": ${trackedRes.error ?? 'unknown error'}`

    if (!isSkippedRuntimePath(rel))
    {
      const ignoredRes = runGit(realRoot, ['check-ignore', '-q', '--', rel])
      if (ignoredRes.ok) return null
      if (ignoredRes.status === 1)
      {
        return (
          `stamp path "${rel}" is inside the repository and neither git-ignored ` +
          'nor in a skipped runtime directory (writing it would self-invalidate ' +
          'the stamp); write under .tmp/ or outside the repository'
        )
      }
      return `could not check git ignore status for stamp path "${rel}": ${ignoredRes.error ?? 'unknown error'}`
    }
  }

  return null
}

export function readAuthoritativeBuildStamp(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT,
  stampFilePath?: string
): {
  status: 'present' | 'missing' | 'invalid'
  stampPath: string
  stamp: AuthoritativeBuildStamp | null
  error?: string
}
{
  const targetPath = stampFilePath
    ? resolve(stampFilePath)
    : buildStampPath(toolkitRoot)
  if (!existsSync(targetPath))
    return { status: 'missing', stampPath: targetPath, stamp: null }
  try
  {
    const parsed = parseStamp(readJsonFile<unknown>(targetPath))
    if (!parsed)
    {
      return {
        status: 'invalid',
        stampPath: targetPath,
        stamp: null,
        error: 'stamp schema version or required fields do not match',
      }
    }
    return { status: 'present', stampPath: targetPath, stamp: parsed }
  }
  catch (err)
  {
    return {
      status: 'invalid',
      stampPath: targetPath,
      stamp: null,
      error: sanitizeBoundedError(
        err instanceof Error ? err.message : String(err)
      ),
    }
  }
}

export function writeAuthoritativeBuildStamp(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT,
  options?: { stampPath?: string; current?: ToolkitIdentity }
): AuthoritativeBuildStamp
{
  const root = resolve(toolkitRoot)
  const current = options?.current ?? computeToolkitIdentity(root)
  const targetPath = options?.stampPath
    ? resolve(options.stampPath)
    : buildStampPath(root)
  const blockers: string[] = []
  if (current.revision.status === 'error')
  {
    blockers.push(
      `git revision inspection failed: ${current.revision.error ?? 'unknown error'}`
    )
  }
  const destinationError = validateStampDestination(
    root,
    targetPath,
    current.revision
  )
  if (destinationError !== null) blockers.push(destinationError)
  if (current.dependencies.missingRequired.length > 0)
  {
    blockers.push(
      `missing required dependencies: ${current.dependencies.missingRequired.join(', ')}`
    )
  }
  if (current.missingDistOutputs.length > 0)
  {
    blockers.push(
      `missing dist outputs: ${current.missingDistOutputs.join(', ')}`
    )
  }
  if (
    current.distJsSha256 === null ||
    current.distDeclarationsSha256 === null ||
    current.distSha256 === null
  )
  {
    blockers.push(
      'incomplete package dist output (missing compiled .js or .d.ts files)'
    )
  }
  if (blockers.length > 0)
  {
    throw new Error(`cannot stamp authoritative build: ${blockers.join('; ')}`)
  }

  const installedPackages: Record<string, string> = {}
  for (const [name, version] of Object.entries(current.dependencies.required))
  {
    if (version !== null) installedPackages[name] = version
  }

  const stamp: AuthoritativeBuildStamp = {
    schemaVersion: TOOLKIT_IDENTITY_SCHEMA_VERSION,
    stampedAt: new Date().toISOString(),
    stampPath: portableRelativePath(root, targetPath),
    nodeVersion: process.version,
    nodeAbi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    revision: current.revision,
    workspacePackages: current.workspacePackages,
    packages: current.packages,
    buildConfigSha256: current.buildConfigSha256,
    sourceSha256: current.sourceSha256,
    distJsSha256: current.distJsSha256!,
    distDeclarationsSha256: current.distDeclarationsSha256!,
    distSha256: current.distSha256!,
    dependenciesDigest: current.dependencies.dependenciesDigest,
    locks: current.dependencies.locks,
    installedPackages,
    optionalPackages: current.dependencies.optional,
    identitySha256: current.identitySha256,
  }

  mkdirSync(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try
  {
    writeFileSync(tempPath, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8')
    renameSync(tempPath, targetPath)
  }
  catch (err)
  {
    try
    {
      unlinkSync(tempPath)
    }
    catch
    {
      // ignore temp cleanup error
    }
    throw err
  }
  return stamp
}

function diffPackageField(
  stamped: readonly ToolkitPackageDigest[],
  current: readonly ToolkitPackageDigest[],
  field: 'sourceSha256' | 'distJsSha256' | 'distDeclarationsSha256'
): string[]
{
  const stampedMap = new Map(stamped.map((entry) => [entry.name, entry[field]]))
  const currentMap = new Map(current.map((entry) => [entry.name, entry[field]]))
  const names = new Set([...stampedMap.keys(), ...currentMap.keys()])
  const changed: string[] = []
  for (const name of [...names].sort(compareCodeUnits))
  {
    if (stampedMap.get(name) !== currentMap.get(name)) changed.push(name)
  }
  return changed
}

export function verifyAuthoritativeBuildStamp(
  toolkitRoot: string = DEFAULT_TOOLKIT_ROOT,
  options?: { stampPath?: string; current?: ToolkitIdentity }
): BuildStampVerification
{
  const root = resolve(toolkitRoot)
  const current = options?.current ?? computeToolkitIdentity(root)
  const loaded = readAuthoritativeBuildStamp(root, options?.stampPath)

  if (loaded.status === 'missing')
  {
    const reasons = [
      'authoritative build stamp not found; run npm run build:authoritative',
    ]
    if (current.revision.status === 'error')
      reasons.push(
        `git revision inspection failed: ${current.revision.error ?? 'unknown error'}`
      )
    return {
      status: 'missing',
      valid: false,
      stampPath: loaded.stampPath,
      stamp: null,
      current,
      reasons,
    }
  }
  if (loaded.status === 'invalid' || !loaded.stamp)
  {
    const reasons = [
      `authoritative build stamp is invalid (${loaded.error ?? 'unreadable'}); run npm run build:authoritative`,
    ]
    if (current.revision.status === 'error')
      reasons.push(
        `git revision inspection failed: ${current.revision.error ?? 'unknown error'}`
      )
    return {
      status: 'invalid',
      valid: false,
      stampPath: loaded.stampPath,
      stamp: null,
      current,
      reasons,
    }
  }

  const stamp = loaded.stamp
  const reasons: string[] = []

  const destinationError = validateStampDestination(
    root,
    loaded.stampPath,
    current.revision
  )
  if (destinationError !== null) reasons.push(destinationError)

  if (current.revision.status === 'error')
  {
    reasons.push(
      `git revision inspection failed: ${current.revision.error ?? 'unknown error'}`
    )
  }
  else
  {
    if (stamp.revision.isGitRepo !== current.revision.isGitRepo)
      reasons.push('git repository state changed since authoritative build')
    if (stamp.revision.head !== current.revision.head)
    {
      reasons.push(
        `git HEAD changed (${stamp.revision.head ?? 'none'} -> ${current.revision.head ?? 'none'})`
      )
    }
    if (stamp.revision.dirtyDigest !== current.revision.dirtyDigest)
      reasons.push('working tree changes differ from the stamped build')
  }
  if (stamp.buildConfigSha256 !== current.buildConfigSha256)
    reasons.push('build configuration changed since authoritative build')

  if (stamp.sourceSha256 !== current.sourceSha256)
  {
    const changed = diffPackageField(
      stamp.packages,
      current.packages,
      'sourceSha256'
    )
    reasons.push(
      changed.length > 0
        ? `package sources changed: ${changed.join(', ')}`
        : 'workspace package sources changed since authoritative build'
    )
  }

  if (current.missingDistOutputs.length > 0)
  {
    reasons.push(
      `missing dist outputs: ${current.missingDistOutputs.join(', ')}`
    )
  }
  if (stamp.distJsSha256 !== current.distJsSha256)
  {
    const changed = diffPackageField(
      stamp.packages,
      current.packages,
      'distJsSha256'
    )
    reasons.push(
      changed.length > 0
        ? `dist JS output differs in: ${changed.join(', ')}`
        : 'dist JS output differs from authoritative build stamp'
    )
  }
  if (stamp.distDeclarationsSha256 !== current.distDeclarationsSha256)
  {
    const changed = diffPackageField(
      stamp.packages,
      current.packages,
      'distDeclarationsSha256'
    )
    reasons.push(
      changed.length > 0
        ? `dist declarations differ in: ${changed.join(', ')}`
        : 'dist declarations differ from authoritative build stamp'
    )
  }

  if (stamp.dependenciesDigest !== current.dependencies.dependenciesDigest)
  {
    const depReasonsBefore = reasons.length
    if (
      stamp.locks.packageJsonSha256 !==
      current.dependencies.locks.packageJsonSha256
    )
      reasons.push('package.json changed since authoritative build')
    if (
      stamp.locks.packageLockSha256 !==
      current.dependencies.locks.packageLockSha256
    )
      reasons.push('package-lock.json changed since authoritative build')
    if (
      stamp.locks.installedPackageLockSha256 !==
      current.dependencies.locks.installedPackageLockSha256
    )
      reasons.push(
        'installed node_modules lockfile changed since authoritative build'
      )
    if (
      stamp.locks.pyprojectSha256 !==
        current.dependencies.locks.pyprojectSha256 ||
      stamp.locks.uvLockSha256 !== current.dependencies.locks.uvLockSha256
    )
      reasons.push(
        'Python manifest or uv.lock changed since authoritative build'
      )
    if (current.dependencies.missingRequired.length > 0)
    {
      reasons.push(
        `missing required dependencies: ${current.dependencies.missingRequired.join(', ')}`
      )
    }
    const changedPackages: string[] = []
    for (const name of new Set([
      ...Object.keys(stamp.installedPackages),
      ...Object.keys(current.dependencies.required),
    ]))
    {
      if (
        (stamp.installedPackages[name] ?? null) !==
        (current.dependencies.required[name] ?? null)
      )
        changedPackages.push(name)
    }
    for (const name of new Set([
      ...Object.keys(stamp.optionalPackages),
      ...Object.keys(current.dependencies.optional),
    ]))
    {
      if (
        (stamp.optionalPackages[name] ?? null) !==
        (current.dependencies.optional[name] ?? null)
      )
        changedPackages.push(name)
    }
    if (changedPackages.length > 0)
    {
      changedPackages.sort(compareCodeUnits)
      reasons.push(
        `installed package versions changed: ${changedPackages.join(', ')}`
      )
    }
    if (reasons.length === depReasonsBefore)
      reasons.push('installed dependencies changed since authoritative build')
  }

  if (reasons.length === 0 && stamp.identitySha256 !== current.identitySha256)
    reasons.push(
      'toolkit identity digest differs from authoritative build stamp'
    )

  return {
    status: reasons.length === 0 ? 'valid' : 'stale',
    valid: reasons.length === 0,
    stampPath: loaded.stampPath,
    stamp,
    current,
    reasons,
  }
}
