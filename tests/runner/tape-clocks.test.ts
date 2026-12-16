// tests/runner/tape-clocks.test.ts
// fixed 30, fixed 60 & display-rate stepping apply a tape's inputs in the same logical tick order
/// <reference lib="dom" />

import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import type { TapeEventV1 } from '../../packages/runner/src/browser/tape.js'
import type { TapePageProfileV1 } from '../../packages/runner/src/browser/tape-profile.js'
import { createTapeStepper } from '../../packages/runner/src/browser/tape-stepper.js'
import type {
  TapePad,
  TapeSchedule,
  TapeTarget,
  TapeVariable,
  TapeVm,
} from '../../packages/runner/src/browser/tape-stepper.js'

const TICK_RATE = 60
// load steps spend these tape ticks before the first game tick, on every clock
const LOAD_TICKS = 2
const TICKS = 24
const nativeRandom = Math.random
after(() =>
{
  Math.random = nativeRandom
})

const PROFILE = {
  tickRate: TICK_RATE,
  pad: { buttons: 4, axes: 2, id: 'fixture pad' },
  displayClock: {
    tick: 'clock tick',
    frame: 'clock frame',
    frameTicks: 'clock frame ticks',
    timerProcedures: ['clock'],
  },
} as unknown as TapePageProfileV1

// several events per tick (order inside a tick is observable), even ticks that land mid-frame on a 2-tick clock
const TAPE: Record<number, TapeEventV1[]> = {
  3: [{ key: 'right', down: true }, { set: { speed: 2 } }],
  4: [{ pad: { buttons: { 1: true }, axes: { 2: -0.5 } } }],
  7: [
    { key: 'b', down: true },
    { key: 'b', down: false },
    { set: { speed: 5 } },
    { set: { speed: 7 } },
  ],
  8: [{ key: 'a', down: true }],
  9: [{ pad: { buttons: { 1: false }, axes: { 2: 0 } } }],
  12: [{ key: 'a', down: false }, { set: { speed: 0 } }],
  15: [{ key: 'right', down: false }],
  16: [{ key: 'right', down: true }],
  24: [{ key: 'right', down: false }],
}

interface TickView
{
  tick: number
  keys: string[]
  buttons: number[]
  axes: number[]
  speed: unknown
}

// what one run saw: per game tick input, keyboard posts & schedule reads (each w/ the last tape tick already run)
interface RunLog
{
  views: TickView[]
  io: string[]
  applies: Array<{ tick: number; after: number }>
  returns: Array<number | null>
  frameTicks: number[]
}

type Clock =
  | { framerate: 30 | 60 }
  | { framerate: 0; refresh: number; jitter: number | null }

function variable(id: string, name: string, value: unknown): TapeVariable
{
  return { id, name, type: '', value }
}

// a fake vm whose project reads the keyboard, pad & speed once per game tick; framerate 0 drives the display clock
function fakeGame(
  clock: Clock,
  log: RunLog,
  pad: TapePad
): { vm: TapeVm; ranTo: () => number }
{
  const names = PROFILE.displayClock!
  const vars = {
    tick: variable('t', names.tick, 0),
    frame: variable('f', names.frame, 0),
    frameTicks: variable('n', names.frameTicks, 0),
    speed: variable('s', 'speed', 0),
  }
  const stage = {
    variables: Object.fromEntries(Object.values(vars).map((v) => [v.id, v])),
  } as unknown as TapeTarget
  const keys = new Set<string>()
  let ranTo = 0
  let loadSteps = 0
  let done = 0
  const gameTick = () =>
  {
    ranTo++
    log.views.push({
      tick: ranTo,
      keys: [...keys].sort(),
      buttons: [...pad.state.buttons],
      axes: [...pad.state.axes],
      speed: vars.speed.value,
    })
  }
  const runtime = {
    currentStepTime: 0,
    sequencer: { timer: null },
    ioDevices: {
      clock: { projectTimer: () => 0, resetProjectTimer: () => undefined },
    },
    getTargetForStage: () => stage,
    _step()
    {
      if (clock.framerate !== 0)
      {
        const perStep = TICK_RATE / clock.framerate
        if (ranTo < LOAD_TICKS) ranTo += perStep
        else for (let i = 0; i < perStep; i++) gameTick()
        return
      }
      if (loadSteps < LOAD_TICKS)
      {
        loadSteps++
        ranTo++
        return
      }
      // the clock owes every tick whose time has passed; a fast refresh owes none, a slow one several
      const seconds = runtime.ioDevices.clock.projectTimer()
      const owed = Math.floor(seconds * TICK_RATE + 1e-9) - done
      vars.frame.value = Number(vars.frame.value) + 1
      vars.frameTicks.value = owed
      log.frameTicks.push(owed)
      for (let i = 0; i < owed; i++)
      {
        gameTick()
        done++
        vars.tick.value = done
      }
    },
  }
  const vm = {
    runtime,
    postIOData(_device: string, data: { key: string; isDown: boolean })
    {
      log.io.push(`${data.key}:${data.isDown ? 'down' : 'up'}@${ranTo}`)
      if (data.isDown) keys.add(data.key)
      else keys.delete(data.key)
    },
    greenFlag: () => undefined,
  } as unknown as TapeVm
  return { vm, ranTo: () => ranTo }
}

function run(clock: Clock, tape: Record<number, TapeEventV1[]>): RunLog
{
  const log: RunLog = {
    views: [],
    io: [],
    applies: [],
    returns: [],
    frameTicks: [],
  }
  const state = { connected: false, buttons: [0], axes: [0], timestamp: 0 }
  const pad: TapePad = {
    state,
    reset: () =>
      Object.assign(state, {
        connected: false,
        buttons: [0, 0, 0, 0],
        axes: [0, 0],
        timestamp: 0,
      }),
    native: () => [],
  }
  const { vm, ranTo } = fakeGame(clock, log, pad)
  const settings = { width: 480, height: 360, framerate: clock.framerate }
  const stepper = createTapeStepper(vm, settings, PROFILE, pad)
  const schedule: TapeSchedule = {
    ticks: TICKS,
    eventsAt(tick)
    {
      log.applies.push({ tick, after: ranTo() })
      return tape[tick]
    },
  }
  stepper.start(schedule, {
    refresh: clock.framerate === 0 ? clock.refresh : TICK_RATE,
    jitter: clock.framerate === 0 ? clock.jitter : null,
    randomSeed: 1,
  })
  while (stepper.ran() < TICKS)
  {
    log.returns.push(stepper.step())
    assert.ok(log.returns.length < 2000, 'stepper stalled')
  }
  log.views = log.views.filter((view) => view.tick <= TICKS)
  return log
}

const HFR: Array<{ refresh: number; jitter: number | null }> = [
  { refresh: 144, jitter: null },
  { refresh: 60, jitter: null },
  { refresh: 30, jitter: null },
  { refresh: 24, jitter: null },
  { refresh: 50, jitter: 3 },
]

// game ticks cover every tape tick after load, once each & in order
function assertCoverage(log: RunLog): void
{
  assert.deepEqual(
    log.views.map((view) => view.tick),
    Array.from({ length: TICKS - LOAD_TICKS }, (_, i) => i + LOAD_TICKS + 1)
  )
  assert.deepEqual(
    log.applies.map((entry) => entry.tick),
    Array.from({ length: TICKS }, (_, i) => i + 1)
  )
}

test('fixed 60 applies each tick of events right before that tick runs', () =>
{
  const log = run({ framerate: 60 }, TAPE)
  assertCoverage(log)
  for (const entry of log.applies) assert.equal(entry.after, entry.tick - 1)
  const at = (tick: number) => log.views.find((view) => view.tick === tick)!
  assert.deepEqual(at(3), {
    tick: 3,
    keys: ['right'],
    buttons: [0, 0, 0, 0],
    axes: [0, 0],
    speed: 2,
  })
  assert.deepEqual(at(4).buttons, [1, 0, 0, 0])
  assert.deepEqual(at(4).axes, [0, -0.5])
  assert.deepEqual(at(7).keys, ['right'])
  assert.equal(at(7).speed, 7)
  assert.deepEqual(at(8).keys, ['a', 'right'])
  assert.deepEqual(at(15).keys, [])
  assert.deepEqual(at(16).keys, ['right'])
  assert.deepEqual(log.io.slice(1, 3), ['b:down@6', 'b:up@6'])
})

test('display-rate clocks match fixed 60 across zero, one & multi-tick frames', () =>
{
  const reference = run({ framerate: 60 }, TAPE)
  for (const { refresh, jitter } of HFR)
  {
    const label = `hfr ${refresh} hz${jitter === null ? '' : ` jitter ${jitter}`}`
    const log = run({ framerate: 0, refresh, jitter }, TAPE)
    assertCoverage(log)
    assert.deepEqual(log.views, reference.views, label)
    assert.deepEqual(log.io, reference.io, label)
    assert.deepEqual(log.applies, reference.applies, label)
  }
  const zero = run({ framerate: 0, refresh: 144, jitter: null }, TAPE)
  assert.ok(zero.frameTicks.includes(0), 'refresh 144 runs zero-tick frames')
  assert.ok(zero.returns.includes(null), 'a zero-tick frame steps to null')
  const multi = run({ framerate: 0, refresh: 24, jitter: null }, TAPE)
  assert.ok(
    Math.max(...multi.frameTicks) >= 2,
    'refresh 24 runs multi-tick frames'
  )
  assert.ok(multi.frameTicks.includes(3), 'refresh 24 runs 3-tick frames')
  const jittered = run({ framerate: 0, refresh: 50, jitter: 3 }, TAPE)
  assert.ok(
    new Set(jittered.frameTicks).size >= 2,
    'jitter mixes frame lengths'
  )
})

test('fixed 30 equals fixed 60 w/ each even tick folded onto its step start', () =>
{
  const folded: Record<number, TapeEventV1[]> = {}
  for (const [tick, events] of Object.entries(TAPE))
  {
    const start = Number(tick) % 2 === 0 ? Number(tick) - 1 : Number(tick)
    folded[start] = [...(folded[start] ?? []), ...events]
  }
  const log = run({ framerate: 30 }, TAPE)
  assertCoverage(log)
  for (const entry of log.applies)
  {
    assert.equal(
      entry.after,
      entry.tick % 2 === 0 ? entry.tick - 2 : entry.tick - 1
    )
  }
  assert.ok(log.returns.every((tick) => tick !== null && tick % 2 === 0))
  const reference = run({ framerate: 60 }, folded)
  assert.deepEqual(log.views, reference.views)
  assert.deepEqual(log.io, reference.io)
})
