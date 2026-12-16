// packages/sb3/src/io/pinned-extensions.ts
// verify local extension scripts before handing their bytes to a player

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { TURBOWARP_EXTENSION_ALLOWLIST_V1 } from '../json/turbowarp-extension-allowlist.js'

export function loadPinnedExtensionScriptsV1(directory: string)
{
  return TURBOWARP_EXTENSION_ALLOWLIST_V1.map((entry) =>
  {
    const file = basename(new URL(entry.url).pathname)
    const bytes = readFileSync(join(directory, file))
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== entry.scriptSha256)
      throw new Error(`vendored ${entry.id} extension differs from its pin`)
    return { ...entry, file, bytes }
  })
}
