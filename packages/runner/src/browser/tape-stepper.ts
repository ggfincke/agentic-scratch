// packages/runner/src/browser/tape-stepper.ts
// the deterministic tape core: stub pad, archive load, determinism scan & the tape-tick stepper over one scaffolding vm

import type { TapeArchiveSettingsV1, TapeClockV1 } from './tape-trace.js'
import type { TapePageProfileV1 } from './tape-profile.js'
import { MAX_TAPE_STAGE_SIDE } from './tape-profile.js'
import type { TapeEventV1 } from './tape.js'
import { seededRandom } from './tape.js'

// a tape tick is one step of the tick-rate archive (a tick, or a step spent starting up or waiting inside a tick);
// the stepper names the tape tick each step ends on, per clock
// * the gamepad extension polls the stub pad once per step, so at a display rate a mid-frame pad event lands next frame

export interface TapeVariable
{
  id: string
  name: string
  type: string
  value: unknown
}

export interface TapeTarget
{
  id: string
  isStage: boolean
  isOriginal: boolean
  visible: boolean
  x: number
  y: number
  direction: number
  size: number
  currentCostume: number
  rotationStyle: string
  drawableID: number
  effects: Record<string, number>
  variables: Record<string, TapeVariable>
  comments?: Record<string, { text: string }>
  sprite: {
    clones: unknown[]
    sounds: Array<{ soundId: string; name: string }>
    soundBank?: TapeSoundBank
  }
  getName(): string
  getLayerOrder(): number
  getCostumes(): Array<{
    assetId: string
    rotationCenterX: number
    rotationCenterY: number
    bitmapResolution: number
  }>
}

export interface TapeSoundBank
{
  playSound(target: TapeTarget, soundId: string): Promise<unknown> | undefined
  getSoundPlayer(soundId: string): TapeSoundPlayer | undefined
}

export interface TapeSoundPlayer
{
  onEnded: (this: TapeSoundPlayer) => unknown
}

export interface TapeRenderer
{
  dirty: boolean
  draw(): void
  gl: WebGLRenderingContext
  useHighQualityRender: boolean
  _allDrawables: Array<
    | {
        clipbox?: {
          x_min: number
          y_min: number
          x_max: number
          y_max: number
        }
      }
    | undefined
  >
}

export interface TapeRuntime
{
  targets: TapeTarget[]
  stageWidth: number
  stageHeight: number
  currentStepTime: number
  compilerOptions: { enabled: boolean }
  sequencer: { timer: unknown }
  ioDevices: {
    clock: { projectTimer(): number; resetProjectTimer(): void }
  }
  renderer: TapeRenderer
  audioEngine?: { audioContext?: { currentTime: number } }
  ext_pen?: {
    _stamp(target: TapeTarget): void
    clear(): void
  }
  _primitives: Record<
    string,
    (args: unknown, util: { thread: object }) => unknown
  >
  _step(): void
  getTargetForStage(): TapeTarget
}

export interface TapeVm
{
  runtime: TapeRuntime
  extensionManager: {
    _loadedExtensions: Map<string, unknown>
    securityManager: { rewriteExtensionURL(url: string): string }
  }
  setTurboMode(enabled: boolean): void
  setLocale(locale: string): Promise<unknown>
  postIOData(device: string, data: unknown): void
  greenFlag(): void
  toJSON(): string
}

export interface TapeScaffolding
{
  shouldConnectPeripherals: boolean
  editableLists: boolean
  vm: TapeVm
  setup(): void
  appendTo(element: HTMLElement): void
  relayout(): void
  loadProject(data: ArrayBuffer): Promise<void>
  setExtensionSecurityManager(manager: {
    getSandboxMode(url: string): string
    canLoadExtensionFromProject(url: string): boolean
    rewriteExtensionURL(url: string): string
  }): void
}

export type TapeScaffoldingCtor = new () => TapeScaffolding

// the stub pad the gamepad extension reads: absent until a tape's first pad event, then the buttons & axes set
export interface TapePad
{
  state: {
    connected: boolean
    buttons: number[]
    axes: number[]
    timestamp: number
  }
  reset(): void
  // the browser's own getGamepads, kept reachable for a recorder
  native: () => Array<Gamepad | null>
}

export function installTapePad(profile: TapePageProfileV1): TapePad
{
  const native =
    typeof navigator.getGamepads === 'function'
      ? navigator.getGamepads.bind(navigator)
      : () => []
  const state = {
    connected: false,
    buttons: [] as number[],
    axes: [] as number[],
    timestamp: 0,
  }
  const reset = (): void =>
  {
    Object.assign(state, {
      connected: false,
      buttons: Array(profile.pad.buttons).fill(0),
      axes: Array(profile.pad.axes).fill(0),
      timestamp: 0,
    })
  }
  reset()
  const view = () => ({
    id: profile.pad.id,
    index: 0,
    connected: true,
    mapping: 'standard',
    timestamp: state.timestamp,
    axes: [...state.axes],
    buttons: state.buttons.map((value) => ({
      pressed: value > 0,
      touched: value > 0,
      value,
    })),
  })
  Object.defineProperty(navigator, 'getGamepads', {
    configurable: true,
    value: () => [state.connected ? view() : null, null, null, null],
  })
  return { state, reset, native }
}

// a project may load only the listed extension urls, unsandboxed, from their local routes
export function tapeSecurityManager(profile: TapePageProfileV1)
{
  const routeOf = (url: string) =>
    profile.extensions.find((entry) => entry.url === url)?.route
  return {
    getSandboxMode: () => 'unsandboxed',
    canLoadExtensionFromProject: (url: string) => routeOf(url) !== undefined,
    rewriteExtensionURL: (url: string) => routeOf(url) ?? url,
  }
}

// an archive the page refuses before running it (bad settings or block ancestry); the page reports its message
export class TapeArchiveError extends Error
{
  readonly code = 'archive_invalid'
}

// the settings json before the marker on the one stage comment line ending in it; several are refused, & none is
// refused unless the profile names default settings (an ordinary project TurboWarp never configured)
export function tapeArchiveSettings(
  stage: Pick<TapeTarget, 'comments'>,
  marker: string,
  defaults: TapeArchiveSettingsV1 | null = null
): TapeArchiveSettingsV1
{
  const lines = Object.values(stage.comments ?? {})
    .flatMap((comment) => comment.text.split('\n'))
    .filter((line) => line.endsWith(marker))
  if (lines.length === 0 && defaults) return { ...defaults }
  if (lines.length !== 1)
  {
    throw new TapeArchiveError(
      `Archive stage holds ${lines.length} TurboWarp settings lines; a built archive holds exactly one`
    )
  }
  const parsed: unknown = JSON.parse(lines[0]!.slice(0, -marker.length))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
  {
    throw new TapeArchiveError('Archive settings line is not a json object')
  }
  // a hand-written TurboWarp line may leave out fields its defaults cover
  const settings = (
    defaults ? { ...defaults, ...parsed } : parsed
  ) as TapeArchiveSettingsV1
  const side = (value: unknown) =>
    Number.isInteger(value) &&
    (value as number) > 0 &&
    (value as number) <= MAX_TAPE_STAGE_SIDE
  // * 0 is the display-rate clock; a negative rate would step the fixed clock backwards
  if (
    !side(settings.width) ||
    !side(settings.height) ||
    typeof settings.framerate !== 'number' ||
    !Number.isFinite(settings.framerate) ||
    settings.framerate < 0
  )
  {
    throw new TapeArchiveError(
      `Archive settings need width & height of 1 to ${MAX_TAPE_STAGE_SIDE} and a framerate of 0 or more`
    )
  }
  return settings
}

// framerate 0 runs the display-rate clock the profile's displayClock keeps; any other rate is a fixed clock
export const tapeClockOf = (settings: TapeArchiveSettingsV1): TapeClockV1 =>
  settings.framerate === 0 ? 'tick' : 'real'

// loads archive bytes into a scaffolding vm on app at the archive's own size, compiler on & turbo off
export async function loadTapeArchive(
  Scaffolding: TapeScaffoldingCtor,
  bytes: ArrayBuffer,
  app: HTMLElement,
  profile: TapePageProfileV1
): Promise<{ vm: TapeVm; settings: TapeArchiveSettingsV1 }>
{
  const scaffold = new Scaffolding()
  scaffold.shouldConnectPeripherals = false
  scaffold.editableLists = false
  scaffold.setup()
  scaffold.setExtensionSecurityManager(tapeSecurityManager(profile))
  scaffold.appendTo(app)
  const vm = scaffold.vm
  vm.runtime.compilerOptions.enabled = true
  vm.setTurboMode(false)
  await vm.setLocale('en-US')
  await scaffold.loadProject(bytes)
  const settings = tapeArchiveSettings(
    vm.runtime.getTargetForStage(),
    profile.settingsMarker,
    profile.defaultSettings
  )
  if (
    vm.runtime.stageWidth !== settings.width ||
    vm.runtime.stageHeight !== settings.height
  )
  {
    throw new Error('Archive did not establish the viewport its settings name')
  }
  app.style.width = settings.width + 'px'
  app.style.height = settings.height + 'px'
  scaffold.relayout()
  return { vm, settings }
}

// * a run is reproducible only when no script reads randomness, the wall clock or calendar, the mouse or a timed
//   wait; only the active display-rate clock's own procedures may read the project timer, which the stepper drives
export const NONDETERMINISTIC_OPCODES: ReadonlySet<string> = new Set([
  'operator_random',
  'sensing_current',
  'sensing_dayssince2000',
  'sensing_mousex',
  'sensing_mousey',
  'sensing_mousedown',
  'control_wait',
  'sensing_timer',
])
const LIST_WRITES = new Set([
  'data_addtolist',
  'data_deleteoflist',
  'data_deletealloflist',
  'data_insertatlist',
  'data_replaceitemoflist',
])

interface ProjectBlock
{
  opcode: string
  parent?: string | null
  inputs: Record<string, unknown[] | undefined>
  fields: Record<string, unknown[] | undefined>
  mutation?: { proccode?: string }
}

type ProjectBlocks = Record<string, ProjectBlock | unknown[]>

// the script top above block, walking each parent once; a missing, non-block or repeated parent refuses the archive
function scriptTop(
  target: { name: string; blocks: ProjectBlocks },
  block: ProjectBlock
): ProjectBlock
{
  const seen = new Set<string>()
  let top = block
  while (top.parent)
  {
    const id = top.parent
    const parent = Object.hasOwn(target.blocks, id)
      ? target.blocks[id]
      : undefined
    if (
      seen.has(id) ||
      !parent ||
      typeof parent !== 'object' ||
      Array.isArray(parent)
    )
    {
      throw new TapeArchiveError(
        `Archive block ancestry in ${target.name} has a ${seen.has(id) ? 'cycle' : 'missing parent'} at ${id}`
      )
    }
    seen.add(id)
    top = parent
  }
  return top
}

// the refusal a nondeterministic block earns, or null for a display-rate clock procedure's timer read
function nondeterministicUse(
  target: { name: string; blocks: ProjectBlocks },
  block: ProjectBlock,
  timerProcedures: ReadonlySet<string>
): string | null
{
  const top = scriptTop(target, block)
  const prototype =
    top.opcode === 'procedures_definition'
      ? top.inputs?.custom_block?.[1]
      : undefined
  const definition =
    typeof prototype === 'string' && Object.hasOwn(target.blocks, prototype)
      ? target.blocks[prototype]
      : undefined
  const procedure =
    definition && !Array.isArray(definition)
      ? (definition.mutation?.proccode ?? null)
      : null
  if (
    block.opcode === 'sensing_timer' &&
    procedure !== null &&
    timerProcedures.has(procedure)
  )
  {
    return null
  }
  return `${block.opcode} in ${target.name}${procedure ? ` (${procedure})` : ''}`
}

// the list fields written by any block & every nondeterministic read, in one walk of the project's blocks; the timer
// exemption holds only under the display-rate clock, the one clock whose project timer the stepper drives
export function scanTapeArchive(
  vm: TapeVm,
  profile: TapePageProfileV1,
  clock: TapeClockV1
): { listFields: Set<string>; refusals: string[] }
{
  const listFields = new Set<string>()
  const refusals = new Set<string>()
  const timerProcedures = new Set(
    clock === 'tick' ? (profile.displayClock?.timerProcedures ?? []) : []
  )
  const project = JSON.parse(vm.toJSON()) as {
    targets: Array<{ name: string; blocks: ProjectBlocks }>
  }
  for (const target of project.targets)
  {
    for (const block of Object.values(target.blocks))
    {
      if (Array.isArray(block)) continue
      if (LIST_WRITES.has(block.opcode))
      {
        for (const part of block.fields.LIST ?? []) listFields.add(String(part))
      }
      const refusal = NONDETERMINISTIC_OPCODES.has(block.opcode)
        ? nondeterministicUse(target, block, timerProcedures)
        : null
      if (refusal) refusals.add(refusal)
    }
  }
  return { listFields, refusals: [...refusals] }
}

// promise-waiting blocks settle between frames, so each step ends at a task boundary
const channel =
  typeof MessageChannel === 'function' ? new MessageChannel() : null
export const nextTask = (): Promise<void> =>
  new Promise((resolve) =>
  {
    if (!channel)
    {
      setTimeout(resolve, 0)
      return
    }
    channel.port1.onmessage = () => resolve()
    channel.port2.postMessage(0)
  })

// a sequencer timer making each runtime step exactly one sequencer pass, the schedule TurboWarp uses whenever a frame
// redraws; TurboWarp's warp-loop stuck check reads it too & yields only past 500 ms, which it never sees
const onePassTimer = (runtime: TapeRuntime) => ({
  used: false,
  start()
  {
    this.used = false
  },
  timeElapsed()
  {
    const elapsed = this.used ? 0.75 * runtime.currentStepTime : 0
    this.used = true
    return elapsed
  },
})

// a run's live schedule: events by tick (an injection adds to it) & a midframe tick hook
export interface TapeSchedule
{
  eventsAt(tick: number): readonly TapeEventV1[] | undefined
  ticks: number
  onMidframeTick?: (tick: number) => void
}

export interface TapeStepper
{
  clock: TapeClockV1
  ticksPerStep: number | null
  stage: TapeTarget
  scalars: TapeVariable[]
  named(name: string): TapeVariable | undefined
  start(
    schedule: TapeSchedule,
    options: { refresh: number; jitter: number | null; randomSeed: number }
  ): void
  step(): number | null
  // every later step throws, so a page run loop stops at its next step; a synchronous step is not interrupted
  cancel(reason: string): void
  ran(): number
  applied(): number
  frames(): number
  padState(): { buttons: number[]; axes: number[] }
}

interface StepSession
{
  schedule: TapeSchedule
  ran: number
  applied: number
  owed: boolean
  frame: unknown
  inFrame: number
}

// a refresh-rate frame lasts its interval give or take up to this share of it
const JITTER = 0.2

// the stepper of one loaded archive: start resets the game (seeded Math.random, the stub pad, the clock) & greens the
// flag; step runs one runtime step & returns the tape tick it ends on, or null for a display-rate frame that ran none
export function createTapeStepper(
  vm: TapeVm,
  settings: TapeArchiveSettingsV1,
  profile: TapePageProfileV1,
  pad: TapePad
): TapeStepper
{
  const runtime = vm.runtime
  const tickRate = profile.tickRate
  runtime.currentStepTime = 1000 / tickRate
  runtime.sequencer.timer = onePassTimer(runtime)

  // * a display-rate archive's clock reads the project timer; the stub advances it a frame of the refresh rate
  //   (optionally jittered) per reading step, so a stalled step adds no time
  const clock = tapeClockOf(settings)
  const ticksPerStep = clock === 'real' ? tickRate / settings.framerate : null
  // * every fixed-clock step moves the tape forward by 1 to tickRate whole ticks (a framerate of at least 1)
  if (
    ticksPerStep !== null &&
    !(
      Number.isSafeInteger(ticksPerStep) &&
      ticksPerStep >= 1 &&
      ticksPerStep <= tickRate
    )
  )
  {
    throw new TapeArchiveError(
      `Archive framerate ${settings.framerate} does not divide the ${tickRate} hz tick`
    )
  }
  let cancelled: string | null = null
  let steps = 0
  let frames = 0
  let readAt = 0
  let seconds = 0
  let resetAt = 0
  let rate = tickRate
  let jitter: (() => number) | null = null
  const now = () => (jitter ? seconds : frames / rate)
  if (clock === 'tick')
  {
    runtime.ioDevices.clock.projectTimer = () =>
    {
      if (readAt !== steps)
      {
        readAt = steps
        frames++
        if (jitter) seconds += (1 + JITTER * (2 * jitter() - 1)) / rate
      }
      return now() - resetAt
    }
    runtime.ioDevices.clock.resetProjectTimer = () =>
    {
      resetAt = now()
    }
  }

  const stage = runtime.getTargetForStage()
  const scalars = Object.values(stage.variables).filter(
    (variable) => variable.type === ''
  )
  const named = (name: string) =>
    scalars.find((variable) => variable.name === name)

  // the display clock counts ticks, numbers frames & sets each frame's tick count; the stepper sees each tick end
  // when the tick variable steps up, mid-frame, so the next tick's events land before it runs
  const names = profile.displayClock
  const display =
    clock === 'tick'
      ? {
          tick: names ? named(names.tick) : undefined,
          frame: names ? named(names.frame) : undefined,
          frameTicks: names ? named(names.frameTicks) : undefined,
        }
      : null
  if (display && !(display.tick && display.frame && display.frameTicks))
  {
    throw new Error(
      "A display-rate archive needs the profile's displayClock stage variables"
    )
  }
  let session: StepSession | null = null

  function apply(s: StepSession, tick: number): void
  {
    if (tick <= s.applied || tick > s.schedule.ticks) return
    s.applied = tick
    for (const event of s.schedule.eventsAt(tick) ?? [])
    {
      if ('key' in event)
      {
        vm.postIOData('keyboard', { key: event.key, isDown: event.down })
      }
      else if ('pad' in event)
      {
        Object.assign(pad.state, { connected: true, timestamp: tick })
        for (const [index, value] of Object.entries(event.pad.buttons))
        {
          pad.state.buttons[Number(index) - 1] =
            value === true ? 1 : value === false ? 0 : value
        }
        for (const [index, value] of Object.entries(event.pad.axes))
        {
          pad.state.axes[Number(index) - 1] = value
        }
      }
      else
      {
        for (const [name, value] of Object.entries(event.set))
        {
          const variable = named(name)
          if (!variable) throw new Error(`Tape sets unknown variable ${name}`)
          variable.value = value
        }
      }
    }
  }

  // a display-rate tick just ended; a later tick of the same frame runs before control returns, so it applies now
  function ticked(s: StepSession): void
  {
    s.ran++
    const frame = display!.frame!.value
    if (frame !== s.frame)
    {
      s.frame = frame
      s.inFrame = 0
    }
    s.inFrame++
    if (s.inFrame < Number(display!.frameTicks!.value))
    {
      s.schedule.onMidframeTick?.(s.ran)
      apply(s, s.ran + 1)
    }
  }

  if (display)
  {
    const variable = display.tick!
    let tickValue = variable.value
    Object.defineProperty(variable, 'value', {
      configurable: true,
      enumerable: true,
      get: () => tickValue,
      set: (value) =>
      {
        const advanced = Number(value) === Number(tickValue) + 1
        tickValue = value
        if (advanced && session) ticked(session)
      },
    })
  }

  function start(
    schedule: TapeSchedule,
    options: { refresh: number; jitter: number | null; randomSeed: number }
  ): void
  {
    steps = frames = readAt = seconds = resetAt = 0
    rate = options.refresh
    jitter = options.jitter === null ? null : seededRandom(options.jitter)
    Math.random = seededRandom(options.randomSeed)
    pad.reset()
    session = {
      schedule,
      ran: 0,
      applied: 0,
      owed: false,
      frame: null,
      inFrame: 0,
    }
    vm.greenFlag()
  }

  function step(): number | null
  {
    const s = session
    if (!s) throw new Error('The stepper has not started')
    if (cancelled !== null) throw new Error(`Tape run cancelled: ${cancelled}`)
    if (clock === 'tick')
    {
      apply(s, s.ran + 1)
      const before = s.ran
      steps++
      runtime._step()
      const frameNow = display!.frame!.value
      const finished = frameNow === s.frame ? s.inFrame : 0
      const ticked = s.ran > before
      const frameTicks = Number(display!.frameTicks!.value)
      // a step before the clock's first frame counts as one tick, as the fixed-rate build's load steps do
      // * a clock restarting at frame 0 where the fixed-rate twin draws one more frame owes that step's tick, paid
      //   by the first frame, so rows stay aligned
      if (Number(frameNow) === 0)
      {
        if (ticked) s.owed = true
        else s.ran++
      }
      else if (s.owed && !ticked)
      {
        s.owed = false
        s.ran++
      }
      else if (finished < frameTicks) s.ran++
      return s.ran > before ? s.ran : null
    }
    const t = s.ran + ticksPerStep!
    for (let tick = s.ran + 1; tick <= t; tick++) apply(s, tick)
    runtime._step()
    s.ran = t
    return t
  }

  return {
    clock,
    ticksPerStep,
    stage,
    scalars,
    named,
    start,
    step,
    cancel: (reason) =>
    {
      cancelled ??= reason
    },
    ran: () => session?.ran ?? 0,
    applied: () => session?.applied ?? 0,
    frames: () => frames,
    padState: () => ({
      buttons: [...pad.state.buttons],
      axes: [...pad.state.axes],
    }),
  }
}
