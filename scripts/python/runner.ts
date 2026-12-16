// scripts/python/runner.ts
// jsonl tape runner the python client drives: open archives, start, inject, advance, observe, run & replay tapes

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  exactJson,
  normalizeTapeEvents,
  parseExactJson,
  TapeHost,
  TapeHostError,
  validateEvents,
  type ReplayProfileV1,
  type TapeHostSession,
  type TapeStartOptionsV1,
  type TapeStopWhenV1,
  type TapeTraceHeaderV2,
  type TapeTraceIdentityV2,
} from '@scratch-agent/runner'
import {
  RESOURCE_PROFILE_NAMES_V1,
  resourceProfileV1,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'

import {
  DriveRun,
  tapeEvents,
  tapeOptions,
  traceCheck,
  type DriveSessionMeta,
} from './runner-drive.js'
import {
  bundleTapePage,
  loadReplayProfile,
  traceIdentity,
} from './runner-page.js'
import { openTrace, TraceWriter } from './runner-trace.js'
import {
  controlLines,
  MAX_CONTROL_LINE_BYTES,
  RunnerError,
  Spool,
} from './runner-wire.js'

type Params = Record<string, unknown>

interface OpenSession
{
  // the wire id: the first page's host id, kept across restarts so the client's handle holds
  id: string
  // the host session the wire id currently names; a restart swaps in a fresh one
  session: TapeHostSession
  meta: DriveSessionMeta & { archivePath: string }
  allowNondeterministic: boolean
  run: DriveRun | null
  // a start reached this page, so the next start opens a fresh one
  used: boolean
}

// a trace this runner wrote, keyed by its file's content sha-256: the archive the run read
interface RecordedTrace
{
  archivePath: string
  archiveSha256: string
}

function usage(): never
{
  throw new RunnerError(
    'bad_request',
    `Use [--profile /abs/replay-profile.ts] [--resource-profile ${RESOURCE_PROFILE_NAMES_V1.join('|')}] [--spool /abs/dir] [--channel chrome] [--headed]`
  )
}

interface RunnerArgs
{
  profile: string | null
  resourceProfile: ResourceProfileNameV1
  spool: string | null
  channel?: string
  headless: boolean
}

// w/o --profile the runner uses the toolkit's Scratch profile; w/o --spool it makes & removes its own spool dir
function parseArgs(argv: string[]): RunnerArgs
{
  let profile: string | null = null
  let resourceProfile: ResourceProfileNameV1 = 'standard'
  let spool: string | null = null
  let channel: string | undefined
  let headless = true
  const value = (i: number) => argv[i] || usage()
  for (let i = 0; i < argv.length; i++)
  {
    const flag = argv[i]
    if (flag === '--profile') profile = value(++i)
    else if (flag === '--resource-profile')
    {
      const name = value(++i)
      if (!(RESOURCE_PROFILE_NAMES_V1 as readonly string[]).includes(name))
        usage()
      resourceProfile = name as ResourceProfileNameV1
    }
    else if (flag === '--spool') spool = resolve(value(++i))
    else if (flag === '--channel') channel = value(++i)
    else if (flag === '--headed') headless = false
    else usage()
  }
  return { profile, resourceProfile, spool, channel, headless }
}

// an archive's bytes, refused past maxBytes before any is read & refused if the file changes size mid-read
async function readArchive(
  path: string,
  maxBytes: number
): Promise<Uint8Array>
{
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
  )
  try
  {
    const info = await file.stat()
    if (!info.isFile())
      throw new RunnerError('bad_archive', `Archive ${path} is not a file`)
    if (info.size > maxBytes)
    {
      throw new RunnerError(
        'too_large',
        `Archive ${path} is ${info.size} bytes, past this resource profile's ${maxBytes}`
      )
    }
    const bytes = new Uint8Array(info.size)
    let filled = 0
    while (filled < bytes.length)
    {
      const { bytesRead } = await file.read(
        bytes,
        filled,
        bytes.length - filled,
        filled
      )
      if (!bytesRead) break
      filled += bytesRead
    }
    const after = await file.read(new Uint8Array(1), 0, 1, filled)
    if (filled !== info.size || after.bytesRead)
      throw new RunnerError(
        'bad_archive',
        `Archive ${path} changed while it was read`
      )
    return bytes
  }
  finally
  {
    await file.close()
  }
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
  private readonly recorded = new Map<string, RecordedTrace>()

  constructor(
    private readonly host: TapeHost,
    private readonly profile: ReplayProfileV1,
    private readonly runtime: TapeTraceIdentityV2,
    // the resource profile's archive budget, applied before any archive byte is read
    private readonly maxArchiveBytes: number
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
      page: this.runtime.page,
      browser: this.runtime.browser,
      config: this.runtime.config,
    }
  }

  // a host page on a bounded read of the archive; expectedSha256 refuses other bytes before the page loads them
  private async openPage(
    meta: OpenSession['meta'],
    allowNondeterministic: boolean,
    expectedSha256?: string
  ): Promise<TapeHostSession>
  {
    const archive = await readArchive(meta.archivePath, this.maxArchiveBytes)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    if (expectedSha256 !== undefined && sha256 !== expectedSha256)
    {
      throw new RunnerError(
        'archive_mismatch',
        `Archive sha256 ${sha256} is not the expected ${expectedSha256}; a replay may pass compareArchive to compare them`
      )
    }
    return this.host.openSession({
      archive,
      localStorage: meta.localStorage,
      scale: meta.scale,
      allowNondeterministic,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
    })
  }

  async openSession(
    params: Params,
    expectedSha256?: string
  ): Promise<OpenSession>
  {
    const archivePath = resolve(text(params, 'archive'))
    const localStorage = optionalObject(params, 'localStorage')
    const scale = optionalNumber(params, 'scale') ?? null
    if (scale !== null && !(scale > 0))
    {
      throw new RunnerError('bad_request', 'scale must be a positive number')
    }
    const meta = { archivePath, localStorage, scale }
    const allowNondeterministic = params.allowNondeterministic === true
    const session = await this.openPage(
      meta,
      allowNondeterministic,
      expectedSha256
    )
    const open: OpenSession = {
      id: session.id,
      session,
      meta,
      allowNondeterministic,
      run: null,
      used: false,
    }
    this.sessions.set(open.id, open)
    return open
  }

  private async closeSession(id: string): Promise<void>
  {
    const open = this.sessions.get(id)
    if (!open) return
    this.sessions.delete(id)
    await open.run?.abandon()
    await open.session.close()
  }

  // registers a finished run's trace file so a replay of exactly those bytes may omit its archive
  private remember(open: OpenSession, run: DriveRun): void
  {
    if (run.traceFileSha256)
    {
      this.recorded.set(run.traceFileSha256, {
        archivePath: open.meta.archivePath,
        archiveSha256: run.session.sha256,
      })
    }
  }

  // * a page a start already reached keeps the project state its run left, so another start runs on a fresh page of
  //   the same archive bytes; the current run & page stay live until the replacement has started
  private async startRun(open: OpenSession, params: Params): Promise<DriveRun>
  {
    const tape = tapeEvents(params.tape, this.profile)
    const options = startOptions(params.options)
    const trace =
      params.trace === undefined || params.trace === null
        ? null
        : resolve(text(params, 'trace'))
    const writer = trace ? await TraceWriter.reserve(trace) : null
    let fresh: TapeHostSession | null = null
    try
    {
      if (open.used)
      {
        fresh = await this.openPage(
          open.meta,
          open.allowNondeterministic,
          open.session.sha256
        )
      }
      open.used = true
      const run = await DriveRun.start({
        host: this.host,
        session: fresh ?? open.session,
        meta: open.meta,
        tape,
        options,
        identity: this.runtime,
        writer,
      })
      const replaced = fresh ? { session: open.session, run: open.run } : null
      if (fresh) open.session = fresh
      fresh = null
      open.run = run
      if (replaced)
      {
        await replaced.run?.abandon()
        await replaced.session.close()
      }
      return run
    }
    catch (error)
    {
      await writer?.abandon()
      await fresh?.close()
      throw error
    }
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
      this.remember(open, run)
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

  // * exact replay needs the recording's runtime: its profile, effective config, page bundle, browser & extension pins
  private checkRuntime(header: TapeTraceHeaderV2): void
  {
    if (header.profile !== this.profile.id)
    {
      throw new RunnerError(
        'profile_mismatch',
        `The trace was recorded under profile ${header.profile}; this runner has ${this.profile.id}`
      )
    }
    const recorded = header.identity
    const checks: Array<[string, unknown, unknown]> = [
      ['config', recorded.config, this.runtime.config],
      [
        'extension',
        exactJson(Object.entries(recorded.extensions).sort()),
        exactJson(Object.entries(this.runtime.extensions).sort()),
      ],
      ['page', recorded.page, this.runtime.page],
      ['browser', recorded.browser, this.runtime.browser],
    ]
    for (const [field, was, is] of checks)
    {
      if (was !== is)
      {
        throw new RunnerError(
          `${field}_mismatch`,
          `The trace's ${field} identity differs from this runner's, so it cannot replay exactly`
        )
      }
    }
  }

  // * the archive is the operator's explicit one, or for a trace this runner itself wrote (matched by its bytes) the
  //   archive that run read; a trace's own archive path is never followed
  private async replayArchive(
    params: Params,
    reader: Awaited<ReturnType<typeof openTrace>>
  ): Promise<string>
  {
    if (params.archive !== undefined && params.archive !== null)
      return resolve(text(params, 'archive'))
    const recorded = this.recorded.get(await reader.contentSha256())
    if (!recorded || recorded.archiveSha256 !== reader.header.archive.sha256)
    {
      throw new RunnerError(
        'bad_request',
        'Pass archive: only a trace this runner recorded may omit it'
      )
    }
    return recorded.archivePath
  }

  // reruns a recorded trace's effective tape on an authorized archive to its realized endpoint & compares rows
  private async replay(params: Params)
  {
    const reader = await openTrace(resolve(text(params, 'trace')))
    try
    {
      const { header, end } = reader
      this.checkRuntime(header)
      // events already use resolved keys & the final frame may cross the planned horizon
      const tape = normalizeTapeEvents(end.tape, {
        ...tapeOptions(this.profile),
        keys: {},
      })
      const options = startOptions(header.options)
      const archive = await this.replayArchive(params, reader)
      const compareArchive = params.compareArchive === true
      const out = typeof params.out === 'string' ? resolve(params.out) : null
      const writer = out ? await TraceWriter.reserve(out) : null
      let open: OpenSession | null = null
      try
      {
        open = await this.openSession(
          {
            archive,
            localStorage: header.localStorage,
            scale: header.scale,
            allowNondeterministic: params.allowNondeterministic,
          },
          compareArchive ? undefined : header.archive.sha256
        )
        open.used = true
        const archiveChanged = open.session.sha256 !== header.archive.sha256
        if (archiveChanged && !compareArchive)
        {
          throw new RunnerError(
            'archive_mismatch',
            `Archive sha256 ${open.session.sha256} is not the trace's ${String(header.archive.sha256)}; pass compareArchive to compare them`
          )
        }
        const check = traceCheck(reader)
        const run = await DriveRun.start({
          host: this.host,
          session: open.session,
          meta: open.meta,
          tape,
          options,
          identity: this.runtime,
          writer,
          check,
        })
        open.run = run
        if (exactJson(run.initial) !== exactJson(header.initial))
        {
          check.verdict.identical = false
          check.verdict.firstDifference = {
            tick: 0,
            field: 'initial',
            expected: header.initial,
            actual: run.initial,
          }
        }
        const full = params.full === true
        // * the recording's realized endpoint, not its planned horizon, so an early stop (even at 0) replays as one
        await run.advance({
          until: end.endpoint,
          collect: false,
          halt: () => !full && check.verdict.firstDifference !== null,
        })
        const replayed = await run.finish()
        this.remember(open, run)
        const differ = (field: string, expected: unknown, actual: unknown) =>
        {
          if (!check.verdict.identical) return
          check.verdict.identical = false
          check.verdict.firstDifference = {
            tick: replayed.endpoint,
            field,
            expected,
            actual,
          }
        }
        if (replayed.endpoint !== end.endpoint)
          differ('endpoint', end.endpoint, replayed.endpoint)
        if (replayed.traceSha256 !== end.traceSha256)
          differ('traceSha256', end.traceSha256, replayed.traceSha256)
        const { tape: _tape, ...summary } = replayed
        return {
          ...check.verdict,
          archiveChanged,
          recorded: {
            traceSha256: end.traceSha256,
            rows: end.rows,
            lastTick: end.lastTick,
            endpoint: end.endpoint,
          },
          summary,
          identity: this.identity(),
        }
      }
      catch (error)
      {
        await writer?.abandon()
        throw error
      }
      finally
      {
        if (open) await this.closeSession(open.id)
      }
    }
    finally
    {
      await reader.close()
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
      case 'hold':
      {
        const { run } = this.running(params)
        const ticks = params.ticks
        if (!Number.isInteger(ticks) || (ticks as number) < 1)
        {
          throw new RunnerError(
            'bad_request',
            'ticks must be a positive integer'
          )
        }
        return run.hold(
          text(params, 'key'),
          ticks as number,
          optionalNumber(params, 'tick')
        )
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
        const { open, run } = this.running(params)
        const { tape: _tape, ...end } = await run.finish()
        this.remember(open, run)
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
    error instanceof RunnerError || error instanceof TapeHostError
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
    resourceProfile: args.resourceProfile,
  })
  const runner = new Runner(
    host,
    profile,
    traceIdentity(profile, page, host.browserVersion()),
    resourceProfileV1(args.resourceProfile).archiveDefaults.maxCompressedBytes
  )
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
