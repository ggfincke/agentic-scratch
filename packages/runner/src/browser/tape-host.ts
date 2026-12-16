// packages/runner/src/browser/tape-host.ts
// node host for tape pages: one headless chromium & a context per session that serves only its own admitted archive

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import {
  resolveHardBoundedSb3Limits,
  resourceProfileV1,
  unpackSb3,
  type ResourceProfileNameV1,
  type Sb3Limits,
} from '@scratch-agent/sb3'
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from 'playwright'

import { RENDERED_BROWSER_GL_ARGS } from './browser-config.js'
import { PROJECT_PART_BYTES } from './project-parts.js'
import type { ReplayProfileV1 } from './tape-profile.js'
import { tapePageProfile } from './tape-profile.js'
import type {
  TapeArchiveSettingsV1,
  TapeClockV1,
  TapePageApiV1,
  TapePageMethodV1,
} from './tape-trace.js'

export interface TapeHostOptionsV1
{
  profile: ReplayProfileV1
  // the bundled tape-page-entry script
  pageScript: string | Uint8Array
  // the trusted budget every archive is admitted under before a page sees it (standard by default)
  resourceProfile?: ResourceProfileNameV1
  // a playwright channel (e.g. chrome) when its own chromium is absent
  channel?: string
  headless?: boolean
  log?: (line: string) => void
}

export interface TapeSessionOptionsV1
{
  archive: Uint8Array
  // the sha-256 the caller selected the archive by, checked before admission & before any page loads it
  expectedSha256?: string
  // saved values the page's storage key starts w/, as a returning player's browser holds them
  localStorage?: Record<string, unknown> | null
  // device scale factor (2 draws TurboWarp's hq pen layer at 2x)
  scale?: number | null
  allowNondeterministic?: boolean
  readyTimeoutMs?: number
  // the most one page call may run before the session is cancelled & closed
  callTimeoutMs?: number
}

export type TapeHostErrorCodeV1 =
  | 'bad_request'
  | 'host_unavailable'
  | 'archive_mismatch'
  | 'archive_refused'
  | 'call_timeout'
  | 'cancelled'

// a refusal or stop the host itself decides, w/ a stable code a runner can report
export class TapeHostError extends Error
{
  constructor(
    readonly code: TapeHostErrorCodeV1,
    message: string,
    options?: ErrorOptions
  )
  {
    super(message, options)
    this.name = 'TapeHostError'
  }
}

type Resource = [body: string | Buffer, type: string]

const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

const bufferOf = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

// * no listener serves pages: each context fulfills this synthetic https origin itself, so no other process, user or
//   session can fetch a session's archive
const ORIGIN = 'https://tape.local'
const ARCHIVE_PATH = '/archive.sb3'
const DEFAULT_CALL_TIMEOUT_MS = 180_000
const CANCEL_HOOK_MS = 1_000
const CONTEXT_CLOSE_MS = 10_000

const PAGE_HTML =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>tape</title>' +
  '<small id="status">loading</small><div id="app" style="width:640px;height:360px"></div>' +
  '<script type="module" src="/tape.js"></script></html>'

// resolves after ms, never rejecting, so a bounded wait can race it
const delay = (ms: number) =>
  new Promise<void>((done) => setTimeout(done, ms).unref?.())

// every allowlisted extension's vendored bytes, refused when they differ from the profile's pin
async function extensionResources(
  profile: ReplayProfileV1
): Promise<Array<[string, Resource]>>
{
  return Promise.all(
    profile.extensions.map(async (entry): Promise<[string, Resource]> =>
    {
      const bytes = new Uint8Array(await readFile(entry.file))
      if (sha256(bytes) !== entry.sha256)
      {
        throw new Error(`Vendored extension ${entry.file} differs from its pin`)
      }
      return [entry.route, [bufferOf(bytes), 'text/javascript']]
    })
  )
}

// snapshots the caller's archive once, matches it to the identity it was selected by & admits it under limits
async function admitTapeArchive(
  archive: Uint8Array,
  expectedSha256: string | undefined,
  limits: Sb3Limits
): Promise<{ bytes: Buffer; sha256: string }>
{
  if (!(archive instanceof Uint8Array))
    throw new TapeHostError('bad_request', 'A tape archive is bytes')
  if (
    expectedSha256 !== undefined &&
    !/^[0-9a-f]{64}$/.test(String(expectedSha256))
  )
  {
    throw new TapeHostError(
      'bad_request',
      'expectedSha256 is 64 lowercase hex digits'
    )
  }
  if (archive.byteLength > limits.maxCompressedBytes)
  {
    throw new TapeHostError(
      'archive_refused',
      `Archive refused: .sb3 exceeds ${limits.maxCompressedBytes} compressed bytes`
    )
  }
  const bytes = Buffer.from(archive)
  const digest = sha256(bytes)
  if (expectedSha256 !== undefined && digest !== expectedSha256)
  {
    throw new TapeHostError(
      'archive_mismatch',
      `Archive sha256 ${digest} is not the expected ${expectedSha256}`
    )
  }
  try
  {
    await unpackSb3(bytes, { limits })
  }
  catch (cause)
  {
    throw new TapeHostError(
      'archive_refused',
      `Archive refused: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }
  return { bytes, sha256: digest }
}

// the archive's parts index at ?parts & part i at ?part=i (project-parts.ts), or null for any other query
function archivePart(
  bytes: Buffer,
  url: URL
): { contentType: string; body: string | Buffer } | null
{
  const parts = Math.max(1, Math.ceil(bytes.byteLength / PROJECT_PART_BYTES))
  if (url.search === '?parts')
  {
    return {
      contentType: 'application/json',
      body: JSON.stringify({ byteLength: bytes.byteLength, parts }),
    }
  }
  const part = Number(url.searchParams.get('part'))
  if (!url.searchParams.has('part') || !Number.isInteger(part)) return null
  if (part < 0 || part >= parts) return null
  return {
    contentType: 'application/octet-stream',
    body: bytes.subarray(
      part * PROJECT_PART_BYTES,
      (part + 1) * PROJECT_PART_BYTES
    ),
  }
}

export class TapeHost
{
  externalRequests = 0
  readonly origin = `${ORIGIN}/`
  private lostError: Error | null = null
  private closing = false
  private readonly pendingCalls = new Set<(error: Error) => void>()
  private readonly guards = new Set<Promise<void>>()
  private readonly sessions = new Set<TapeHostSession>()
  private nextId = 1

  private constructor(
    readonly profile: ReplayProfileV1,
    readonly resourceProfile: ResourceProfileNameV1,
    readonly browser: Browser,
    private readonly archiveLimits: Sb3Limits,
    private readonly resources: ReadonlyMap<string, Resource>,
    private readonly log: (line: string) => void
  )
  {}

  static async open(options: TapeHostOptionsV1): Promise<TapeHost>
  {
    const log = options.log ?? ((line: string) => console.error(line))
    const { name, archiveDefaults } = resourceProfileV1(
      options.resourceProfile ?? 'standard'
    )
    const archiveLimits = resolveHardBoundedSb3Limits(archiveDefaults, name)
    const script = options.pageScript
    const resources = new Map<string, Resource>([
      ['/', [PAGE_HTML, 'text/html']],
      [
        '/tape.js',
        [
          typeof script === 'string' ? script : bufferOf(script),
          'text/javascript',
        ],
      ],
      [
        '/profile.json',
        [JSON.stringify(tapePageProfile(options.profile)), 'application/json'],
      ],
      ...(await extensionResources(options.profile)),
    ])
    const browser = await chromium.launch({
      headless: options.headless ?? true,
      channel: options.channel,
      args: [...RENDERED_BROWSER_GL_ARGS],
    })
    const host = new TapeHost(
      options.profile,
      name,
      browser,
      archiveLimits,
      resources,
      log
    )
    browser.on('disconnected', () =>
    {
      if (!host.closing)
      {
        host.lose(
          new Error(
            'Tape browser disconnected (it crashed or was killed or closed)'
          )
        )
      }
    })
    return host
  }

  get lost(): Error | null
  {
    return this.lostError
  }

  browserVersion(): string
  {
    return this.browser.version()
  }

  // rejects every in-flight call once the browser or a page is lost
  lose(error: Error): void
  {
    this.lostError ??= error
    for (const reject of this.pendingCalls) reject(this.lostError)
  }

  async whileConnected<T>(operation: () => Promise<T>): Promise<T>
  {
    if (this.lostError) throw this.lostError
    let reject: (error: Error) => void = () =>
    {}
    const loss = new Promise<never>((_, fail) =>
    {
      reject = fail
    })
    loss.catch(() =>
    {})
    this.pendingCalls.add(reject)
    try
    {
      return await Promise.race([operation(), loss])
    }
    finally
    {
      this.pendingCalls.delete(reject)
    }
  }

  // admits the archive, then opens a context & page on it & waits for the page api; a failed open leaves nothing open
  async openSession(options: TapeSessionOptionsV1): Promise<TapeHostSession>
  {
    if (this.lostError) throw this.lostError
    if (this.closing)
      throw new TapeHostError('host_unavailable', 'The tape host is closing')
    const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    if (!Number.isSafeInteger(callTimeoutMs) || callTimeoutMs <= 0)
    {
      throw new TapeHostError(
        'bad_request',
        'callTimeoutMs is a positive integer'
      )
    }
    const archive = await admitTapeArchive(
      options.archive,
      options.expectedSha256,
      this.archiveLimits
    )
    const context = await this.browser.newContext({
      viewport: this.profile.viewport,
      serviceWorkers: 'block',
      ...(options.scale ? { deviceScaleFactor: options.scale } : {}),
    })
    const session = new TapeHostSession(
      this,
      `s${this.nextId++}`,
      context,
      archive,
      callTimeoutMs
    )
    this.sessions.add(session)
    try
    {
      if (this.closing)
        throw new TapeHostError('host_unavailable', 'The tape host is closing')
      await session.open(options)
    }
    catch (error)
    {
      await session.close()
      throw error
    }
    return session
  }

  // serves the page, its pinned extensions & this session's archive; every other request is aborted & counted, so a
  // run never depends on the network
  async serve(
    context: BrowserContext,
    session: TapeHostSession
  ): Promise<void>
  {
    // a response that fails aborts its request, so the page fails fast instead of waiting out its deadline
    await context.route('**/*', (route) =>
      this.respond(route, session).catch(() => route.abort().catch(() =>
      {}))
    )
  }

  private async respond(route: Route, session: TapeHostSession): Promise<void>
  {
    const url = new URL(route.request().url())
    if (url.origin !== ORIGIN)
    {
      this.externalRequests++
      session.blocked = true
      this.log(`blocked external request ${route.request().url()}`)
      const aborted = route.abort()
      this.guards.add(aborted)
      aborted.finally(() => this.guards.delete(aborted)).catch(() =>
      {})
      return aborted
    }
    const resource =
      url.pathname === ARCHIVE_PATH
        ? session.archivePart(url)
        : this.resources.has(url.pathname)
          ? {
              contentType: this.resources.get(url.pathname)![1],
              body: this.resources.get(url.pathname)![0],
            }
          : null
    if (!resource) return route.fulfill({ status: 404, body: '' })
    return route.fulfill({
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      ...resource,
    })
  }

  isClosing(): boolean
  {
    return this.closing
  }

  forget(session: TapeHostSession): void
  {
    this.sessions.delete(session)
  }

  // settles request accounting, closes every page & the browser; returns why the browser did not close, or null
  async close(): Promise<string | null>
  {
    await Promise.allSettled(this.guards)
    this.closing = true
    for (const session of [...this.sessions]) await session.close()
    let timer: ReturnType<typeof setTimeout> | undefined
    try
    {
      return await Promise.race([
        this.browser.close().then(
          () => null,
          (error: unknown) => `close rejected: ${String(error).split('\n')[0]}`
        ),
        new Promise<string>((done) =>
        {
          timer = setTimeout(done, 10000, 'close timed out after 10 s')
        }),
      ])
    }
    finally
    {
      clearTimeout(timer)
    }
  }
}

type PageArgs<M extends TapePageMethodV1> = Parameters<TapePageApiV1[M]>
type PageResult<M extends TapePageMethodV1> = Awaited<
  ReturnType<TapePageApiV1[M]>
>

export class TapeHostSession
{
  blocked = false
  clock: TapeClockV1 = 'real'
  settings: TapeArchiveSettingsV1 = { width: 0, height: 0, framerate: 0 }
  refusals: string[] = []
  pageError: string | null = null
  readonly route = ARCHIVE_PATH
  readonly sha256: string
  private page: Page | null = null
  private closed = false
  private failure: TapeHostError | null = null
  private readonly archive: Buffer
  // rejects every in-flight call once the session stops or closes
  private readonly pendingCalls = new Set<(error: Error) => void>()

  private rejectStopped(error: Error): void
  {
    for (const fail of this.pendingCalls) fail(error)
    this.pendingCalls.clear()
  }

  constructor(
    private readonly host: TapeHost,
    readonly id: string,
    private readonly context: BrowserContext,
    archive: { bytes: Buffer; sha256: string },
    private readonly callTimeoutMs: number
  )
  {
    this.archive = archive.bytes
    this.sha256 = archive.sha256
  }

  archivePart(url: URL): ReturnType<typeof archivePart>
  {
    return this.closed ? null : archivePart(this.archive, url)
  }

  async open(options: TapeSessionOptionsV1): Promise<void>
  {
    const { host, context } = this
    await host.serve(context, this)
    const storageKey = host.profile.storageKey
    if (options.localStorage && storageKey)
    {
      await context.addInitScript(
        ([local, key, value]: [string, string, string]) =>
        {
          if (location.href.startsWith(local)) localStorage.setItem(key, value)
        },
        [
          host.origin,
          storageKey,
          JSON.stringify({ time: 0, data: options.localStorage }),
        ] as [string, string, string]
      )
    }
    const page = await context.newPage()
    page.on('crash', () =>
      host.lose(
        new Error(
          `Tape page ${this.id} crashed (out of memory, a gpu fault or a kill)`
        )
      )
    )
    // only close() closes a page, so one closing under the run means its browser went away
    page.on('close', () =>
    {
      if (!this.closed && !host.isClosing())
      {
        host.lose(new Error(`Tape page ${this.id} closed under the run`))
      }
    })
    const failed = new Promise<never>((_, reject) =>
      page.on('pageerror', (error) =>
      {
        this.pageError ??= error.message
        reject(new Error(`Tape page failed: ${error.message}`))
      })
    )
    failed.catch(() =>
    {})
    const query = `?archive=${encodeURIComponent(this.route)}${options.allowNondeterministic ? '&nondeterministic=1' : ''}`
    await host.whileConnected(() => page.goto(host.origin + query))
    await host.whileConnected(() =>
      Promise.race([
        page.waitForFunction(
          () =>
            (window as unknown as { scratchAgentTape?: { ready?: boolean } })
              .scratchAgentTape?.ready,
          null,
          { timeout: options.readyTimeoutMs ?? 180000 }
        ),
        failed,
      ])
    )
    this.page = page
    const info = await host.whileConnected(() =>
      page.evaluate(() =>
      {
        const api = (window as unknown as { scratchAgentTape: TapePageApiV1 })
          .scratchAgentTape
        return {
          clock: api.clock,
          settings: api.settings,
          refusals: api.refusals,
        }
      })
    )
    Object.assign(this, info)
  }

  // calls one page api method w/ one json argument, within the session's call deadline
  async call<M extends TapePageMethodV1>(
    method: M,
    ...args: PageArgs<M>
  ): Promise<PageResult<M>>
  {
    const page = this.page
    if (this.failure) throw this.failure
    if (!page || this.closed)
      throw new Error(`Tape session ${this.id} is closed`)
    if (this.pageError) throw new Error(`Tape page failed: ${this.pageError}`)
    const work = this.host.whileConnected(() =>
      page.evaluate(
        ([name, values]) =>
        {
          const api = (
            window as unknown as {
              scratchAgentTape: Record<string, (...rest: unknown[]) => unknown>
            }
          ).scratchAgentTape
          return api[name]!(...values)
        },
        [method, args] as [string, unknown[]]
      )
    ) as Promise<PageResult<M>>
    work.catch(() =>
    {})
    let timer: ReturnType<typeof setTimeout> | undefined
    let rejectCall: (error: Error) => void = () =>
    {}
    const expired = new Promise<never>((_, fail) =>
    {
      rejectCall = fail
      this.pendingCalls.add(fail)
      timer = setTimeout(
        () =>
          fail(
            new TapeHostError(
              'call_timeout',
              `Tape call ${method} on session ${this.id} ran past ${this.callTimeoutMs} ms`
            )
          ),
        this.callTimeoutMs
      )
    })
    try
    {
      return await Promise.race([work, expired])
    }
    catch (error)
    {
      if (error instanceof TapeHostError && error.code === 'call_timeout')
        await this.stop(error)
      throw error
    }
    finally
    {
      this.pendingCalls.delete(rejectCall)
      clearTimeout(timer)
    }
  }

  // stops a running call & closes the session; every later call throws the reason
  async cancel(reason: string): Promise<void>
  {
    await this.stop(
      new TapeHostError(
        'cancelled',
        `Tape session ${this.id} cancelled: ${reason}`
      )
    )
  }

  // * the page's run loop stops at its next step; a step stuck in synchronous project code ends only w/ its context
  private async stop(error: TapeHostError): Promise<void>
  {
    if (this.closed) return
    this.failure ??= error
    this.rejectStopped(this.failure)
    const page = this.page
    if (page)
    {
      await Promise.race([
        page
          .evaluate(
            (reason) =>
              (
                window as unknown as {
                  scratchAgentTapeCancel?: (reason: string) => void
                }
              ).scratchAgentTapeCancel?.(reason),
            this.failure.message
          )
          .catch(() =>
          {}),
        delay(CANCEL_HOOK_MS),
      ])
    }
    await this.close()
  }

  async close(): Promise<void>
  {
    if (this.closed) return
    this.closed = true
    this.rejectStopped(
      this.failure ?? new Error(`Tape session ${this.id} is closed`)
    )
    this.host.forget(this)
    await Promise.race([
      this.context.close().catch(() =>
      {}),
      delay(CONTEXT_CLOSE_MS),
    ])
  }
}
