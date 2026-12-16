// scripts/python/runner.ts
// jsonl tape runner the python client drives: open archives, start, inject, advance, observe, run & replay tapes

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  exactJson,
  parseExactJson,
  TapeHost,
  validateEvents,
  type ReplayProfileV1,
  type TapeHostSession,
  type TapeStartOptionsV1,
  type TapeStopWhenV1,
} from '@scratch-agent/runner'

import {
  DriveRun,
  tapeEvents,
  traceCheck,
  type DriveSessionMeta,
} from './runner-drive.js'
import { bundleTapePage, loadReplayProfile } from './runner-page.js'
import { openTrace } from './runner-trace.js'
import {
  controlLines,
  MAX_CONTROL_LINE_BYTES,
  RunnerError,
  Spool,
} from './runner-wire.js'

type Params = Record<string, unknown>

interface OpenSession
{
  session: TapeHostSession
  meta: DriveSessionMeta
  run: DriveRun | null
}

function usage(): never
{
  throw new RunnerError(
    'bad_request',
    'Use [--profile /abs/replay-profile.ts] [--spool /abs/dir] [--channel chrome] [--headed]'
  )
}

// w/o --profile the runner uses the toolkit's Scratch profile; w/o --spool it makes & removes its own spool dir
function parseArgs(argv: string[]): {
  profile: string | null
  spool: string | null
  channel?: string
  headless: boolean
}
{
  let profile: string | null = null
  let spool: string | null = null
  let channel: string | undefined
  let headless = true
  const value = (i: number) => argv[i] || usage()
  for (let i = 0; i < argv.length; i++)
  {
    const flag = argv[i]
    if (flag === '--profile') profile = value(++i)
    else if (flag === '--spool') spool = resolve(value(++i))
    else if (flag === '--channel') channel = value(++i)
    else if (flag === '--headed') headless = false
    else usage()
  }
  return { profile, spool, channel, headless }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function text(params: Params, name: string): string
{
  const value = params[name]
  if (typeof value !== 'string' || !value)
  {
    throw new RunnerError('bad_request', `${name} must be a nonempty string`)
  }
  return value
}

function optionalNumber(params: Params, name: string): number | undefined
{
  const value = params[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value))
  {
    throw new RunnerError('bad_request', `${name} must be a number`)
  }
  return value
}

function optionalObject(
  params: Params,
  name: string
): Record<string, unknown> | null
{
  const value = params[name]
  if (value === undefined || value === null) return null
  if (!isObject(value))
  {
    throw new RunnerError('bad_request', `${name} must be a JSON object`)
  }
  return value
}

const STOP_OPS = new Set(['==', '!=', '<', '<=', '>', '>='])
function stopWhen(value: unknown): TapeStopWhenV1[] | undefined
{
  if (value === undefined || value === null) return undefined
  if (
    !Array.isArray(value) ||
    !value.every(
      (entry) =>
        isObject(entry) &&
        typeof entry.name === 'string' &&
        STOP_OPS.has(String(entry.op)) &&
        (typeof entry.value === 'number' || typeof entry.value === 'string')
    )
  )
  {
    throw new RunnerError(
      'bad_request',
      'stopWhen holds {name, op, value} conditions'
    )
  }
  return value as TapeStopWhenV1[]
}

const START_OPTION_KEYS = new Set([
  'ignoreTargets',
  'locals',
  'sounds',
  'snapshot',
  'dumpTick',
  'keep',
  'refresh',
  'jitter',
  'midframe',
  'rename',
  'randomSeed',
])
function startOptions(value: unknown): TapeStartOptionsV1
{
  if (value === undefined || value === null) return {}
  if (
    !isObject(value) ||
    !Object.keys(value).every((key) => START_OPTION_KEYS.has(key))
  )
  {
    throw new RunnerError(
      'bad_request',
      `options take ${[...START_OPTION_KEYS].join(', ')}`
    )
  }
  const snapshot = value.snapshot
  if (
    snapshot !== undefined &&
    !(Number.isInteger(snapshot) && (snapshot as number) >= 0)
  )
  {
    throw new RunnerError('bad_request', 'snapshot is a non-negative integer')
  }
  const jitter = value.jitter
  if (jitter !== undefined && jitter !== null && !Number.isInteger(jitter))
  {
    throw new RunnerError('bad_request', 'jitter is an integer seed')
  }
  return value as TapeStartOptionsV1
}

class Runner
{
  private readonly sessions = new Map<string, OpenSession>()

  constructor(
    private readonly host: TapeHost,
    private readonly profile: ReplayProfileV1,
    private readonly page: { sha256: string }
  )
  {}

  private get(params: Params): OpenSession
  {
    const id = text(params, 'session')
    const open = this.sessions.get(id)
    if (!open) throw new RunnerError('unknown_session', `No open session ${id}`)
    return open
  }

  private running(params: Params): { open: OpenSession; run: DriveRun }
  {
    const open = this.get(params)
    if (!open.run)
      throw new RunnerError('not_started', 'Start a tape on this session first')
    return { open, run: open.run }
  }

  identity()
  {
    return {
      profile: this.profile.id,
      page: this.page.sha256,
      browser: this.host.browserVersion(),
    }
  }

  async openSession(params: Params): Promise<OpenSession & { id: string }>
  {
    const archivePath = resolve(text(params, 'archive'))
    const archive = new Uint8Array(await readFile(archivePath))
    const localStorage = optionalObject(params, 'localStorage')
    const scale = optionalNumber(params, 'scale') ?? null
    if (scale !== null && !(scale > 0))
    {
      throw new RunnerError('bad_request', 'scale must be a positive number')
    }
    const session = await this.host.openSession({
      archive,
      localStorage,
      scale,
      allowNondeterministic: params.allowNondeterministic === true,
    })
    const open: OpenSession = {
      session,
      meta: { archivePath, localStorage, scale },
      run: null,
    }
    this.sessions.set(session.id, open)
    return { ...open, id: session.id }
  }

  private async closeSession(id: string): Promise<void>
  {
    const open = this.sessions.get(id)
    if (!open) return
    this.sessions.delete(id)
    await open.run?.abandon()
    await open.session.close()
  }

  private async startRun(open: OpenSession, params: Params): Promise<DriveRun>
  {
    if (open.run) await open.run.abandon()
    open.run = null
    const tape = tapeEvents(params.tape, this.profile)
    const trace =
      params.trace === undefined || params.trace === null
        ? null
        : resolve(text(params, 'trace'))
    open.run = await DriveRun.start({
      host: this.host,
      session: open.session,
      meta: open.meta,
      tape,
      options: startOptions(params.options),
      trace,
    })
    return open.run
  }

  // a whole tape on a fresh session, its trace streamed to out
  private async runTape(params: Params)
  {
    const tape = tapeEvents(params.tape, this.profile)
    const open = await this.openSession({
      ...params,
      localStorage: tape.localStorage ?? params.localStorage,
    })
    try
    {
      const run = await this.startRun(open, { ...params, trace: params.out })
      await run.advance({ until: tape.ticks, collect: false })
      const end = await run.finish()
      const { tape: _tape, ...summary } = end
      return {
        ...summary,
        archive: { path: open.meta.archivePath, sha256: open.session.sha256 },
        clock: open.session.clock,
        settings: open.session.settings,
        out: params.out ?? null,
        identity: this.identity(),
      }
    }
    finally
    {
      await this.closeSession(open.id)
    }
  }

  // reruns a recorded trace's effective tape on its archive (or another) & compares rows as they stream
  private async replay(params: Params)
  {
    const reader = await openTrace(resolve(text(params, 'trace')))
    try
    {
      const { header, end } = reader
      // * a trace replays only under the profile that recorded it (keys, extensions, clock & settings rules)
      if (header.profile !== this.profile.id)
      {
        throw new RunnerError(
          'profile_mismatch',
          `The trace was recorded under profile ${header.profile}; this runner has ${this.profile.id}`
        )
      }
      const archive =
        typeof params.archive === 'string'
          ? params.archive
          : header.archive.path
      if (!archive)
        throw new RunnerError(
          'bad_request',
          'The trace names no archive; pass archive'
        )
      const open = await this.openSession({
        archive,
        localStorage: header.localStorage,
        scale: header.scale,
        allowNondeterministic: params.allowNondeterministic,
      })
      try
      {
        const archiveChanged = open.session.sha256 !== header.archive.sha256
        if (archiveChanged && params.compareArchive !== true)
        {
          throw new RunnerError(
            'archive_mismatch',
            `Archive sha256 ${open.session.sha256} is not the trace's ${header.archive.sha256}; pass compareArchive to compare them`
          )
        }
        const check = traceCheck(reader)
        open.run = await DriveRun.start({
          host: this.host,
          session: open.session,
          meta: open.meta,
          tape: end.tape,
          options: header.options,
          trace: typeof params.out === 'string' ? resolve(params.out) : null,
          check,
        })
        if (exactJson(open.run.initial) !== exactJson(header.initial))
        {
          check.verdict.identical = false
          check.verdict.firstDifference = {
            tick: 0,
            field: 'initial',
            expected: header.initial,
            actual: open.run.initial,
          }
        }
        const full = params.full === true
        await open.run.advance({
          until: end.tape.ticks,
          collect: false,
          halt: () => !full && check.verdict.firstDifference !== null,
        })
        const replayed = await open.run.finish()
        const sameDigest = replayed.traceSha256 === end.traceSha256
        if (check.verdict.identical && !sameDigest)
        {
          check.verdict.identical = false
          check.verdict.firstDifference = {
            tick: replayed.lastTick,
            field: 'traceSha256',
            expected: end.traceSha256,
            actual: replayed.traceSha256,
          }
        }
        const { tape: _tape, ...summary } = replayed
        return {
          ...check.verdict,
          archiveChanged,
          recorded: {
            traceSha256: end.traceSha256,
            rows: end.rows,
            lastTick: end.lastTick,
          },
          summary,
          identity: this.identity(),
        }
      }
      finally
      {
        await this.closeSession(open.id)
      }
    }
    finally
    {
      reader.close()
    }
  }

  async dispatch(op: string, params: Params): Promise<unknown>
  {
    switch (op)
    {
      case 'hello':
        return { ...this.identity(), profileConfig: this.profile }
      case 'open':
      {
        const open = await this.openSession(params)
        return {
          session: open.id,
          clock: open.session.clock,
          settings: open.session.settings,
          sha256: open.session.sha256,
          refusals: open.session.refusals,
        }
      }
      case 'start':
      {
        const run = await this.startRun(this.get(params), params)
        return { initial: run.initial, ticks: run.tape.ticks }
      }
      case 'inject':
      {
        const { run } = this.running(params)
        const events = validateEvents(params.events, {
          keys: this.profile.keys,
          padButtons: this.profile.pad.buttons,
          padAxes: this.profile.pad.axes,
        })
        return {
          tick: await run.inject(optionalNumber(params, 'tick'), events),
        }
      }
      case 'advance':
      {
        const { run } = this.running(params)
        return run.advance({
          until: optionalNumber(params, 'until'),
          ticks: optionalNumber(params, 'ticks'),
          stopWhen: stopWhen(params.stopWhen),
          collect: params.collect !== false,
        })
      }
      case 'finish':
      {
        const { run } = this.running(params)
        const { tape: _tape, ...end } = await run.finish()
        return end
      }
      case 'tape':
        return this.running(params).run.effectiveTape()
      case 'read':
      {
        const names = params.names
        if (
          names !== undefined &&
          !(
            Array.isArray(names) &&
            names.every((name) => typeof name === 'string')
          )
        )
        {
          throw new RunnerError(
            'bad_request',
            'names must be a list of strings'
          )
        }
        return this.get(params).session.call(
          'read',
          names as string[] | undefined
        )
      }
      case 'storage':
        return this.get(params).session.call('storage')
      case 'padState':
        return this.get(params).session.call('padState')
      case 'ran':
        return this.get(params).session.call('ran')
      case 'renderRows':
      case 'pictureRows':
      case 'pixels':
      case 'release':
      {
        const tick = optionalNumber(params, op === 'release' ? 'upTo' : 'tick')
        if (tick === undefined)
          throw new RunnerError('bad_request', 'a tick is required')
        return (await this.get(params).session.call(op, tick)) ?? null
      }
      case 'screenshot':
        return DriveRun.screenshot(
          this.get(params).session,
          resolve(text(params, 'path'))
        )
      case 'close':
        await this.closeSession(text(params, 'session'))
        return {}
      case 'run':
        return this.runTape(params)
      case 'replay':
        return this.replay(params)
      default:
        throw new RunnerError('bad_request', `Unknown op ${op}`)
    }
  }

  async closeAll(): Promise<void>
  {
    for (const id of [...this.sessions.keys()]) await this.closeSession(id)
  }
}

let spool: Spool | null = null

// one message as a control line; a longer one goes to the spool & its line carries {id, ref}
async function reply(value: { id: unknown; [key: string]: unknown })
{
  let line = exactJson(value)
  if (Buffer.byteLength(line) > MAX_CONTROL_LINE_BYTES)
  {
    // only a failure before the spool opens has nowhere to spill, so its message is cut
    const error = value.error as { code: string; message: string } | undefined
    line = spool
      ? exactJson({ id: value.id, ref: await spool.write(line) })
      : exactJson({
          ...value,
          error: { code: error?.code, message: error?.message.slice(0, 2000) },
        })
  }
  process.stdout.write(line + '\n')
}

// a parsed request line, or the spooled request its ref names (which repeats the line's id & op)
async function readRequest(request: unknown): Promise<Params>
{
  if (!isObject(request) || typeof request.op !== 'string')
  {
    throw new RunnerError('bad_request', 'A request is {id, op, ...params}')
  }
  if (request.ref === undefined) return request
  const body = parseExactJson(await spool!.take(request.ref))
  if (
    !isObject(body) ||
    body.id !== request.id ||
    body.op !== request.op ||
    'ref' in body
  )
  {
    throw new RunnerError(
      'bad_ref',
      "A spooled request repeats its line's id & op and holds no ref"
    )
  }
  return body
}

function errorReply(id: unknown, error: unknown, host: TapeHost | null)
{
  const lost = host?.lost
  const code =
    error instanceof RunnerError
      ? error.code
      : lost
        ? 'browser_lost'
        : String((error as Error)?.message ?? '').startsWith('Tape page failed')
          ? 'page_failed'
          : 'failed'
  const message = String((lost ?? (error as Error))?.message ?? error)
  return { id, ok: false, error: { code, message } }
}

async function main(): Promise<void>
{
  const args = parseArgs(process.argv.slice(2))
  const opened = await Spool.open(args.spool)
  spool = opened
  const profile = await loadReplayProfile(args.profile)
  const page = await bundleTapePage()
  const host = await TapeHost.open({
    profile,
    pageScript: page.script,
    channel: args.channel,
    headless: args.headless,
  })
  const runner = new Runner(host, profile, page)
  let unclosed: string | null
  try
  {
    await reply({
      id: null,
      ok: true,
      result: { ready: true, ...runner.identity() },
      spool: opened.dir,
      maxLine: MAX_CONTROL_LINE_BYTES,
    })
    for await (const line of controlLines(process.stdin))
    {
      if (line !== null && !line.trim()) continue
      let id: unknown = null
      try
      {
        if (line === null)
        {
          throw new RunnerError(
            'bad_request',
            `A control line is at most ${MAX_CONTROL_LINE_BYTES} bytes; spool a longer request & send its ref`
          )
        }
        const parsed = parseExactJson(line)
        id = isObject(parsed) ? (parsed.id ?? null) : null
        const request = await readRequest(parsed)
        if (request.op === 'shutdown')
        {
          await reply({ id, ok: true, result: {} })
          break
        }
        const result = await runner.dispatch(request.op as string, request)
        await reply({ id, ok: true, result })
      }
      catch (error)
      {
        await reply(errorReply(id, error, host))
        if (host.lost) break
      }
    }
  }
  finally
  {
    await runner.closeAll().catch(() =>
    {})
    unclosed = await host.close()
    spool = null
    await opened.close().catch(() =>
    {})
  }
  if (unclosed)
  {
    console.error(`Tape browser did not close (${unclosed}); exiting`)
    process.exit(host.lost ? 3 : 0)
  }
  process.exitCode = host.lost ? 3 : 0
}

main().catch(async (error: unknown) =>
{
  await reply(errorReply(null, error, null)).catch(() =>
  {})
  await spool?.close().catch(() =>
  {})
  console.error(error)
  process.exitCode = 2
})
