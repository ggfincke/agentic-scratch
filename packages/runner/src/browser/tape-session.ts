// packages/runner/src/browser/tape-session.ts
// one tape run on a loaded archive: steps it under a live schedule & traces state, sprites, stamps, sounds & canvas

import type { TapePageProfileV1 } from './tape-profile.js'
import type {
  TapeAdvanceOptionsV1,
  TapeAdvanceV1,
  TapeArchiveSettingsV1,
  TapeFinishV1,
  TapePageApiV1,
  TapePixelsV1,
  TapeRowV1,
  TapeSoundEventV1,
  TapeStartOptionsV1,
  TapeStateV1,
  TapeStopWhenV1,
  TapeTraceValueV1,
} from './tape-trace.js'
import { stopHolds } from './tape-trace.js'
import type { TapeEventsV1, TapeEventV1 } from './tape.js'
import {
  fnv1a,
  listHash,
  countTapeEvents,
  chargeTapeEvents,
  normalizeTapeEvents,
  validateEvents,
} from './tape.js'
import type {
  TapeSoundBank,
  TapeSoundPlayer,
  TapeStepper,
  TapeTarget,
  TapeVariable,
  TapeVm,
} from './tape-stepper.js'
import { nextTask } from './tape-stepper.js'

// every trace row is labelled (row.t) by the tape tick its step ends on: a 60 fps archive records every tick, a 30 fps
// one its even ticks, a display-rate one a row per step that counts a tape tick (& w/ midframe, each tick inside a frame)

const EFFECTS = [
  'color',
  'fisheye',
  'whirl',
  'pixelate',
  'mosaic',
  'brightness',
  'ghost',
]
const encode = (value: unknown): TapeTraceValueV1 =>
  typeof value === 'number' ? value : String(value)
const hex = (digest: ArrayBuffer) =>
  [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
function base64(bytes: Uint8Array): string
{
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
  {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(text)
}

interface SoundProbe
{
  count: number
  last: string
  order: number
  chains: Map<number, string[]>
}

interface PendingWait
{
  root: number
  chain: string[]
  event: TapeSoundEventV1
  settledStep: number | null
}

// a drawable as the clipping & blending extension leaves it
interface DrawableLook
{
  clipbox?: { x_min: number; y_min: number; x_max: number; y_max: number }
  blendMode?: unknown
}

// a recorded tick's picture: the stamp log it saw (a shared, append-only array) cut at count, then visible sprites
interface PictureAt
{
  stamps: string[]
  count: number
  visible: string[]
}

const PROBE_SOUND_FIELDS = ['@sound', '@soundOrder', '@soundChains']

interface RunState
{
  tape: TapeEventsV1
  events: Map<number, TapeEventV1[]>
  every: number
  dumpTick: number | null
  keep: boolean
  refresh: number
  jitterSeed: number | null
  midframe: boolean
  initial: TapeStateV1
  previous: TapeStateV1
  extra: () => Array<[string, TapeTraceValueV1]>
  rows: TapeRowV1[]
  samples: number
  hashing: Array<Promise<void>>
  kept: Map<number, { width: number; height: number; bytes: Uint8Array }>
  dump: string | null
  recorded: number
  stop: TapeStopWhenV1 | null
  stopWhen: TapeStopWhenV1[]
  began: number
}

export interface TapeSessionInput
{
  vm: TapeVm
  settings: TapeArchiveSettingsV1
  profile: TapePageProfileV1
  stepper: TapeStepper
  listFields: Set<string>
  refusals: string[]
}

// builds the page api for one loaded archive; the caller installs it as window.scratchAgentTape
export function createTapeSession(input: TapeSessionInput): TapePageApiV1
{
  const { vm, settings, profile, stepper, listFields, refusals } = input
  const runtime = vm.runtime
  const { clock, ticksPerStep, scalars, named } = stepper
  const stage = runtime.getTargetForStage()
  const lists = Object.values(stage.variables).filter(
    (variable) => variable.type === 'list'
  )
  const written = (list: TapeVariable) =>
    listFields.has(list.id) || listFields.has(list.name)
  const writtenLists = lists.filter(written)
  const fixedLists = lists.filter((list) => !written(list))
  const listValue = (list: TapeVariable) => listHash(list.value as unknown[])

  // a renamed run names sprites & sprite locals by their new names, so its rows read in the new vocabulary
  let targetNames: Record<string, string> = {}
  let variableNames: Record<string, string> = {}
  let ignoredTargets = new Set<string>()
  const nameOf = (target: TapeTarget) =>
    targetNames[target.getName()] ?? target.getName()

  // * the costume is the image drawn (asset id, rotation centre & resolution), so renamed or renumbered costumes
  //   compare equal while a swapped image or a moved centre differs
  const costumeOf = (target: TapeTarget) =>
  {
    const costume = target.getCostumes()[target.currentCostume]
    return costume
      ? `${costume.assetId}@${costume.rotationCenterX},${costume.rotationCenterY}/${costume.bitmapResolution}`
      : ''
  }
  const look = (target: TapeTarget, marker = '') =>
  {
    const drawable = runtime.renderer._allDrawables[target.drawableID] as
      DrawableLook | undefined
    const clip = drawable?.clipbox
    const fields: unknown[] = [
      nameOf(target) + marker,
      target.x,
      target.y,
      target.direction,
      target.size,
      costumeOf(target),
      ...EFFECTS.map((effect) => target.effects[effect]),
      target.rotationStyle,
    ]
    if (clip)
      fields.push('clip', clip.x_min, clip.y_min, clip.x_max, clip.y_max)
    // the blending extension's mode, left out while default so a project w/o it keeps its fingerprints
    const blend = drawable?.blendMode
    if (blend !== undefined && blend !== null && blend !== 'default')
      fields.push('blend', String(blend))
    return fields.join('|')
  }
  const visible = () =>
    runtime.targets
      .filter(
        (target) =>
          !target.isStage &&
          target.visible &&
          !ignoredTargets.has(nameOf(target))
      )
      .sort((a, b) => a.getLayerOrder() - b.getLayerOrder())
  const renderRows = () =>
    visible().map((target) => look(target, target.isOriginal ? '' : '#'))

  // a pen build stamps into the pen layer under every sprite: the picture is the stamp log since the last erase, then
  // the visible sprites back to front; compiled & interpreted stamps both reach these wrappers
  // * an erase starts a new log array & a stamp only appends, so a tick keeps its prefix by reference & count
  let stamps: string[] = []
  // fnv-1a of stamps.join('\n') so far, which a picture's hash continues instead of rehashing the log
  let stampHash = fnv1a('')
  const pen = runtime.ext_pen
  if (pen)
  {
    const stampOnce = pen._stamp.bind(pen)
    const eraseAll = pen.clear.bind(pen)
    pen._stamp = (target) =>
    {
      if (!ignoredTargets.has(nameOf(target)))
      {
        const stamp = look(target)
        stampHash = fnv1a((stamps.length ? '\n' : '') + stamp, stampHash)
        stamps.push(stamp)
      }
      stampOnce(target)
    }
    pen.clear = () =>
    {
      stamps = []
      stampHash = fnv1a('')
      eraseAll()
    }
  }
  // the picture fingerprint, equal to fnv1a([...stamps, ...visible].join('\n'))
  const pictureHash = (visibleRows: string[]) =>
  {
    let hash = stampHash
    visibleRows.forEach((row, index) =>
    {
      hash = fnv1a((stamps.length || index ? '\n' : '') + row, hash)
    })
    return hash.toString(16)
  }
  // each recorded tick's render & picture rows until released, so a page holds about one window of them
  const rowsByTick = new Map<number, string[]>()
  const picturesByTick = new Map<number, PictureAt>()

  const spriteNamed = (name: string) =>
    runtime.targets.find(
      (target) =>
        target.isOriginal && !target.isStage && nameOf(target) === name
    )
  const spriteLocals = (names: string[]) =>
    names.map((qualified) =>
    {
      const at = qualified.indexOf('.')
      const target = at < 0 ? undefined : spriteNamed(qualified.slice(0, at))
      const variable =
        target &&
        Object.values(target.variables).find(
          (candidate) =>
            candidate.type === '' &&
            (variableNames[candidate.name] ?? candidate.name) ===
              qualified.slice(at + 1)
        )
      if (!variable) throw new Error(`Unknown sprite variable ${qualified}`)
      return { name: qualified, variable }
    })

  // sound probes: a waited sound can resume its thread on different tape ticks as real playback ends
  const soundProbes = new Map<string, SoundProbe>()
  const wrappedBanks = new WeakSet<TapeSoundBank>()
  let pendingWaits = new WeakMap<object, PendingWait>()
  let soundEvents: TapeSoundEventV1[] = []
  let soundStep = 0
  let soundCall: { thread: object; waits: boolean } | null = null
  for (const opcode of ['sound_play', 'sound_playuntildone'])
  {
    const primitive = runtime._primitives[opcode]
    if (!primitive) continue
    runtime._primitives[opcode] = (args, util) =>
    {
      const previous = soundCall
      soundCall = {
        thread: util.thread,
        waits: opcode === 'sound_playuntildone',
      }
      try
      {
        return primitive(args, util)
      }
      finally
      {
        soundCall = previous
      }
    }
  }
  // the player's native ended handler & a vm stop both resolve the wait; only the former follows the audio clock
  const watchedPlayers = new WeakSet<TapeSoundPlayer>()
  const playingWait = new WeakMap<TapeSoundPlayer, TapeSoundEventV1>()
  function watchEnding(player: TapeSoundPlayer, event: TapeSoundEventV1): void
  {
    if (!watchedPlayers.has(player))
    {
      const onEnded = player.onEnded
      player.onEnded = function (this: TapeSoundPlayer)
      {
        const waiting = playingWait.get(this)
        if (waiting) waiting.ended = true
        return onEnded.call(this)
      }
      watchedPlayers.add(player)
    }
    playingWait.set(player, event)
  }

  function recordSound(
    probe: SoundProbe,
    owner: string,
    name: string | undefined,
    played: Promise<unknown> | undefined,
    player: TapeSoundPlayer | undefined
  ): void
  {
    const thread = soundCall?.thread
    const parent = thread ? pendingWaits.get(thread) : undefined
    const audioClock = runtime.audioEngine?.audioContext
    const event: TapeSoundEventV1 = {
      owner,
      name,
      beforeTick: stepper.ran(),
      audioTime: audioClock?.currentTime,
      id: soundEvents.length,
    }
    soundEvents.push(event)
    let root: number
    let chain: string[]
    if (parent?.event.ended && parent.settledStep === soundStep - 1)
    {
      // requests from this thread on its first step after playback share that completion
      event.after = parent.event.id
      root = parent.root
      chain = parent.chain
      chain.push(String(name))
      probe.chains.set(root, chain)
    }
    else
    {
      if (thread) pendingWaits.delete(thread)
      root = ++probe.count
      chain = []
      probe.last = String(name)
      probe.order = fnv1a(JSON.stringify(name) + '\n', probe.order)
    }
    if (soundCall?.waits && played?.then && thread && player)
    {
      event.waited = true
      const wait: PendingWait = { root, chain, event, settledStep: null }
      pendingWaits.set(thread, wait)
      event.ended = false
      watchEnding(player, event)
      played.then(
        () =>
        {
          if (playingWait.get(player) === event) playingWait.delete(player)
          event.settledBeforeTick = stepper.ran()
          event.settledAudioTime = audioClock?.currentTime
          wait.settledStep = soundStep
        },
        () =>
        {
          if (playingWait.get(player) === event) playingWait.delete(player)
          event.rejected = true
        }
      )
    }
  }

  function watchBank(bank: TapeSoundBank): void
  {
    if (wrappedBanks.has(bank)) return
    wrappedBanks.add(bank)
    const play = bank.playSound.bind(bank)
    bank.playSound = (target, soundId) =>
    {
      const owner = nameOf(target)
      const probe = soundProbes.get(owner)
      const played = play(target, soundId)
      if (probe)
      {
        const name = target.sprite.sounds.find(
          (sound) => sound.soundId === soundId
        )?.name
        const player = soundCall?.waits
          ? bank.getSoundPlayer(soundId)
          : undefined
        recordSound(probe, owner, name, played, player)
      }
      return played
    }
  }
  function watchSounds(names: string[]): void
  {
    soundProbes.clear()
    soundEvents = []
    pendingWaits = new WeakMap()
    soundStep = 0
    for (const name of names)
    {
      const bank = spriteNamed(name)?.sprite.soundBank
      if (!bank) throw new Error(`No sound bank on sprite ${name}`)
      soundProbes.set(name, {
        count: 0,
        last: '',
        order: 0x811c9dc5,
        chains: new Map(),
      })
      watchBank(bank)
    }
  }
  function* soundFields(atEnd: boolean): Generator<[string, TapeTraceValueV1]>
  {
    for (const [name, probe] of soundProbes)
    {
      yield [`${name}@sound`, `${probe.count}:${probe.last}`]
      yield [`${name}@soundOrder`, probe.order]
      // each observed continuation is compared against its initiating request once the tape ends
      yield [
        `${name}@soundChains`,
        atEnd
          ? JSON.stringify([...probe.chains].sort(([a], [b]) => a - b))
          : '[]',
      ]
    }
  }

  const loadedExtensions = () => ({
    loaded: [...vm.extensionManager._loadedExtensions.keys()],
    securityManager: profile.extensions.every(
      (entry) =>
        vm.extensionManager.securityManager.rewriteExtensionURL(entry.url) ===
        entry.route
    ),
  })

  // a canvas snapshot redraws the frame the step left & reads it in the same task into one reused buffer
  // * readPixels right after draw() reads the drawing buffer before compositing
  const renderer = runtime.renderer
  let pixels: Uint8Array | null = null
  // * the render camera beside each sample: nearest sampling ties when a stamp's edge lands on a pixel centre
  const cameraAxes = profile.cameraVariables.map((candidates) =>
    candidates.map(named).find(Boolean)
  )
  const cameraFraction = () =>
    cameraAxes.map((variable) =>
    {
      const value = Number(variable?.value)
      return Number.isFinite(value) ? value - Math.floor(value) : null
    })
  function snapshot(row: TapeRowV1 | null, dump: boolean)
  {
    renderer.dirty = true
    renderer.draw()
    const gl = renderer.gl
    const width = gl.drawingBufferWidth
    const height = gl.drawingBufferHeight
    if (pixels?.length !== width * height * 4)
    {
      pixels = new Uint8Array(width * height * 4)
    }
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const url = dump
      ? (gl.canvas as HTMLCanvasElement).toDataURL('image/png')
      : null
    const hashed = crypto.subtle
      .digest('SHA-256', pixels as Uint8Array<ArrayBuffer>)
      .then((digest) =>
      {
        if (row) row.s = hex(digest)
      })
    return { hashed, url, width, height }
  }

  function currentState(extra: RunState['extra']): TapeStateV1
  {
    const state: TapeStateV1 = { vars: {}, lists: {} }
    for (const variable of scalars)
    {
      state.vars[variable.name] = encode(variable.value)
    }
    for (const [name, value] of extra()) state.vars[name] = value
    for (const list of lists) state.lists[list.name] = listValue(list)
    return state
  }
  // folds what changed since the previous row into row.v & row.l
  function recordChanges(row: TapeRowV1, s: RunState): void
  {
    const previous = s.previous
    const change = (name: string, value: TapeTraceValueV1) =>
    {
      if (!Object.is(value, previous.vars[name]))
      {
        ;(row.v ??= {})[name] = value
        previous.vars[name] = value
      }
    }
    for (const variable of scalars)
      change(variable.name, encode(variable.value))
    for (const [name, value] of s.extra()) change(name, value)
    for (const list of writtenLists)
    {
      const value = listValue(list)
      if (value !== previous.lists[list.name])
      {
        ;(row.l ??= {})[list.name] = value
        previous.lists[list.name] = value
      }
    }
  }
  // hashes the canvas into row.s (& the camera into row.c) on a sample tick, & keeps the first dump past dumpTick
  function sampleCanvas(s: RunState, row: TapeRowV1, t: number): void
  {
    const sampled = s.every > 0 && t % s.every === 0
    const dumping =
      s.every > 0 && s.dumpTick !== null && !s.dump && t >= s.dumpTick
    if (!sampled && !dumping) return
    const shot = snapshot(sampled ? row : null, dumping)
    if (sampled)
    {
      s.hashing.push(shot.hashed)
      row.c = cameraFraction()
      s.samples++
      if (s.keep)
      {
        s.kept.set(t, {
          width: shot.width,
          height: shot.height,
          bytes: pixels!.slice(),
        })
      }
    }
    if (shot.url) s.dump = shot.url
  }

  let run: RunState | null = null
  const current = (): RunState =>
  {
    if (!run) throw new Error('No tape run has started')
    return run
  }

  function stopCheck(s: RunState): void
  {
    if (s.stop) return
    s.stop =
      s.stopWhen.find((condition) =>
        stopHolds(condition, s.previous.vars[condition.name])
      ) ?? null
  }

  // the row of tick t: what changed since the last row, the render & picture fingerprints, a sampled canvas
  function record(s: RunState, t: number): void
  {
    const row: TapeRowV1 = { t }
    recordChanges(row, s)
    const rows = renderRows()
    rowsByTick.set(t, rows)
    row.r = fnv1a(rows.join('\n')).toString(16)
    const shown = visible().map((target) => look(target))
    picturesByTick.set(t, { stamps, count: stamps.length, visible: shown })
    row.p = pictureHash(shown)
    sampleCanvas(s, row, t)
    s.rows.push(row)
    s.recorded = t
    stopCheck(s)
  }

  // a midframe row: only the scalars & lists, since the frame is not drawn yet
  function recordMidframe(s: RunState, t: number): void
  {
    const row: TapeRowV1 = { t, m: 1 }
    recordChanges(row, s)
    s.rows.push(row)
    s.recorded = t
    stopCheck(s)
  }

  // * probe fields share row.v w/ stage scalars, so a probe named like a scalar or another probe is refused
  function claimProbeNames(
    traced: Array<{ name: string }>,
    sounds: string[],
    sprites: TapeTarget[]
  ): void
  {
    const taken = new Set(scalars.map((variable) => variable.name))
    const claim = (name: string) =>
    {
      if (taken.has(name))
      {
        throw new Error(
          `Probe field ${name} collides with a stage variable or another probe; rename one`
        )
      }
      taken.add(name)
    }
    for (const { name } of traced) claim(name)
    for (const name of sounds)
      for (const suffix of PROBE_SOUND_FIELDS) claim(name + suffix)
    for (const target of sprites) claim('clones:' + nameOf(target))
  }

  // the run's probes under its renames, checked before the vm or the sound banks change
  function startProbes(options: TapeStartOptionsV1)
  {
    targetNames = options.rename?.targets ?? {}
    variableNames = options.rename?.variables ?? {}
    ignoredTargets = new Set(options.ignoreTargets ?? [])
    try
    {
      const traced = spriteLocals(options.locals ?? [])
      const sounds = options.sounds ?? []
      for (const name of sounds)
      {
        if (!spriteNamed(name)?.sprite.soundBank)
          throw new Error(`No sound bank on sprite ${name}`)
      }
      // every sprite's clone count, hidden clones included, as 'clones:Sprite'
      const sprites = runtime.targets.filter(
        (target) =>
          target.isOriginal &&
          !target.isStage &&
          !ignoredTargets.has(nameOf(target))
      )
      claimProbeNames(traced, sounds, sprites)
      return { traced, sounds, sprites }
    }
    catch (error)
    {
      targetNames = {}
      variableNames = {}
      ignoredTargets = new Set()
      throw error
    }
  }

  // * a page runs one tape: project state a run leaves behind would not replay, so a restart opens a fresh page
  let started = false
  let eventCount = 0
  const eventOptions = {
    keys: {},
    maxEvents: profile.maxEvents,
    maxTicks: profile.maxTicks,
    padButtons: profile.pad.buttons,
    padAxes: profile.pad.axes,
  }
  function start(arg: {
    tape: TapeEventsV1
    options: TapeStartOptionsV1
  }): TapeStateV1
  {
    const { options } = arg
    if (started)
    {
      throw new Error(
        'This tape page already ran a tape; open a fresh session for another'
      )
    }
    const tape = normalizeTapeEvents(arg.tape, eventOptions)
    const refresh = options.refresh ?? profile.tickRate
    if (!(refresh > 0 && refresh <= 1000))
    {
      throw new Error('refresh must be a frame rate above 0 and up to 1000')
    }
    const { traced, sounds, sprites } = startProbes(options)
    eventCount = countTapeEvents(tape)
    started = true
    rowsByTick.clear()
    picturesByTick.clear()
    watchSounds(sounds)
    const events = new Map<number, TapeEventV1[]>(
      Object.entries(tape.events).map(([tick, list]) => [
        Number(tick),
        [...list],
      ])
    )
    const extra = (): Array<[string, TapeTraceValueV1]> => [
      ...traced.map(({ name, variable }): [string, TapeTraceValueV1] => [
        name,
        encode(variable.value),
      ]),
      ...soundFields(stepper.ran() >= tape.ticks),
      ...sprites.map((target): [string, TapeTraceValueV1] => [
        'clones:' + nameOf(target),
        target.sprite.clones.length - 1,
      ]),
    ]
    const midframe = Boolean(options.midframe) && clock === 'tick'
    const jitterSeed = options.jitter ?? null
    let state: RunState | null = null
    stepper.start(
      {
        eventsAt: (tick) => events.get(tick),
        ticks: tape.ticks,
        onMidframeTick: midframe
          ? (tick) =>
            {
              if (state) recordMidframe(state, tick)
            }
          : undefined,
      },
      {
        refresh,
        jitter: jitterSeed,
        randomSeed: options.randomSeed ?? profile.randomSeed,
      }
    )
    const previous = currentState(extra)
    const initial = {
      vars: { ...previous.vars },
      lists: { ...previous.lists },
    }
    state = {
      tape,
      events,
      every: options.snapshot ?? 0,
      dumpTick: options.dumpTick ?? null,
      keep: Boolean(options.keep),
      refresh,
      jitterSeed,
      midframe,
      initial,
      previous,
      extra,
      rows: [],
      samples: 0,
      hashing: [],
      kept: new Map(),
      dump: null,
      recorded: 0,
      stop: null,
      stopWhen: [],
      began: performance.now(),
    }
    run = state
    return initial
  }

  function schedule(s: RunState, tick: number, events: TapeEventV1[]): void
  {
    const list = s.events.get(tick) ?? []
    for (const event of events) list.push(event)
    s.events.set(tick, list)
  }

  // adds events to a tick not yet applied (by default the next), so a live drive stays a replayable tape
  function inject(arg: { tick?: number; events: TapeEventV1[] }): {
    tick: number
  }
  {
    const s = current()
    const next = stepper.applied() + 1
    const tick = arg.tick ?? next
    if (!Number.isInteger(tick) || tick < next || tick > s.tape.ticks)
    {
      throw new Error(
        `Events can land on ticks ${next}..${s.tape.ticks}, not ${tick}`
      )
    }
    const count = chargeTapeEvents(
      eventCount,
      arg.events.length,
      profile.maxEvents
    )
    schedule(s, tick, validateEvents(arg.events, eventOptions))
    eventCount = count
    return { tick }
  }

  // presses key at a tick not yet applied & releases it ticks later; a refused hold schedules neither event
  function hold(arg: { key: string; ticks: number; tick?: number }): {
    from: number
    to: number
  }
  {
    const s = current()
    if (typeof arg.key !== 'string' || !arg.key)
      throw new Error('A hold takes a nonempty key')
    if (!Number.isInteger(arg.ticks) || arg.ticks < 1)
      throw new Error('A hold lasts a positive whole number of ticks')
    const next = stepper.applied() + 1
    const from = arg.tick ?? next
    const to = from + arg.ticks
    if (!Number.isInteger(from) || from < next || to > s.tape.ticks)
    {
      throw new Error(
        `A ${arg.ticks}-tick hold can press on ticks ${next}..${s.tape.ticks - arg.ticks}, not ${from}`
      )
    }
    eventCount = chargeTapeEvents(eventCount, 2, profile.maxEvents)
    schedule(s, from, [{ key: arg.key, down: true }])
    schedule(s, to, [{ key: arg.key, down: false }])
    return { from, to }
  }

  async function advance(arg: TapeAdvanceOptionsV1): Promise<TapeAdvanceV1>
  {
    const s = current()
    const limit = Math.min(arg.until, s.tape.ticks)
    s.stopWhen = arg.stopWhen ?? []
    s.stop = null
    stopCheck(s)
    let idle = 0
    while (s.recorded < limit && !s.stop)
    {
      soundStep++
      const t = stepper.step()
      if (t !== null)
      {
        record(s, t)
        idle = 0
      }
      else if (++idle > profile.maxIdleFrames)
      {
        throw new Error(
          `The display-rate clock ran no tick in ${profile.maxIdleFrames} frames`
        )
      }
      await nextTask()
    }
    // * every sampled row's canvas hash lands before its row leaves the page
    await Promise.all(s.hashing)
    s.hashing = []
    return {
      tick: s.recorded,
      done: s.recorded >= s.tape.ticks,
      stopped: s.stop,
      rows: s.rows.splice(0),
    }
  }

  function finish(): TapeFinishV1
  {
    const s = current()
    const elapsedMs = Math.round(performance.now() - s.began)
    // * rows skip the lists no block writes; one that changed anyway went untraced, so the run is refused
    const moved = fixedLists
      .filter((list) => listValue(list) !== s.initial.lists[list.name])
      .map((list) => list.name)
    if (moved.length)
    {
      throw new Error(
        `Stage lists changed though no block writes them, so the trace missed them: ${moved.join(', ')}`
      )
    }
    const timing =
      clock === 'tick'
        ? { refresh: s.refresh, jitter: s.jitterSeed, frames: stepper.frames() }
        : { ticksPerStep: ticksPerStep! }
    const result: TapeFinishV1 = {
      ...(soundProbes.size ? { soundEvents } : {}),
      initial: s.initial,
      ticks: s.rows.splice(0),
      endpoint: stepper.ran(),
      clock,
      ...timing,
      pen: Boolean(pen),
      extensions: loadedExtensions(),
      elapsedMs,
    }
    if (s.every)
    {
      result.snapshot = {
        every: s.every,
        samples: s.samples,
        canvas: [
          renderer.gl.drawingBufferWidth,
          renderer.gl.drawingBufferHeight,
        ],
        hq: renderer.useHighQualityRender,
        dump: s.dump,
      }
    }
    return result
  }

  function read(names?: string[]): Record<string, TapeTraceValueV1>
  {
    const values: Record<string, TapeTraceValueV1> = {}
    for (const variable of scalars)
      values[variable.name] = encode(variable.value)
    if (run) for (const [name, value] of run.extra()) values[name] = value
    if (!names) return values
    return Object.fromEntries(
      names.map((name) =>
      {
        if (!(name in values)) throw new Error(`Unknown traced scalar ${name}`)
        return [name, values[name]!]
      })
    )
  }

  function pixelsAt(tick: number): TapePixelsV1 | null
  {
    const kept = run?.kept.get(tick)
    return kept
      ? { width: kept.width, height: kept.height, data: base64(kept.bytes) }
      : null
  }

  function canvas(): { url: string; width: number; height: number }
  {
    const shot = snapshot(null, true)
    return { url: shot.url!, width: shot.width, height: shot.height }
  }

  function release(upTo: number): void
  {
    for (const held of [run?.kept ?? new Map(), rowsByTick, picturesByTick])
    {
      for (const tick of held.keys()) if (tick <= upTo) held.delete(tick)
    }
  }

  function storage(): Record<string, unknown> | null
  {
    if (!profile.storageKey) return null
    const saved = localStorage.getItem(profile.storageKey)
    if (saved === null) return null
    return (
      (JSON.parse(saved) as { data?: Record<string, unknown> }).data ?? null
    )
  }

  return {
    ready: true,
    clock,
    settings,
    refusals,
    start,
    inject,
    hold,
    advance,
    finish,
    ran: () => stepper.ran(),
    pixels: pixelsAt,
    canvas,
    release,
    renderRows: (tick) => rowsByTick.get(tick) ?? null,
    pictureRows: (tick) =>
    {
      const picture = picturesByTick.get(tick)
      return picture
        ? [...picture.stamps.slice(0, picture.count), ...picture.visible]
        : null
    },
    read,
    storage,
    padState: () => stepper.padState(),
  }
}
