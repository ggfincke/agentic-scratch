// packages/runner/src/browser/tape.ts
// input tape schema, its per-tick event form & the seeded, hashing & exact-json helpers node & page share

export type TapeScalarV1 = number | string | boolean

export interface TapeKeyHoldV1
{
  key: string
  from: number
  to: number
}

export interface TapeSetInputV1
{
  tick: number
  set: Record<string, TapeScalarV1>
}

export interface TapePadStateV1
{
  buttons?: Record<string, boolean | number>
  axes?: Record<string, number>
}

export interface TapePadInputV1
{
  tick: number
  pad: TapePadStateV1
}

export type TapeInputV1 = TapeKeyHoldV1 | TapeSetInputV1 | TapePadInputV1

// a recorded input tape: ticks are 60 hz tape ticks numbered from 1
export interface TapeV1
{
  schemaVersion: 1
  ticks: number
  inputs: TapeInputV1[]
  localStorage?: Record<string, unknown>
  expect?: Record<string, Record<string, number | string>>
}

export type TapeEventV1 =
  | { key: string; down: boolean }
  | {
      pad: {
        buttons: Record<string, boolean | number>
        axes: Record<string, number>
      }
    }
  | { set: Record<string, TapeScalarV1> }

// a tape as each tick applies it, names already the archive's own
export interface TapeEventsV1
{
  ticks: number
  events: Record<string, TapeEventV1[]>
  localStorage?: Record<string, unknown>
  expect: Record<string, Record<string, number | string>>
}

export interface NormalizeTapeOptionsV1
{
  // tape key aliases (e.g. left -> ArrowLeft); any other key passes through
  keys?: Record<string, string>
  padButtons?: number
  padAxes?: number
  // the bound a long tape may not pass
  maxTicks?: number
  maxEvents?: number
  // new variable name -> the archive's old one, for an archive older than a rename
  renameVariables?: Record<string, string>
}

export const DEFAULT_TAPE_KEYS: Readonly<Record<string, string>> =
  Object.freeze({
    left: 'ArrowLeft',
    right: 'ArrowRight',
    up: 'ArrowUp',
    down: 'ArrowDown',
    space: ' ',
    enter: 'Enter',
  })
export const DEFAULT_PAD_BUTTONS = 17
export const DEFAULT_PAD_AXES = 4
export const DEFAULT_MAX_TAPE_TICKS = 60 * 60 * 60 * 6
export const DEFAULT_MAX_TAPE_EVENTS = 1_000_000

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isScalar = (value: unknown): value is TapeScalarV1 =>
  Number.isFinite(value) ||
  typeof value === 'string' ||
  typeof value === 'boolean'
const isButton = (value: unknown): boolean =>
  typeof value === 'boolean' ||
  (typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1)
const isAxis = (value: unknown): boolean =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= -1 &&
  value <= 1

function indexed(
  entries: unknown,
  count: number,
  valid: (value: unknown) => boolean
): boolean
{
  return (
    isObject(entries) &&
    Object.entries(entries).every(
      ([index, value]) =>
        /^[1-9]\d*$/.test(index) && Number(index) <= count && valid(value)
    )
  )
}

// resolves a tape name to the one an archive older than a rename declares
export function archiveNames(
  renameVariables: Record<string, string> = {}
): (name: string) => string
{
  const old = new Map<string, string>()
  for (const [from, to] of Object.entries(renameVariables))
  {
    if (old.has(to))
    {
      throw new Error(
        `Rename map variables ${old.get(to)} and ${from} both become ${to}`
      )
    }
    old.set(to, from)
  }
  return (name) => old.get(name) ?? name
}

const renamedKeys = <T>(
  object: Record<string, T>,
  name: (key: string) => string
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(object).map(([key, value]) => [name(key), value])
  )

// one input's events as [tick, event] pairs, its ticks checked by the caller
export function inputEvents(
  input: unknown,
  name: (key: string) => string,
  options: NormalizeTapeOptionsV1 = {}
): Array<[number, TapeEventV1]>
{
  if (!isObject(input)) throw new Error('A tape input must be an object')
  const fields = Object.keys(input).length
  const tickEvent = fields === 2 && Object.hasOwn(input, 'tick')
  const tick = input.tick as number
  if (Object.hasOwn(input, 'set'))
  {
    const set = input.set
    if (!tickEvent || !isObject(set))
    {
      throw new Error('A set event takes tick and a set object')
    }
    if (!Object.entries(set).every(([key, value]) => key && isScalar(value)))
    {
      throw new Error('A set event writes named scalar values')
    }
    return [
      [tick, { set: renamedKeys(set as Record<string, TapeScalarV1>, name) }],
    ]
  }
  if (Object.hasOwn(input, 'pad'))
  {
    const buttonCount = options.padButtons ?? DEFAULT_PAD_BUTTONS
    const axisCount = options.padAxes ?? DEFAULT_PAD_AXES
    if (!tickEvent || !isObject(input.pad))
    {
      throw new Error('A pad event takes tick and a pad object')
    }
    const { buttons = {}, axes = {}, ...rest } = input.pad
    if (
      Object.keys(rest).length ||
      !indexed(buttons, buttonCount, isButton) ||
      !indexed(axes, axisCount, isAxis)
    )
    {
      throw new Error(
        `A pad event takes buttons (1..${buttonCount}: true, false or 0..1) and axes (1..${axisCount}: -1..1)`
      )
    }
    return [
      [
        tick,
        {
          pad: {
            buttons: buttons as Record<string, boolean | number>,
            axes: axes as Record<string, number>,
          },
        },
      ],
    ]
  }
  if (
    fields !== 3 ||
    !Object.hasOwn(input, 'from') ||
    !Object.hasOwn(input, 'to') ||
    typeof input.key !== 'string' ||
    !input.key
  )
  {
    throw new Error('A key hold takes a nonempty key, from and to')
  }
  const from = input.from as number
  const to = input.to as number
  if (!(to > from)) throw new Error('A key hold must release after it presses')
  const keys = options.keys ?? DEFAULT_TAPE_KEYS
  const key = Object.hasOwn(keys, input.key) ? keys[input.key]! : input.key
  return [
    [from, { key, down: true }],
    [to, { key, down: false }],
  ]
}

const insideTape = (ticks: number, tick: number): boolean =>
  Number.isInteger(tick) && tick >= 1 && tick <= ticks

// a tape's expect block w/ names resolved, or a refusal when malformed
function renamedExpect(
  tape: Record<string, unknown>,
  ticks: number,
  name: (key: string) => string
): TapeEventsV1['expect']
{
  const expect = tape.expect ?? {}
  const valid =
    isObject(expect) &&
    Object.entries(expect).every(
      ([tick, names]) =>
        insideTape(ticks, Number(tick)) &&
        String(Number(tick)) === tick &&
        isObject(names) &&
        Object.values(names).every(
          (value) => typeof value === 'number' || typeof value === 'string'
        )
    )
  if (!valid)
  {
    throw new Error(
      `A tape's expect maps ticks in 1..${ticks} to {name: number or string}`
    )
  }
  return Object.fromEntries(
    Object.entries(expect as TapeEventsV1['expect']).map(([tick, names]) => [
      tick,
      renamedKeys(names, name),
    ])
  )
}

// charges added events against a run's cumulative event bound, refusing before anything is scheduled
export function chargeTapeEvents(
  count: number,
  added: number,
  maxEvents = DEFAULT_MAX_TAPE_EVENTS
): number
{
  const total = count + added
  if (total > maxEvents)
  {
    throw new Error(`Tape holds more than ${maxEvents} events`)
  }
  return total
}

// every scheduled event in a per-tick tape, each counted once
export function countTapeEvents(tape: TapeEventsV1): number
{
  let count = 0
  for (const list of Object.values(tape.events)) count += list.length
  return count
}

// validates a schema v1 tape & lays its events out by tick, in input order
export function normalizeTape(
  tape: unknown,
  options: NormalizeTapeOptionsV1 = {}
): TapeEventsV1
{
  const name = archiveNames(options.renameVariables)
  const maxTicks = options.maxTicks ?? DEFAULT_MAX_TAPE_TICKS
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_TAPE_EVENTS
  if (
    !isObject(tape) ||
    tape.schemaVersion !== 1 ||
    !Number.isInteger(tape.ticks) ||
    (tape.ticks as number) < 1 ||
    !Array.isArray(tape.inputs)
  )
  {
    throw new Error(
      'Tape needs schemaVersion 1, positive integer ticks and an inputs array'
    )
  }
  const ticks = tape.ticks as number
  if (ticks > maxTicks)
  {
    throw new Error(`Tape runs ${ticks} ticks, past the ${maxTicks} bound`)
  }
  const events: Record<string, TapeEventV1[]> = {}
  let count = 0
  for (const input of tape.inputs)
  {
    for (const [tick, event] of inputEvents(input, name, options))
    {
      if (!insideTape(ticks, tick))
      {
        throw new Error(`Tape event tick outside 1..${ticks}`)
      }
      count = chargeTapeEvents(count, 1, maxEvents)
      ;(events[tick] ??= []).push(event)
    }
  }
  if (tape.localStorage !== undefined && !isObject(tape.localStorage))
  {
    throw new Error("A tape's localStorage is a JSON object of saved values")
  }
  return {
    ticks,
    events,
    ...(tape.localStorage === undefined
      ? {}
      : { localStorage: tape.localStorage as Record<string, unknown> }),
    expect: renamedExpect(tape, ticks, name),
  }
}

// checks a per-tick event list arriving outside a tape (a live injection)
export function validateEvents(
  value: unknown,
  options: NormalizeTapeOptionsV1 = {}
): TapeEventV1[]
{
  if (!Array.isArray(value)) throw new Error('Events must be an array')
  return value.map((event) =>
  {
    if (!isObject(event)) throw new Error('An event must be an object')
    if ('key' in event)
    {
      if (
        Object.keys(event).length !== 2 ||
        typeof event.key !== 'string' ||
        !event.key ||
        typeof event.down !== 'boolean'
      )
      {
        throw new Error('A key event takes a nonempty key and down')
      }
      const keys = options.keys ?? DEFAULT_TAPE_KEYS
      const key = Object.hasOwn(keys, event.key) ? keys[event.key]! : event.key
      return { key, down: event.down }
    }
    const tagged = { tick: 1, ...event }
    const parsed = inputEvents(tagged, (key) => key, options)
    if (parsed.length !== 1) throw new Error('Unknown event')
    return parsed[0]![1]
  })
}

const PER_TICK_FIELDS = new Set(['ticks', 'events', 'expect', 'localStorage'])

// validates an already per-tick tape (a trace's effective tape) under the same bounds & event charge as schema v1
export function normalizeTapeEvents(
  tape: unknown,
  options: NormalizeTapeOptionsV1 = {}
): TapeEventsV1
{
  const maxTicks = options.maxTicks ?? DEFAULT_MAX_TAPE_TICKS
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_TAPE_EVENTS
  if (
    !isObject(tape) ||
    !Object.keys(tape).every((key) => PER_TICK_FIELDS.has(key)) ||
    !Number.isInteger(tape.ticks) ||
    (tape.ticks as number) < 1 ||
    !isObject(tape.events)
  )
  {
    throw new Error(
      'A per-tick tape is {ticks, events, expect?, localStorage?}'
    )
  }
  const ticks = tape.ticks as number
  if (ticks > maxTicks)
  {
    throw new Error(`Tape runs ${ticks} ticks, past the ${maxTicks} bound`)
  }
  const events: Record<string, TapeEventV1[]> = {}
  let count = 0
  for (const [tick, list] of Object.entries(tape.events))
  {
    if (!insideTape(ticks, Number(tick)) || String(Number(tick)) !== tick)
    {
      throw new Error(`Tape event tick outside 1..${ticks}`)
    }
    // * the length is charged before the list is expanded, so an oversized list never validates
    count = chargeTapeEvents(
      count,
      Array.isArray(list) ? list.length : 0,
      maxEvents
    )
    events[tick] = validateEvents(list, options)
  }
  if (tape.localStorage !== undefined && !isObject(tape.localStorage))
  {
    throw new Error("A tape's localStorage is a JSON object of saved values")
  }
  return {
    ticks,
    events,
    ...(tape.localStorage === undefined
      ? {}
      : { localStorage: tape.localStorage as Record<string, unknown> }),
    expect: renamedExpect(tape, ticks, (key) => key),
  }
}

// a key transition schema v1 cannot hold: a press & release on one tick, or a press whose release would pass the
// tick or event bound
export interface TapeUnrepresentedV1
{
  key: string
  tick: number
  reason: 'same-tick' | 'held-past-bound'
}

export interface TapeFromEventsV1
{
  tape: TapeV1
  // left out of tape, so its holds never stretch input into another frame
  unrepresented: TapeUnrepresentedV1[]
}

// a schema v1 tape that replays the given per-tick events: key presses pair up into holds, a press still held at the
// end holds one tick past it (so the last tick keeps it down), & a release w/ no press is dropped as the stub
// keyboard ignores it; see TapeFromEventsV1.unrepresented for what v1 cannot express
export function tapeFromEvents(
  events: TapeEventsV1,
  bounds: Pick<NormalizeTapeOptionsV1, 'maxTicks' | 'maxEvents'> = {}
): TapeFromEventsV1
{
  const maxTicks = bounds.maxTicks ?? DEFAULT_MAX_TAPE_TICKS
  const maxEvents = bounds.maxEvents ?? DEFAULT_MAX_TAPE_EVENTS
  const inputs: TapeInputV1[] = []
  const unrepresented: TapeUnrepresentedV1[] = []
  const held = new Map<string, number>()
  const ticks = Object.keys(events.events)
    .map(Number)
    .sort((a, b) => a - b)
  for (const tick of ticks)
  {
    for (const event of events.events[tick] ?? [])
    {
      if ('set' in event) inputs.push({ tick, set: { ...event.set } })
      else if ('pad' in event)
      {
        inputs.push({
          tick,
          pad: {
            buttons: { ...event.pad.buttons },
            axes: { ...event.pad.axes },
          },
        })
      }
      else if (event.down)
      {
        if (!held.has(event.key)) held.set(event.key, tick)
      }
      else if (held.get(event.key) === tick)
      {
        unrepresented.push({ key: event.key, tick, reason: 'same-tick' })
        held.delete(event.key)
      }
      else if (held.has(event.key))
      {
        inputs.push({ key: event.key, from: held.get(event.key)!, to: tick })
        held.delete(event.key)
      }
    }
  }
  // a held key's release is one more v1 event than its per-tick press, so each is charged before it lands
  let count = inputs.reduce((sum, input) => sum + ('key' in input ? 2 : 1), 0)
  const fits = events.ticks < maxTicks
  let last = events.ticks
  for (const [key, from] of held)
  {
    if (fits && count + 2 <= maxEvents)
    {
      last = events.ticks + 1
      inputs.push({ key, from, to: last })
      count += 2
    }
    else unrepresented.push({ key, tick: from, reason: 'held-past-bound' })
  }
  return {
    tape: {
      schemaVersion: 1,
      ticks: last,
      inputs,
      ...(events.localStorage === undefined
        ? {}
        : { localStorage: events.localStorage }),
      ...(Object.keys(events.expect).length ? { expect: events.expect } : {}),
    },
    unrepresented,
  }
}

// mulberry32, the seeded generator for Math.random & refresh jitter
export function seededRandom(seed: number): () => number
{
  let state = seed
  return () =>
  {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// 32-bit fnv-1a over utf-16 code units
export function fnv1a(text: string, seed = 0x811c9dc5): number
{
  let h = seed
  for (let i = 0; i < text.length; i++)
  {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// a typed list fingerprint, so 1 & '1' differ
export function listHash(items: readonly unknown[]): string
{
  let h = 0x811c9dc5
  for (const item of items)
  {
    h = fnv1a((typeof item === 'number' ? 'n' : 's') + item + '\u0000', h)
  }
  return (h >>> 0).toString(16) + ':' + items.length
}

// * plain json turns -0, NaN & the infinities into 0 or null; exact json writes such a number as a NUL-led tagged
//   string & escapes a string that already starts w/ NUL by one more
const NUL = '\u0000'
const exactReplacer = (_key: string, value: unknown): unknown =>
{
  if (typeof value === 'number')
  {
    if (Number.isFinite(value) && !Object.is(value, -0)) return value
    return NUL + '#' + (Object.is(value, -0) ? '-0' : String(value))
  }
  return typeof value === 'string' && value.startsWith(NUL)
    ? NUL + value
    : value
}
const exactReviver = (_key: string, value: unknown): unknown =>
{
  if (typeof value !== 'string' || !value.startsWith(NUL)) return value
  if (value[1] === '#')
  {
    return value === NUL + '#-0' ? -0 : Number(value.slice(2))
  }
  return value.slice(1)
}

export function exactJson(value: unknown): string
{
  return JSON.stringify(value, exactReplacer)
}

export function parseExactJson(text: string): unknown
{
  return JSON.parse(text, exactReviver)
}
