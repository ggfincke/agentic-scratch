// packages/runner/src/browser/tape-profile.ts
// a project's replay profile: the clock, extension, storage & probe config a tape run needs, kept out of the toolkit

import {
  DEFAULT_MAX_TAPE_EVENTS,
  DEFAULT_MAX_TAPE_TICKS,
  DEFAULT_PAD_AXES,
  DEFAULT_PAD_BUTTONS,
  DEFAULT_TAPE_KEYS,
} from './tape.js'
import type { TapeArchiveSettingsV1 } from './tape-trace.js'

// an allowlisted TurboWarp extension the page serves from a vendored copy
export interface TapeExtensionV1
{
  id: string
  url: string
  // the local route the page's security manager rewrites url to
  route: string
  // node only: the vendored file & its pinned sha-256
  file: string
  sha256: string
}

// the stage variables a display-rate (framerate 0) archive's clock keeps
export interface TapeDisplayClockV1
{
  // counts ticks; the stepper sees a tick end when it steps up by one
  tick: string
  // numbers frames, 0 until the first
  frame: string
  // the current frame's tick count
  frameTicks: string
  // the custom blocks allowed to read the project timer
  timerProcedures: string[]
}

export interface ReplayProfileV1
{
  schemaVersion: 1
  id: string
  // logical tape ticks a second; a fixed-rate archive's framerate must divide it
  tickRate: number
  // TurboWarp reads its settings json from the stage comment line ending in this
  settingsMarker: string
  // * null (a built project's profile) refuses an archive w/o exactly one settings line; set, a project w/o one
  //   runs at these & a line's missing fields fall back to them
  defaultSettings: TapeArchiveSettingsV1 | null
  // the browser viewport, wide enough for the widest stage
  viewport: { width: number; height: number }
  extensions: TapeExtensionV1[]
  // the localStorage key a seed & storage() read, null when the project saves nothing
  storageKey: string | null
  randomSeed: number
  pad: { buttons: number; axes: number; id: string }
  keys: Record<string, string>
  displayClock: TapeDisplayClockV1 | null
  // per axis, the first existing stage variable is the render camera
  cameraVariables: string[][]
  // stage scalars a run summary reports at its end
  summaryVariables: string[]
  // a display-rate run this many frames w/o a tick has a stopped clock
  maxIdleFrames: number
  maxTicks: number
  maxEvents: number
  // ticks a run steps per page call, so rows & canvases stay bounded
  windowTicks: number
}

// the profile as the page receives it (no file paths or pins)
export type TapePageProfileV1 = Omit<ReplayProfileV1, 'extensions'> & {
  extensions: Array<Pick<TapeExtensionV1, 'id' | 'url' | 'route'>>
}

export type ReplayProfileInputV1 = Partial<ReplayProfileV1> &
  Pick<ReplayProfileV1, 'id' | 'settingsMarker'>

// the widest stage side an archive or default settings may name, the edit admission's png side cap
export const MAX_TAPE_STAGE_SIDE = 4096

// TurboWarp's settings comment marker & the settings it gives a project that never wrote one (vanilla Scratch)
export const TURBOWARP_SETTINGS_MARKER = ' // _twconfig_'
export const SCRATCH_DEFAULT_SETTINGS: Readonly<TapeArchiveSettingsV1> =
  Object.freeze({ width: 480, height: 360, framerate: 30 })

// the profile a runner w/o a project profile uses: default keys & pad, no extensions, storage or display clock
export const SCRATCH_REPLAY_PROFILE: Readonly<ReplayProfileInputV1> =
  Object.freeze({
    id: 'scratch',
    settingsMarker: TURBOWARP_SETTINGS_MARKER,
    defaultSettings: { ...SCRATCH_DEFAULT_SETTINGS },
  })

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string')
const positiveInteger = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0

function fail(message: string): never
{
  throw new Error(`Replay profile: ${message}`)
}

function checkExtensions(value: unknown): TapeExtensionV1[]
{
  if (!Array.isArray(value)) fail('extensions must be an array')
  return value.map((entry) =>
  {
    if (
      !isObject(entry) ||
      !['id', 'url', 'route', 'file', 'sha256'].every(
        (key) => typeof entry[key] === 'string' && entry[key]
      ) ||
      !String(entry.route).startsWith('/') ||
      !/^[0-9a-f]{64}$/.test(String(entry.sha256))
    )
    {
      fail('each extension needs id, url, a /route, file and a sha256 pin')
    }
    const { id, url, route, file, sha256 } = entry as unknown as TapeExtensionV1
    return { id, url, route, file, sha256 }
  })
}

function checkDisplayClock(value: unknown): TapeDisplayClockV1 | null
{
  if (value === null || value === undefined) return null
  if (
    !isObject(value) ||
    !['tick', 'frame', 'frameTicks'].every(
      (key) => typeof value[key] === 'string' && value[key]
    ) ||
    !strings(value.timerProcedures)
  )
  {
    fail('displayClock needs tick, frame, frameTicks and timerProcedures')
  }
  const { tick, frame, frameTicks, timerProcedures } =
    value as unknown as TapeDisplayClockV1
  return { tick, frame, frameTicks, timerProcedures: [...timerProcedures] }
}

function checkDefaultSettings(value: unknown): TapeArchiveSettingsV1 | null
{
  if (value === null || value === undefined) return null
  if (
    !isObject(value) ||
    !positiveInteger(value.width) ||
    !positiveInteger(value.height) ||
    value.width > MAX_TAPE_STAGE_SIDE ||
    value.height > MAX_TAPE_STAGE_SIDE ||
    typeof value.framerate !== 'number' ||
    !Number.isFinite(value.framerate) ||
    !(value.framerate >= 0)
  )
  {
    fail(
      `defaultSettings needs integer width & height of 1 to ${MAX_TAPE_STAGE_SIDE} and a finite framerate of 0 or more`
    )
  }
  return { ...(value as TapeArchiveSettingsV1) }
}

// fills defaults & refuses a malformed profile, so the page & host never guess
export function validateReplayProfile(value: unknown): ReplayProfileV1
{
  if (!isObject(value)) fail('must be an object')
  const input = value as Partial<ReplayProfileV1>
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1)
  {
    fail('schemaVersion must be 1')
  }
  if (typeof input.id !== 'string' || !input.id) fail('id is required')
  if (typeof input.settingsMarker !== 'string' || !input.settingsMarker)
  {
    fail('settingsMarker is required')
  }
  const viewport = input.viewport ?? { width: 880, height: 480 }
  const pad = input.pad ?? {
    buttons: DEFAULT_PAD_BUTTONS,
    axes: DEFAULT_PAD_AXES,
    id: 'tape pad',
  }
  const profile: ReplayProfileV1 = {
    schemaVersion: 1,
    id: input.id,
    tickRate: input.tickRate ?? 60,
    settingsMarker: input.settingsMarker,
    defaultSettings: checkDefaultSettings(input.defaultSettings),
    viewport: { width: viewport.width, height: viewport.height },
    extensions: checkExtensions(input.extensions ?? []),
    storageKey: input.storageKey ?? null,
    randomSeed: input.randomSeed ?? 1,
    pad: { buttons: pad.buttons, axes: pad.axes, id: pad.id },
    keys: { ...(input.keys ?? DEFAULT_TAPE_KEYS) },
    displayClock: checkDisplayClock(input.displayClock),
    cameraVariables: (input.cameraVariables ?? []).map((axis) => [...axis]),
    summaryVariables: [...(input.summaryVariables ?? [])],
    maxIdleFrames: input.maxIdleFrames ?? 1000,
    maxTicks: input.maxTicks ?? DEFAULT_MAX_TAPE_TICKS,
    maxEvents: input.maxEvents ?? DEFAULT_MAX_TAPE_EVENTS,
    windowTicks: input.windowTicks ?? 112,
  }
  const counts = [
    profile.tickRate,
    profile.viewport.width,
    profile.viewport.height,
    profile.pad.buttons,
    profile.pad.axes,
    profile.maxIdleFrames,
    profile.maxTicks,
    profile.maxEvents,
    profile.windowTicks,
  ]
  if (!counts.every(positiveInteger))
  {
    fail(
      'tickRate, viewport, pad counts, bounds and windowTicks are positive integers'
    )
  }
  if (!Number.isInteger(profile.randomSeed)) fail('randomSeed is an integer')
  if (profile.storageKey !== null && typeof profile.storageKey !== 'string')
  {
    fail('storageKey is a string or null')
  }
  if (
    !isObject(profile.keys) ||
    !Object.values(profile.keys).every((key) => typeof key === 'string')
  )
  {
    fail('keys maps aliases to key names')
  }
  if (
    !profile.cameraVariables.every(strings) ||
    !strings(profile.summaryVariables)
  )
  {
    fail('cameraVariables & summaryVariables hold variable names')
  }
  return profile
}

export function tapePageProfile(profile: ReplayProfileV1): TapePageProfileV1
{
  return {
    ...profile,
    extensions: profile.extensions.map(({ id, url, route }) => ({
      id,
      url,
      route,
    })),
  }
}
