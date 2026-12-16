// tests/ir/evidence-stream.test.ts
// keep canonical bytes, rejection paths & the digest identical across chunk boundaries

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import {
  editEvidenceCanonicalBytesV1,
  editEvidenceCanonicalSha256V1,
} from '@scratch-agent/ir/edit'
import {
  CanonicalJsonError,
  writeCanonicalJsonV1,
} from '@scratch-agent/sb3/canonical-json'

test('streamed evidence keeps sorted keys, complete Unicode tokens & late refusals', () =>
{
  const payload = 'a'.repeat(65_528) + '🚀\udfff\u0000\n'
  const record = { z: [], b: payload, a: { y: false, x: 3.75 } }
  const entries = [record, record, null, true]
  const expected = JSON.stringify([
    { a: { x: 3.75, y: false }, b: payload, z: [] },
    { a: { x: 3.75, y: false }, b: payload, z: [] },
    null,
    true,
  ])
  const chunks: Buffer[] = []
  writeCanonicalJsonV1(entries, (chunk) => chunks.push(Buffer.from(chunk)))
  assert.ok(chunks.length > 1)
  assert.equal(Buffer.concat(chunks).toString(), expected)
  assert.equal(
    Buffer.from(editEvidenceCanonicalBytesV1(entries)).toString(),
    expected
  )
  assert.equal(
    editEvidenceCanonicalSha256V1(entries),
    createHash('sha256').update(expected).digest('hex')
  )
  assert.throws(
    () => editEvidenceCanonicalSha256V1([...entries, -0]),
    (error: unknown) =>
      error instanceof CanonicalJsonError &&
      error.path === '$/4' &&
      error.code === 'negative-zero'
  )
})
