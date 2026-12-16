// tests/sb3/flac-preservation.test.ts
// FLAC encoder failures & output collisions keep caller sentinel files intact

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  encodePcm16Wav,
  encodeVerifiedFlacV1,
  FlacEncodeErrorV1,
} from '@scratch-agent/sb3'

function sha256(bytes: Uint8Array): string
{
  return createHash('sha256').update(bytes).digest('hex')
}

async function fileSha256(path: string): Promise<string>
{
  return sha256(await readFile(path))
}

function sampleWav(): Buffer
{
  const samples = [0, 1000, -1000, 2000, -2000, 500, -500, 0]
  const pcm = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++)
  {
    pcm.writeInt16LE(samples[i]!, i * 2)
  }
  return encodePcm16Wav(pcm, 44100, 1)
}

test('missing FLAC encoder keeps existing output & work sentinels & creates no fresh output', async () =>
{
  const dir = await mkdtemp(join(tmpdir(), 'sb3-flac-missing-'))
  try
  {
    const wav = sampleWav()
    const outputPath = join(dir, 'existing.flac')
    const workWavPath = join(dir, 'existing.wav')
    const freshOutputPath = join(dir, 'fresh.flac')
    const missingExecutable = join(dir, 'no-such-flac-encoder')

    const outputSentinel = Buffer.from('caller-owned-output-sentinel\n')
    const workSentinel = Buffer.from('caller-owned-work-sentinel\n')
    await writeFile(outputPath, outputSentinel)
    await writeFile(workWavPath, workSentinel)
    const outputHash = sha256(outputSentinel)
    const workHash = sha256(workSentinel)

    await assert.rejects(
      encodeVerifiedFlacV1(wav, {
        executable: missingExecutable,
        outputPath,
        workWavPath,
      }),
      (error: unknown) =>
        error instanceof FlacEncodeErrorV1 &&
        error.code === 'FLAC_ENCODER_FAILED'
    )
    assert.equal(await fileSha256(outputPath), outputHash)
    assert.equal(await fileSha256(workWavPath), workHash)

    await assert.rejects(
      encodeVerifiedFlacV1(wav, {
        executable: missingExecutable,
        outputPath: freshOutputPath,
        workWavPath,
      }),
      (error: unknown) =>
        error instanceof FlacEncodeErrorV1 &&
        error.code === 'FLAC_ENCODER_FAILED'
    )
    await assert.rejects(stat(freshOutputPath), { code: 'ENOENT' })
    assert.equal(await fileSha256(workWavPath), workHash)
  }
  finally
  {
    await rm(dir, { recursive: true, force: true })
  }
})

test(
  'pin mismatch & existing differing output preserve sentinels while fresh & identical publish safely',
  { skip: spawnSync('flac', ['--version']).status !== 0 },
  async () =>
  {
    const dir = await mkdtemp(join(tmpdir(), 'sb3-flac-publish-'))
    try
    {
      const wav = sampleWav()
      const existingOutput = join(dir, 'existing.flac')
      const workWavPath = join(dir, 'work.wav')
      const pinFreshOutput = join(dir, 'pin-fresh.flac')
      const publishedOutput = join(dir, 'published.flac')

      const outputSentinel = Buffer.from('preexisting-flac-sentinel\n')
      const workSentinel = Buffer.from('preexisting-work-wav-sentinel\n')
      await writeFile(existingOutput, outputSentinel)
      await writeFile(workWavPath, workSentinel)
      const outputHash = sha256(outputSentinel)
      const workHash = sha256(workSentinel)
      const wrongPin = '0'.repeat(64)

      // pin failure leaves both existing sentinels intact & creates no fresh file
      await assert.rejects(
        encodeVerifiedFlacV1(wav, {
          outputPath: existingOutput,
          workWavPath,
          expectedSha256: wrongPin,
        }),
        (error: unknown) =>
          error instanceof FlacEncodeErrorV1 &&
          error.code === 'FLAC_PIN_MISMATCH'
      )
      assert.equal(await fileSha256(existingOutput), outputHash)
      assert.equal(await fileSha256(workWavPath), workHash)

      await assert.rejects(
        encodeVerifiedFlacV1(wav, {
          outputPath: pinFreshOutput,
          workWavPath,
          expectedSha256: wrongPin,
        }),
        (error: unknown) =>
          error instanceof FlacEncodeErrorV1 &&
          error.code === 'FLAC_PIN_MISMATCH'
      )
      await assert.rejects(stat(pinFreshOutput), { code: 'ENOENT' })
      assert.equal(await fileSha256(workWavPath), workHash)

      // verified encode refuses to overwrite differing output & keeps work sentinel
      await assert.rejects(
        encodeVerifiedFlacV1(wav, {
          outputPath: existingOutput,
          workWavPath,
        }),
        (error: unknown) =>
          error instanceof FlacEncodeErrorV1 &&
          error.code === 'FLAC_OUTPUT_EXISTS'
      )
      assert.equal(await fileSha256(existingOutput), outputHash)
      assert.equal(await fileSha256(workWavPath), workHash)

      // fresh destination publishes verified bytes & identical retry reuses them cleanly
      const first = await encodeVerifiedFlacV1(wav, {
        outputPath: publishedOutput,
        workWavPath,
      })
      assert.equal(await fileSha256(publishedOutput), first.outputSha256)
      assert.equal(await fileSha256(workWavPath), workHash)

      const second = await encodeVerifiedFlacV1(wav, {
        outputPath: publishedOutput,
        workWavPath,
        expectedSha256: first.outputSha256,
      })
      assert.equal(second.outputSha256, first.outputSha256)
      assert.equal(await fileSha256(publishedOutput), first.outputSha256)
      assert.equal(await fileSha256(workWavPath), workHash)
    }
    finally
    {
      await rm(dir, { recursive: true, force: true })
    }
  }
)
