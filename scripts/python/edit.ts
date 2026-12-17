// scripts/python/edit.ts
// bounded jsonl bridge between scratch_agent.edit & one local edit session

import {
  resourceProfileV1,
  type ResourceProfileNameV1,
} from '@scratch-agent/sb3'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PythonEditRefusalV1,
  PythonEditSessionV1,
  type PythonEditOpenArgsV1,
} from './edit-session.js'

// * stdout carries protocol lines only; anything else a module logs goes to
// stderr, which the python side points at a private log file
console.log = console.error
console.info = console.error
console.debug = console.error
console.warn = console.error

const TOOLKIT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const MAX_REQUEST_BYTES = 16 * 1024
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const DEFAULT_CALL_TIMEOUT_MS = 600_000

// the operator selects one ceiling at launch. a project or command cannot elevate it.
const selected = process.argv[2]
const RESOURCE_PROFILE =
  selected === undefined
    ? undefined
    : resourceProfileV1(selected as ResourceProfileNameV1).name

interface BridgeRequestV1
{
  readonly id: number
  readonly op: string
  readonly args: Record<string, unknown>
}

let session: PythonEditSessionV1 | null = null

function args(value: unknown): Record<string, unknown>
{
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('request args must be an object')
  return value as Record<string, unknown>
}

function text(value: unknown, label: string): string
{
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} must be a non-empty string`)
  return value
}

function timeout(value: unknown): number
{
  if (value === undefined) return DEFAULT_CALL_TIMEOUT_MS
  if (!Number.isSafeInteger(value))
    throw new Error('timeout must be an integer')
  return value as number
}

function live(): PythonEditSessionV1
{
  if (session === null) throw new Error('no edit session is open')
  return session
}

async function openSession(input: Record<string, unknown>): Promise<unknown>
{
  if (session !== null) throw new Error('an edit session is already open')
  const change = args(input.change)
  const open: PythonEditOpenArgsV1 = {
    toolkitRoot: TOOLKIT_ROOT,
    resourceProfile: RESOURCE_PROFILE,
    sourcePath: text(input.sourcePath, 'sourcePath'),
    sessionRoot: text(input.sessionRoot, 'sessionRoot'),
    change: {
      // other kinds pass through so the contract compiler refuses them by name
      kind: change.kind as 'renameSprite',
      target: text(change.target, 'change.target'),
      newName: text(change.newName, 'change.newName'),
    },
    outputBasename: text(input.outputBasename, 'outputBasename'),
    scenarioTicks: Number(input.scenarioTicks),
    callTimeoutMs: timeout(input.callTimeoutMs),
  }
  session = await PythonEditSessionV1.open(open)
  return session.describe()
}

async function stop(): Promise<void>
{
  const current = session
  session = null
  if (current !== null) await current.shutdown()
}

async function dispatch(request: BridgeRequestV1): Promise<unknown>
{
  const input = args(request.args)
  switch (request.op)
  {
    case 'open':
      return openSession(input)
    case 'report':
      return PythonEditSessionV1.report(
        text(input.sessionRoot, 'sessionRoot'),
        RESOURCE_PROFILE
      )
    case 'describe':
      return live().describe()
    case 'status':
      return live().status()
    case 'inspect':
      return live().inspect(args(input.query))
    case 'preview':
      return live().preview()
    case 'apply':
      return live().apply(
        input.preview === undefined || input.preview === null
          ? null
          : args(input.preview)
      )
    case 'checkpoint':
      return live().checkpoint(
        text(input.label, 'label'),
        typeof input.note === 'string' ? input.note : null
      )
    case 'undo':
      return live().undo()
    case 'rollback':
      return live().rollback(args(input.checkpoint))
    case 'evaluate':
      return live().evaluate()
    case 'export':
      return live().export()
    case 'close':
    {
      const closed = await live().close(
        typeof input.reason === 'string' ? input.reason : 'closed from python'
      )
      await stop()
      return closed
    }
    case 'shutdown':
      await stop()
      return { stopped: true }
    default:
      throw new Error(`unknown bridge op ${request.op}`)
  }
}

function failure(error: unknown): Record<string, unknown>
{
  if (error instanceof PythonEditRefusalV1)
    return {
      kind: 'refusal',
      tool: error.tool,
      code: error.code,
      message: error.message.slice(0, 4096),
    }
  const coded = error as { readonly code?: unknown; readonly tool?: unknown }
  if (
    error instanceof Error &&
    typeof coded.code === 'string' &&
    coded.code.includes('.')
  )
    return {
      kind: 'refusal',
      tool: typeof coded.tool === 'string' ? coded.tool : 'bridge',
      code: coded.code,
      message: error.message.slice(0, 4096),
    }
  return {
    kind: 'bridge',
    name: error instanceof Error ? error.name : 'UnknownError',
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      4096
    ),
  }
}

function writeLine(value: unknown): Promise<void>
{
  let line = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES)
    line = `${JSON.stringify({
      id: (value as { readonly id?: unknown }).id ?? null,
      ok: false,
      error: {
        kind: 'refusal',
        tool: 'bridge',
        code: 'python.response_too_large',
        message: `response exceeds ${MAX_RESPONSE_BYTES} bytes; narrow the request`,
      },
    })}\n`
  return new Promise((resolveWrite, rejectWrite) =>
    process.stdout.write(line, (error) =>
      error ? rejectWrite(error) : resolveWrite()
    )
  )
}

async function handle(raw: string): Promise<boolean>
{
  let id: unknown = null
  try
  {
    const request = JSON.parse(raw) as BridgeRequestV1
    id = request.id
    if (!Number.isSafeInteger(request.id) || typeof request.op !== 'string')
      throw new Error('request needs an integer id & a string op')
    const result = await dispatch(request)
    await writeLine({ id, ok: true, result: result ?? null })
    return request.op !== 'shutdown' && request.op !== 'close'
  }
  catch (error)
  {
    await writeLine({ id, ok: false, error: failure(error) })
    return true
  }
}

// reads one request line at a time & refuses any line over its byte cap
async function main(): Promise<void>
{
  let pending = Buffer.alloc(0)
  let running = true
  for await (const chunk of process.stdin)
  {
    pending = Buffer.concat([pending, chunk as Buffer])
    let newline = pending.indexOf(0x0a)
    while (running && newline !== -1 && newline < MAX_REQUEST_BYTES)
    {
      const line = pending.subarray(0, newline).toString('utf8').trim()
      pending = pending.subarray(newline + 1)
      if (line.length > 0) running = await handle(line)
      newline = pending.indexOf(0x0a)
    }
    if (!running) break
    if (pending.byteLength >= MAX_REQUEST_BYTES)
    {
      await writeLine({
        id: null,
        ok: false,
        error: failure(new Error('request line exceeds its byte cap')),
      })
      break
    }
  }
  await stop()
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () =>
  {
    void stop().finally(() => process.exit(1))
  })

main().then(
  () => process.exit(0),
  (error: unknown) =>
  {
    console.error(error)
    void stop().finally(() => process.exit(1))
  }
)
