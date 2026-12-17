// scripts/python/runner-drive.ts
// one driven tape run on a host session: start, live injection, windowed advance, streamed trace, finish & replay

import { writeFile } from 'node:fs/promises'

import {
  chargeTapeEvents,
  countTapeEvents,
  exactJson,
  firstRowDifference,
  foldRow,
  normalizeTape,
  normalizeTapeEvents,
  TapeExpectChecker,
  tapeFromEvents,
  validateEvents,
  type NormalizeTapeOptionsV1,
  type ReplayProfileV1,
  type TapeEventsV1,
  type TapeEventV1,
  type TapeHost,
  type TapeHostSession,
  type TapeRowV1,
  type TapeStartOptionsV1,
  type TapeStateV1,
  type TapeStopWhenV1,
  type TapeTraceEndV2,
  type TapeTraceIdentityV2,
  type TapeTraceValueV1,
  type TapeUnrepresentedV1,
  type TapeV1,
} from '@scratch-agent/runner'

import {
  TraceDigest,
  type TraceReader,
  type TraceWriter,
} from './runner-trace.js'
import { RunnerError } from './runner-wire.js'

export interface DriveSessionMeta
{
  archivePath: string | null
  localStorage: Record<string, unknown> | null
  scale: number | null
}

export interface AdvanceRequest
{
  until?: number
  ticks?: number
  stopWhen?: TapeStopWhenV1[]
  // false streams rows only to the trace, for a long run
  collect?: boolean
  // ends the advance between windows (a replay that already differs)
  halt?: () => boolean
}

export interface AdvanceResult
{
  tick: number
  done: boolean
  stopped: TapeStopWhenV1 | null
  rows: TapeRowV1[]
  rowCount: number
}

// a replay's row check: compares live rows against a recorded trace's as both stream
export interface RowCheck
{
  row(row: TapeRowV1): Promise<void>
  end(): Promise<void>
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// the profile's key, pad & bound policy every tape entry point validates & charges under
export function tapeOptions(profile: ReplayProfileV1): NormalizeTapeOptionsV1
{
  return {
    keys: profile.keys,
    padButtons: profile.pad.buttons,
    padAxes: profile.pad.axes,
    maxTicks: profile.maxTicks,
    maxEvents: profile.maxEvents,
  }
}

// a schema v1 tape, or an already per-tick one (a trace's effective tape), as the page runs it
export function tapeEvents(
  tape: unknown,
  profile: ReplayProfileV1
): TapeEventsV1
{
  const options = tapeOptions(profile)
  return isObject(tape) && 'schemaVersion' in tape
    ? normalizeTape(tape, options)
    : normalizeTapeEvents(tape, options)
}

// the arguments DriveRun.start takes; writer is reserved by the caller & owned by the run once it starts
export interface DriveStartArgs
{
  host: TapeHost
  session: TapeHostSession
  meta: DriveSessionMeta
  tape: TapeEventsV1
  options: TapeStartOptionsV1
  identity: TapeTraceIdentityV2
  writer: TraceWriter | null
  check?: RowCheck
}

export class DriveRun
{
  private state: TapeStateV1
  private readonly digest: TraceDigest
  private readonly expect: TapeExpectChecker
  private finished: TapeTraceEndV2 | null = null
  // events scheduled so far, charged against the profile's maxEvents before any injection lands
  private events: number
  // sha-256 of the finished trace file, when one was written
  traceFileSha256: string | null = null

  private constructor(
    private readonly host: TapeHost,
    readonly session: TapeHostSession,
    readonly tape: TapeEventsV1,
    readonly options: TapeStartOptionsV1,
    readonly initial: TapeStateV1,
    private readonly writer: TraceWriter | null,
    private readonly check: RowCheck | null
  )
  {
    this.state = { vars: { ...initial.vars }, lists: { ...initial.lists } }
    this.digest = new TraceDigest(initial)
    this.expect = new TapeExpectChecker(tape, initial)
    this.events = countTapeEvents(tape)
  }

  static async start(args: DriveStartArgs): Promise<DriveRun>
  {
    const { host, session, meta, options, writer } = args
    // * the page applies injections to its own copy; this one is the run's record & the trace's effective tape
    const tape: TapeEventsV1 = {
      ...args.tape,
      events: Object.fromEntries(
        Object.entries(args.tape.events).map(([tick, list]) => [
          tick,
          [...list],
        ])
      ),
    }
    if (
      tape.localStorage !== undefined &&
      exactJson(tape.localStorage) !== exactJson(meta.localStorage)
    )
    {
      throw new Error(
        "A tape's localStorage seeds its session: open the session with it"
      )
    }
    chargeTapeEvents(0, countTapeEvents(tape), host.profile.maxEvents)
    const initial = await session.call('start', { tape, options })
    await writer?.begin({
      kind: 'header',
      version: 2,
      profile: host.profile.id,
      identity: args.identity,
      archive: { path: meta.archivePath, sha256: session.sha256 },
      clock: session.clock,
      settings: session.settings,
      tape,
      options,
      localStorage: meta.localStorage,
      scale: meta.scale,
      initial,
    })
    return new DriveRun(
      host,
      session,
      tape,
      options,
      initial,
      writer,
      args.check ?? null
    )
  }

  get lastTick(): number
  {
    return this.digest.lastTick
  }

  // events for a tick the page has not applied yet (the next by default), recorded for the trace
  async inject(
    tick: number | undefined,
    events: TapeEventV1[]
  ): Promise<number>
  {
    this.open()
    const total = this.charge(events.length)
    const landed = await this.session.call('inject', { tick, events })
    ;(this.tape.events[landed.tick] ??= []).push(...events)
    this.events = total
    return landed.tick
  }

  // a press at the next (or given) tick & its release ticks later, as one charge & one page call
  async hold(
    key: string,
    ticks: number,
    tick: number | undefined
  ): Promise<{ from: number; to: number }>
  {
    this.open()
    const [press] = validateEvents(
      [{ key, down: true }],
      tapeOptions(this.host.profile)
    )
    const name = (press as { key: string }).key
    const total = this.charge(2)
    const landed = await this.session.call('hold', { key: name, ticks, tick })
    ;(this.tape.events[landed.from] ??= []).push({ key: name, down: true })
    ;(this.tape.events[landed.to] ??= []).push({ key: name, down: false })
    this.events = total
    return landed
  }

  // the run's event total after adding count, refused past the bound before anything is scheduled
  private charge(count: number): number
  {
    try
    {
      return chargeTapeEvents(this.events, count, this.host.profile.maxEvents)
    }
    catch (error)
    {
      throw new RunnerError('over_budget', (error as Error).message)
    }
  }

  private open(): void
  {
    if (this.finished) throw new Error('This tape run has finished')
  }

  private async take(rows: TapeRowV1[]): Promise<void>
  {
    for (const row of rows)
    {
      foldRow(this.state, row)
      this.digest.row(row)
      this.expect.row(row)
      if (this.check) await this.check.row(row)
    }
    await this.writer?.rows(rows)
  }

  // steps in profile-sized windows to the target tick, a stop condition or the tape's end
  async advance(request: AdvanceRequest): Promise<AdvanceResult>
  {
    this.open()
    const window = this.host.profile.windowTicks
    const target = Math.min(
      request.until ?? this.digest.lastTick + (request.ticks ?? window),
      this.tape.ticks
    )
    const collected: TapeRowV1[] = []
    let rowCount = 0
    let tick = this.digest.lastTick
    let done = tick >= this.tape.ticks
    let stopped: TapeStopWhenV1 | null = null
    while (!done && !stopped && tick < target && !request.halt?.())
    {
      const chunk = await this.session.call('advance', {
        until: Math.min(target, tick + window),
        stopWhen: request.stopWhen,
      })
      await this.take(chunk.rows)
      if (request.collect !== false) collected.push(...chunk.rows)
      rowCount += chunk.rows.length
      // the page keeps one window of render rows behind the run for lookups
      await this.session.call('release', chunk.tick - window)
      if (chunk.tick === tick && !chunk.done && !chunk.stopped)
      {
        throw new Error(`The run made no progress past tick ${tick}`)
      }
      ;({ tick, done, stopped } = chunk)
    }
    return { tick, done, stopped, rows: collected, rowCount }
  }

  // the current schema v1 tape (key events paired into holds), the exact per-tick one & what v1 could not hold
  effectiveTape(): {
    tape: TapeV1
    events: TapeEventsV1
    unrepresented: TapeUnrepresentedV1[]
  }
  {
    const options = tapeOptions(this.host.profile)
    const { tape, unrepresented } = tapeFromEvents(this.tape, options)
    // * a returned tape always normalizes, so it can be saved & run again
    normalizeTape(tape, options)
    return { tape, events: this.tape, unrepresented }
  }

  async finish(): Promise<TapeTraceEndV2>
  {
    if (this.finished) return this.finished
    try
    {
      const {
        ticks,
        initial: _initial,
        endpoint,
        ...finish
      } = await this.session.call('finish')
      await this.take(ticks)
      if (this.check) await this.check.end()
      const storage = await this.session.call('storage')
      const finalState: Record<string, TapeTraceValueV1> = {}
      for (const name of this.host.profile.summaryVariables)
      {
        if (name in this.state.vars) finalState[name] = this.state.vars[name]!
      }
      const record: TapeTraceEndV2 = {
        kind: 'end',
        rows: this.digest.rows,
        lastTick: this.digest.lastTick,
        endpoint,
        tape: this.tape,
        finish,
        traceSha256: this.digest.digest(),
        finalState,
        storage,
        externalRequests: this.host.externalRequests,
        expect: this.expect.end(),
      }
      this.traceFileSha256 = (await this.writer?.end(record)) ?? null
      this.finished = record
      return record
    }
    catch (error)
    {
      await this.writer?.abandon()
      throw error
    }
  }

  async abandon(): Promise<void>
  {
    await this.writer?.abandon()
  }

  // writes the canvas the step left as a png
  static async screenshot(
    session: TapeHostSession,
    path: string
  ): Promise<{ path: string; width: number; height: number }>
  {
    const { url, width, height } = await session.call('canvas')
    await writeFile(
      path,
      Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'),
      { flag: 'wx' }
    )
    return { path, width, height }
  }
}

export interface ReplayVerdict
{
  identical: boolean
  firstDifference: {
    tick: number
    field: string
    expected: unknown
    actual: unknown
  } | null
  rows: number
}

// a row check against a recorded trace, stopping the live run at the first difference
export function traceCheck(reader: TraceReader): RowCheck & {
  verdict: ReplayVerdict
}
{
  const verdict: ReplayVerdict = {
    identical: true,
    firstDifference: null,
    rows: 0,
  }
  const differ = (difference: ReplayVerdict['firstDifference']) =>
  {
    if (verdict.firstDifference) return
    verdict.identical = false
    verdict.firstDifference = difference
  }
  return {
    verdict,
    async row(row)
    {
      if (verdict.firstDifference) return
      const recorded = await reader.rows.next()
      verdict.rows++
      if (recorded.done)
      {
        differ({ tick: row.t, field: 'rows', expected: null, actual: row })
        return
      }
      const difference = firstRowDifference(recorded.value, row)
      if (difference) differ(difference)
    },
    async end()
    {
      if (verdict.firstDifference) return
      const extra = await reader.rows.next()
      if (!extra.done)
      {
        differ({
          tick: extra.value.t,
          field: 'rows',
          expected: extra.value,
          actual: null,
        })
      }
    },
  }
}
