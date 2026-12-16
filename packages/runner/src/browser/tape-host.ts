// packages/runner/src/browser/tape-host.ts
// node host for tape pages: a local server, one headless chromium & a context per session w/ network & loss guards

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'

import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from 'playwright'

import { RENDERED_BROWSER_GL_ARGS } from './browser-config.js'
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
  // a playwright channel (e.g. chrome) when its own chromium is absent
  channel?: string
  headless?: boolean
  log?: (line: string) => void
}

export interface TapeSessionOptionsV1
{
  archive: Uint8Array
  // saved values the page's storage key starts w/, as a returning player's browser holds them
  localStorage?: Record<string, unknown> | null
  // device scale factor (2 draws TurboWarp's hq pen layer at 2x)
  scale?: number | null
  allowNondeterministic?: boolean
  readyTimeoutMs?: number
}

type Resource = [body: string | Uint8Array, type: string]

const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

const PAGE_HTML =
  '<!doctype html><html lang="en"><meta charset="utf-8"><title>tape</title>' +
  '<small id="status">loading</small><div id="app" style="width:640px;height:360px"></div>' +
  '<script type="module" src="/tape.js"></script></html>'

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
      return [entry.route, [bytes, 'text/javascript']]
    })
  )
}

export class TapeHost
{
  externalRequests = 0
  private lostError: Error | null = null
  private closing = false
  private readonly pendingCalls = new Set<(error: Error) => void>()
  private readonly guards = new Set<Promise<void>>()
  private readonly sessions = new Set<TapeHostSession>()
  private nextId = 1

  private constructor(
    readonly profile: ReplayProfileV1,
    readonly origin: string,
    readonly browser: Browser,
    private readonly server: Server,
    private readonly resources: Map<string, Resource>,
    private readonly log: (line: string) => void
  )
  {}

  static async open(options: TapeHostOptionsV1): Promise<TapeHost>
  {
    const log = options.log ?? ((line: string) => console.error(line))
    const resources = new Map<string, Resource>([
      ['/', [PAGE_HTML, 'text/html']],
      ['/tape.js', [options.pageScript, 'text/javascript']],
      [
        '/profile.json',
        [JSON.stringify(tapePageProfile(options.profile)), 'application/json'],
      ],
      ...(await extensionResources(options.profile)),
    ])
    // a request target that is not a url gets 400, never a crash
    const server = createServer((request, response) =>
    {
      let resource: Resource | undefined
      try
      {
        resource = resources.get(
          new URL(request.url ?? '/', 'http://localhost').pathname
        )
      }
      catch
      {
        response.writeHead(400).end()
        return
      }
      if (!resource)
      {
        response.writeHead(404).end()
        return
      }
      response
        .writeHead(200, {
          'Content-Type': resource[1],
          'Cache-Control': 'no-store',
        })
        .end(resource[0])
    })
    await new Promise<void>((done, fail) =>
      server.once('error', fail).listen(0, '127.0.0.1', done)
    )
    const address = server.address()
    if (!address || typeof address === 'string')
    {
      server.close()
      throw new Error('Tape server has no port')
    }
    const origin = `http://127.0.0.1:${address.port}/`
    let browser: Browser
    try
    {
      browser = await chromium.launch({
        headless: options.headless ?? true,
        channel: options.channel,
        args: [...RENDERED_BROWSER_GL_ARGS],
      })
    }
    catch (error)
    {
      server.close()
      throw error
    }
    const host = new TapeHost(
      options.profile,
      origin,
      browser,
      server,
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

  // opens a context & page on archive bytes & waits for the page api
  async openSession(options: TapeSessionOptionsV1): Promise<TapeHostSession>
  {
    const id = `s${this.nextId++}`
    const route = `/archives/${id}.sb3`
    this.resources.set(route, [options.archive, 'application/octet-stream'])
    const context = await this.browser.newContext({
      viewport: this.profile.viewport,
      ...(options.scale ? { deviceScaleFactor: options.scale } : {}),
    })
    const session = new TapeHostSession(
      this,
      id,
      context,
      route,
      sha256(options.archive)
    )
    try
    {
      await session.open(options)
    }
    catch (error)
    {
      await session.close()
      throw error
    }
    this.sessions.add(session)
    return session
  }

  // every request off the local origin is aborted & counted, so a run never depends on the network
  async guard(
    context: BrowserContext,
    session: TapeHostSession
  ): Promise<void>
  {
    await context.route(
      (url) => !url.href.startsWith(this.origin),
      (route) =>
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
    )
  }

  isClosing(): boolean
  {
    return this.closing
  }

  forget(session: TapeHostSession): void
  {
    this.sessions.delete(session)
    this.resources.delete(session.route)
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
      if (this.server.listening) this.server.close()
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
  private page: Page | null = null
  private closed = false

  constructor(
    private readonly host: TapeHost,
    readonly id: string,
    private readonly context: BrowserContext,
    readonly route: string,
    readonly sha256: string
  )
  {}

  async open(options: TapeSessionOptionsV1): Promise<void>
  {
    const { host, context } = this
    await host.guard(context, this)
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

  // calls one page api method w/ one json argument
  async call<M extends TapePageMethodV1>(
    method: M,
    ...args: PageArgs<M>
  ): Promise<PageResult<M>>
  {
    const page = this.page
    if (!page || this.closed)
      throw new Error(`Tape session ${this.id} is closed`)
    if (this.pageError) throw new Error(`Tape page failed: ${this.pageError}`)
    return this.host.whileConnected(() =>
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
  }

  async close(): Promise<void>
  {
    if (this.closed) return
    this.closed = true
    this.host.forget(this)
    await this.context.close().catch(() =>
    {})
  }
}
