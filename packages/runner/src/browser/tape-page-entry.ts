// packages/runner/src/browser/tape-page-entry.ts
// tape page entry: load the served profile & archive into scaffolding, then install window.scratchAgentTape

import * as ScaffoldingNS from '@turbowarp/scaffolding'

import type { TapePageProfileV1 } from './tape-profile.js'
import { createTapeSession } from './tape-session.js'
import type { TapeScaffoldingCtor } from './tape-stepper.js'
import {
  createTapeStepper,
  installTapePad,
  loadTapeArchive,
  scanTapeArchive,
} from './tape-stepper.js'

const namespace = ScaffoldingNS as unknown as {
  Scaffolding?: TapeScaffoldingCtor
  default?: TapeScaffoldingCtor
}

const status = (text: string) =>
{
  const element = document.getElementById('status')
  if (element) element.textContent = text
}

async function fetchOk(url: string): Promise<Response>
{
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url} failed to load: ${response.status}`)
  return response
}

async function main(): Promise<void>
{
  const query = new URL(location.href).searchParams
  const archive = query.get('archive')
  if (!archive) throw new Error('The tape page needs an archive query')
  const profile = (await (
    await fetchOk('/profile.json')
  ).json()) as TapePageProfileV1
  // * the stub pad replaces navigator.getGamepads before the gamepad extension loads
  const pad = installTapePad(profile)
  const Scaffolding = namespace.Scaffolding ?? namespace.default!
  const bytes = await (await fetchOk(archive)).arrayBuffer()
  const { vm, settings } = await loadTapeArchive(
    Scaffolding,
    bytes,
    document.getElementById('app')!,
    profile
  )
  const { listFields, refusals } = scanTapeArchive(vm, profile)
  if (refusals.length && query.get('nondeterministic') !== '1')
  {
    throw new Error(
      `Archive is not deterministic, refusing to run it: ${refusals.join(', ')} (open it w/ allowNondeterministic to run it anyway; Math.random stays seeded)`
    )
  }
  const stepper = createTapeStepper(vm, settings, profile, pad)
  const api = createTapeSession({
    vm,
    settings,
    profile,
    stepper,
    listFields,
    refusals,
  })
  Object.defineProperty(window, 'scratchAgentTape', {
    value: Object.freeze(api),
    writable: false,
    configurable: false,
  })
  status('tape ready')
}

main().catch((error: unknown) =>
{
  const message = error instanceof Error ? error.message : String(error)
  status('tape failed: ' + message)
  Object.defineProperty(window, 'scratchAgentTapeError', {
    value: message,
    configurable: false,
  })
  throw error
})
