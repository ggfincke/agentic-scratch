// packages/runner/src/browser/tape-trace.ts
// the tape page's api & trace shapes, plus folding, expectation & first-difference checks over streamed rows

import type { TapeEventsV1, TapeEventV1 } from './tape.js'
import { exactJson } from './tape.js'

export type TapeClockV1 = 'real' | 'tick'
export type TapeTraceValueV1 = number | string

// one trace row, labelled by the tape tick its step ends on; v & l hold only what changed since the previous row
export interface TapeRowV1
{
  t: number
  v?: Record<string, TapeTraceValueV1>
  l?: Record<string, string>
  // render & picture fingerprints (absent on midframe rows)
  r?: string
  p?: string
  // sampled canvas sha-256 prefix & the render camera's fractional x & y
  s?: string
  c?: Array<number | null>
  // a midframe row: a display-rate tick that ended inside a frame
  m?: 1
}

export interface TapeStateV1
{
  vars: Record<string, TapeTraceValueV1>
  lists: Record<string, string>
}

// the TurboWarp settings an archive's stage comment names
export interface TapeArchiveSettingsV1
{
  width: number
  height: number
  framerate: number
  [key: string]: unknown
}

export interface TapeStartOptionsV1
{
  // sprites left out of render & picture rows & clone counts
  ignoreTargets?: string[]
  // probe-only 'Sprite.variable' scalars
  locals?: string[]
  // sprites whose sound starts become probe-only scalars
  sounds?: string[]
  // hash the canvas on every row whose tick divides by this
  snapshot?: number
  // keep the canvas of the first row at or past this tick as a png data url
  dumpTick?: number | null
  // hold sampled canvases' pixels until released
  keep?: boolean
  // a display-rate archive's frame rate & jitter seed
  refresh?: number
  jitter?: number | null
  // a display-rate archive also records a row at each tick that ends mid-frame
  midframe?: boolean
  // old sprite & variable names -> new, so rows read in the new vocabulary
  rename?: {
    targets?: Record<string, string>
    variables?: Record<string, string>
  }
  // Math.random's seed; the profile's when absent
  randomSeed?: number
}

export type TapeStopOpV1 = '==' | '!=' | '<' | '<=' | '>' | '>='

// a stop condition on a traced scalar, checked after every recorded row
export interface TapeStopWhenV1
{
  name: string
  op: TapeStopOpV1
  value: TapeTraceValueV1
}

export interface TapeAdvanceOptionsV1
{
  until: number
  stopWhen?: TapeStopWhenV1[]
}

export interface TapeAdvanceV1
{
  tick: number
  done: boolean
  // the condition that ended the advance early, if any
  stopped: TapeStopWhenV1 | null
  rows: TapeRowV1[]
}

export interface TapeSoundEventV1
{
  owner: string
  name: string | undefined
  beforeTick: number
  audioTime: number | undefined
  id: number
  after?: number
  waited?: boolean
  ended?: boolean
  settledBeforeTick?: number
  settledAudioTime?: number
  rejected?: boolean
}

export interface TapeFinishV1
{
  initial: TapeStateV1
  ticks: TapeRowV1[]
  // the tape tick the run actually stepped to (0 before any step), which an early stop leaves short of the tape
  endpoint: number
  clock: TapeClockV1
  refresh?: number
  jitter?: number | null
  frames?: number
  ticksPerStep?: number
  pen: boolean
  extensions: { loaded: string[]; securityManager: boolean }
  elapsedMs: number
  soundEvents?: TapeSoundEventV1[]
  snapshot?: {
    every: number
    samples: number
    canvas: [number, number]
    hq: boolean
    dump: string | null
  }
}

export interface TapePixelsV1
{
  width: number
  height: number
  data: string
}

// the page's api, installed as window.scratchAgentTape
export interface TapePageApiV1
{
  ready: true
  clock: TapeClockV1
  settings: TapeArchiveSettingsV1
  // nondeterministic reads the scan found (empty unless the page allowed them)
  refusals: string[]
  start(arg: { tape: TapeEventsV1; options: TapeStartOptionsV1 }): TapeStateV1
  // events for a tick not yet applied, the next one by default
  inject(arg: { tick?: number; events: TapeEventV1[] }): { tick: number }
  // a key press at a tick not yet applied & its release ticks later, both checked before either lands
  hold(arg: { key: string; ticks: number; tick?: number }): {
    from: number
    to: number
  }
  advance(arg: TapeAdvanceOptionsV1): Promise<TapeAdvanceV1>
  finish(): TapeFinishV1
  ran(): number
  pixels(tick: number): TapePixelsV1 | null
  canvas(): { url: string; width: number; height: number }
  release(upTo: number): void
  renderRows(tick: number): string[] | null
  pictureRows(tick: number): string[] | null
  read(names?: string[]): Record<string, TapeTraceValueV1>
  storage(): Record<string, unknown> | null
  padState(): { buttons: number[]; axes: number[] }
}

export type TapePageMethodV1 = Exclude<
  keyof TapePageApiV1,
  'ready' | 'clock' | 'settings' | 'refusals'
>

// what a trace's exact replay must match: the effective replay config & the page, browser & extension pins
export interface TapeTraceIdentityV2
{
  // sha-256 of the key-sorted effective profile, extension pins included & local file paths left out
  config: string
  page: string
  browser: string
  // extension id -> pinned sha-256
  extensions: Record<string, string>
}

// a streamed trace file: one header line, then rows, then one end line
export interface TapeTraceHeaderV2
{
  kind: 'header'
  version: 2
  profile: string
  identity: TapeTraceIdentityV2
  archive: { path: string | null; sha256: string }
  clock: TapeClockV1
  settings: TapeArchiveSettingsV1
  tape: TapeEventsV1
  options: TapeStartOptionsV1
  localStorage: Record<string, unknown> | null
  scale: number | null
  initial: TapeStateV1
}

export interface TapeExpectResultV1
{
  checked: number
  mismatches: Array<{
    tick: number
    name: string
    expected: TapeTraceValueV1
    actual: TapeTraceValueV1 | null
    at: number | null
  }>
}

export interface TapeTraceEndV2
{
  kind: 'end'
  rows: number
  lastTick: number
  // the realized stop tick a replay drives to; tape.ticks stays the planned horizon
  endpoint: number
  // the tape as run, live injections included, for exact replay
  tape: TapeEventsV1
  finish: Omit<TapeFinishV1, 'ticks' | 'initial' | 'endpoint'>
  traceSha256: string
  finalState: Record<string, TapeTraceValueV1>
  storage: Record<string, unknown> | null
  externalRequests: number
  expect: TapeExpectResultV1
}

// folds a row's changes into a running state
export function foldRow(state: TapeStateV1, row: TapeRowV1): TapeStateV1
{
  if (row.v) Object.assign(state.vars, row.v)
  if (row.l) Object.assign(state.lists, row.l)
  return state
}

// a tape's expectations, each read at the first row at or past its tick; fed rows in order
export class TapeExpectChecker
{
  private readonly pending: Array<[number, Record<string, number | string>]>
  private readonly state: Record<string, TapeTraceValueV1>
  readonly result: TapeExpectResultV1 = { checked: 0, mismatches: [] }

  constructor(tape: TapeEventsV1, initial: TapeStateV1)
  {
    this.pending = Object.entries(tape.expect)
      .map(([tick, names]): [number, Record<string, number | string>] => [
        Number(tick),
        names,
      ])
      .sort((a, b) => a[0] - b[0])
    this.state = { ...initial.vars }
  }

  // settles every expectation whose tick this row reaches
  row(row: TapeRowV1): void
  {
    Object.assign(this.state, row.v)
    while (this.pending.length && this.pending[0]![0] <= row.t)
    {
      this.check(this.pending.shift()!, row.t)
    }
  }

  // expectations past the last row find no value
  end(): TapeExpectResultV1
  {
    for (const entry of this.pending.splice(0)) this.check(entry, null)
    return this.result
  }

  private check(
    [tick, names]: [number, Record<string, number | string>],
    at: number | null
  ): void
  {
    for (const [name, expected] of Object.entries(names))
    {
      this.result.checked++
      const actual = at === null ? null : (this.state[name] ?? null)
      if (!Object.is(actual, expected))
      {
        this.result.mismatches.push({ tick, name, expected, actual, at })
      }
    }
  }
}

// the first field two rows of the same tick disagree on, or null when they are equal
export function firstRowDifference(
  expected: TapeRowV1,
  actual: TapeRowV1
): { tick: number; field: string; expected: unknown; actual: unknown } | null
{
  if (exactJson(expected) === exactJson(actual)) return null
  const tick = expected.t
  if (expected.t !== actual.t)
  {
    return { tick, field: 't', expected: expected.t, actual: actual.t }
  }
  for (const key of ['v', 'l'] as const)
  {
    const left = expected[key] ?? {}
    const right = actual[key] ?? {}
    for (const name of new Set([...Object.keys(left), ...Object.keys(right)]))
    {
      if (!Object.is(left[name], right[name]))
      {
        return {
          tick,
          field: `${key}.${name}`,
          expected: left[name] ?? null,
          actual: right[name] ?? null,
        }
      }
    }
  }
  for (const key of ['r', 'p', 's', 'c', 'm'] as const)
  {
    if (exactJson(expected[key]) !== exactJson(actual[key]))
    {
      return {
        tick,
        field: key,
        expected: expected[key] ?? null,
        actual: actual[key] ?? null,
      }
    }
  }
  return { tick, field: 'row', expected, actual }
}

// a stop condition holds for a traced value (numbers compare numerically, else as strings)
export function stopHolds(
  condition: TapeStopWhenV1,
  value: TapeTraceValueV1 | undefined
): boolean
{
  if (value === undefined) return false
  const numeric =
    typeof condition.value === 'number' &&
    value !== '' &&
    Number.isFinite(Number(value))
  const left: number | string = numeric ? Number(value) : String(value)
  const right: number | string = numeric
    ? (condition.value as number)
    : String(condition.value)
  switch (condition.op)
  {
    case '==':
      return left === right
    case '!=':
      return left !== right
    case '<':
      return left < right
    case '<=':
      return left <= right
    case '>':
      return left > right
    case '>=':
      return left >= right
  }
}
