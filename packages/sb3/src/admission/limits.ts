// packages/sb3/src/admission/limits.ts
// resource limits for explicitly selected .sb3 archives before parsing or execution

export interface Sb3Limits
{
  maxCompressedBytes: number
  maxEntries: number
  maxProjectJsonBytes: number
  maxAssetBytes: number
  maxTotalAssetBytes: number
}

export type Sb3LimitOptions = Partial<Sb3Limits>

export const DEFAULT_SB3_LIMITS: Readonly<Sb3Limits> = Object.freeze({
  maxCompressedBytes: 50 * 1024 * 1024,
  maxEntries: 4096,
  maxProjectJsonBytes: 10 * 1024 * 1024,
  maxAssetBytes: 25 * 1024 * 1024,
  maxTotalAssetBytes: 100 * 1024 * 1024,
})

// the most an edit admission or a workspace build may raise each limit to; the entries fit a project of many zones
// (msis3's four zones hold 85k), which packs w/ a zip64 end record past 65,534 (io/pack.ts)
export const HARD_SB3_LIMITS: Readonly<Sb3Limits> = Object.freeze({
  maxCompressedBytes: 512 * 1024 * 1024,
  maxEntries: 400_000,
  maxProjectJsonBytes: 128 * 1024 * 1024,
  maxAssetBytes: 25 * 1024 * 1024,
  maxTotalAssetBytes: 1024 * 1024 * 1024,
})

// only a host running a large project may opt into the larger final json budget
export const LARGE_PROJECT_SB3_LIMITS = Object.freeze({
  ...HARD_SB3_LIMITS,
  maxProjectJsonBytes: 256 * 1024 * 1024,
})

function assertLimit(
  name: keyof Sb3Limits,
  value: number,
  minimum: number
): void
{
  if (!Number.isSafeInteger(value) || value < minimum)
  {
    throw new RangeError(
      `${name} must be a finite safe integer greater than or equal to ${minimum}`
    )
  }
}

export function resolveSb3Limits(opts: Sb3LimitOptions = {}): Sb3Limits
{
  const limits = { ...DEFAULT_SB3_LIMITS, ...opts }
  assertLimit('maxCompressedBytes', limits.maxCompressedBytes, 0)
  assertLimit('maxEntries', limits.maxEntries, 1)
  assertLimit('maxProjectJsonBytes', limits.maxProjectJsonBytes, 0)
  assertLimit('maxAssetBytes', limits.maxAssetBytes, 0)
  assertLimit('maxTotalAssetBytes', limits.maxTotalAssetBytes, 0)
  return limits
}

export function resolveHardBoundedSb3Limits(
  opts: Sb3LimitOptions = {},
  resourceProfile?: import('../edit-admission/edit-admission-limits.js').ResourceProfileNameV1
): Sb3Limits
{
  const ceiling =
    resourceProfile === 'large-project'
      ? LARGE_PROJECT_SB3_LIMITS
      : HARD_SB3_LIMITS
  const limits = resolveSb3Limits(opts)
  for (const key of Object.keys(limits) as Array<keyof Sb3Limits>)
  {
    if (limits[key] > ceiling[key])
    {
      throw new RangeError(`${key} cannot exceed ${ceiling[key]}`)
    }
  }
  return limits
}

export function isValidSb3EntryPath(path: string): boolean
{
  return !(
    path.length === 0 ||
    path.includes('\0') ||
    path.includes('/') ||
    path.includes('\\') ||
    path === '.' ||
    path === '..'
  )
}
