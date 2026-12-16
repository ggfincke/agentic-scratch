// scripts/python/runner-page.ts
// load a project's replay profile module, bundle the tape page entry & name the runtime a trace binds

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import esbuild from 'esbuild'

import {
  SCRATCH_REPLAY_PROFILE,
  tapePageProfile,
  validateReplayProfile,
  type ReplayProfileV1,
  type TapeTraceIdentityV2,
} from '@scratch-agent/runner'

const ROOT = resolve(import.meta.dirname, '../..')
const PAGE_ENTRY = resolve(
  ROOT,
  'packages/runner/src/browser/tape-page-entry.ts'
)

export interface TapePageBundle
{
  script: string
  sha256: string
}

// the page bundle, built in memory so no dist output is written
export async function bundleTapePage(): Promise<TapePageBundle>
{
  const result = await esbuild.build({
    entryPoints: [PAGE_ENTRY],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
    absWorkingDir: ROOT,
  })
  const script = result.outputFiles[0]!.text
  // * the bundle names modules by path from the checkout, which differs per worktree & never changes the page
  const sha256 = createHash('sha256')
    .update(script.split(ROOT).join('<toolkit>'))
    .digest('hex')
  return { script, sha256 }
}

// a profile module's default (or replayProfile) export, w/ defaults filled & checked; no path is the Scratch profile
export async function loadReplayProfile(
  path: string | null
): Promise<ReplayProfileV1>
{
  if (path === null) return validateReplayProfile(SCRATCH_REPLAY_PROFILE)
  const module = (await import(pathToFileURL(resolve(path)).href)) as {
    default?: unknown
    replayProfile?: unknown
  }
  const profile = module.default ?? module.replayProfile
  if (profile === undefined)
  {
    throw new Error(
      `Replay profile ${path} exports neither default nor replayProfile`
    )
  }
  return validateReplayProfile(profile)
}

// json w/ object keys sorted at every depth, so equal configs digest equally whatever order a module wrote
function canonicalJson(value: unknown): string
{
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null)
  {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

// the runtime identity a v2 trace records & an exact replay must match
export function traceIdentity(
  profile: ReplayProfileV1,
  page: TapePageBundle,
  browser: string
): TapeTraceIdentityV2
{
  // * the page's view of the profile plus each extension's pin; vendored file paths differ per checkout
  const effective = {
    ...tapePageProfile(profile),
    extensions: profile.extensions.map(({ id, url, route, sha256 }) => ({
      id,
      url,
      route,
      sha256,
    })),
  }
  return {
    config: createHash('sha256').update(canonicalJson(effective)).digest('hex'),
    page: page.sha256,
    browser,
    extensions: Object.fromEntries(
      profile.extensions.map(({ id, sha256 }) => [id, sha256])
    ),
  }
}
