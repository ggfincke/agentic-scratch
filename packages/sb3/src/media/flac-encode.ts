// packages/sb3/src/media/flac-encode.ts
// verified 16-bit PCM WAV -> FLAC encoding w/ STREAMINFO & round-trip PCM checks

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { readPcm16Wav } from './pcm-codec.js'

export const FLAC_ENCODE_FLAGS_V1: readonly string[] = Object.freeze([
  '--best',
  '--no-padding',
])

export type FlacEncodeErrorCodeV1 =
  | 'FLAC_INPUT_INVALID'
  | 'FLAC_ENCODER_FAILED'
  | 'FLAC_STREAMINFO_MISMATCH'
  | 'FLAC_DECODE_MISMATCH'
  | 'FLAC_PIN_MISMATCH'

export class FlacEncodeErrorV1 extends Error
{
  readonly code: FlacEncodeErrorCodeV1

  constructor(
    code: FlacEncodeErrorCodeV1,
    message: string,
    options?: ErrorOptions
  )
  {
    super(message, options)
    this.name = 'FlacEncodeErrorV1'
    this.code = code
  }
}

export interface FlacStreaminfoV1
{
  readonly sampleRate: number
  readonly channels: number
  readonly bitsPerSample: number
  readonly totalSamples: number
  readonly pcmMd5Hex: string
}

export interface FlacEncodeOptionsV1
{
  outputPath?: string
  workWavPath?: string
  executable?: string
  flags?: readonly string[]
  expectedSha256?: string
  maxDecodeBufferBytes?: number
  label?: string
}

export interface VerifiedFlacV1
{
  readonly bytes: Buffer
  readonly sourceSha256: string
  readonly outputSha256: string
  readonly streaminfo: Readonly<FlacStreaminfoV1>
  readonly flags: readonly string[]
}

const SHA256_RE = /^[a-f0-9]{64}$/u
const DEFAULT_MAX_DECODE_BYTES = 1 << 30

function sha256Hex(bytes: Uint8Array): string
{
  return createHash('sha256').update(bytes).digest('hex')
}

function toBufferView(bytes: Uint8Array): Buffer
{
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export function parseFlacStreaminfoV1(
  bytes: Uint8Array
): Readonly<FlacStreaminfoV1>
{
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 42)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_STREAMINFO_MISMATCH',
      'FLAC payload is shorter than the 42-byte header & STREAMINFO block'
    )
  }
  const buf = toBufferView(bytes)
  const blockType = buf[4]! & 0x7f
  const blockLength = (buf[5]! << 16) | (buf[6]! << 8) | buf[7]!
  if (
    buf.toString('latin1', 0, 4) !== 'fLaC' ||
    blockType !== 0 ||
    blockLength !== 34
  )
  {
    throw new FlacEncodeErrorV1(
      'FLAC_STREAMINFO_MISMATCH',
      'FLAC header must start w/ fLaC followed by a 34-byte STREAMINFO block'
    )
  }
  const info = buf.readBigUInt64BE(18)
  return Object.freeze({
    sampleRate: Number(info >> 44n),
    channels: Number((info >> 41n) & 7n) + 1,
    bitsPerSample: Number((info >> 36n) & 31n) + 1,
    totalSamples: Number(info & 0xfffffffffn),
    pcmMd5Hex: buf.subarray(26, 42).toString('hex'),
  })
}

export function getFlacEncoderVersionV1(executable = 'flac'): string
{
  if (typeof executable !== 'string' || executable.length === 0)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      'FLAC executable must be a non-empty string'
    )
  }
  try
  {
    return execFileSync(executable, ['--version'], { encoding: 'utf8' }).trim()
  }
  catch (cause)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_ENCODER_FAILED',
      `failed to query FLAC version from ${executable}`,
      { cause }
    )
  }
}

function validateEncodeOptions(options: FlacEncodeOptionsV1): {
  executable: string
  flags: readonly string[]
  maxDecodeBufferBytes: number
  expectedSha256: string | undefined
  label: string
}
{
  const executable = options.executable ?? 'flac'
  if (typeof executable !== 'string' || executable.length === 0)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      'FLAC executable must be a non-empty string'
    )
  }
  const flags =
    options.flags === undefined ? FLAC_ENCODE_FLAGS_V1 : [...options.flags]
  if (
    !Array.isArray(flags) ||
    flags.some((flag) => typeof flag !== 'string' || flag.length === 0)
  )
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      'FLAC flags must be an array of non-empty strings'
    )
  }
  const maxDecodeBufferBytes =
    options.maxDecodeBufferBytes ?? DEFAULT_MAX_DECODE_BYTES
  if (!Number.isSafeInteger(maxDecodeBufferBytes) || maxDecodeBufferBytes < 1)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      'maxDecodeBufferBytes must be a positive safe integer'
    )
  }
  if (
    options.expectedSha256 !== undefined &&
    !SHA256_RE.test(options.expectedSha256)
  )
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      'expected FLAC SHA-256 must be lowercase hexadecimal'
    )
  }
  const label = options.label ?? options.outputPath ?? 'wav input'
  return {
    executable,
    flags: Object.freeze([...flags]),
    maxDecodeBufferBytes,
    expectedSha256: options.expectedSha256,
    label,
  }
}

// flac writes STREAMINFO MD5 & seek points only into files, never stdout
export async function encodeVerifiedFlacV1(
  wav: Uint8Array,
  options: FlacEncodeOptionsV1 = {}
): Promise<Readonly<VerifiedFlacV1>>
{
  const resolved = validateEncodeOptions(options)
  const parsed = readPcm16Wav(wav)
  if (parsed === null)
  {
    throw new FlacEncodeErrorV1(
      'FLAC_INPUT_INVALID',
      `FLAC encoding requires a 16-bit PCM WAV, not ${resolved.label}`
    )
  }
  const sourceSha256 = sha256Hex(wav)
  const keepOutput = options.outputPath !== undefined
  let scratchDir: string | undefined
  let wavPath: string
  let flacPath: string
  if (keepOutput)
  {
    flacPath = options.outputPath!
    wavPath =
      options.workWavPath ??
      `${flacPath}.${process.pid}.${randomBytes(4).toString('hex')}.wav`
    await mkdir(dirname(flacPath), { recursive: true })
    await mkdir(dirname(wavPath), { recursive: true })
  }
  else
  {
    scratchDir = await mkdtemp(join(tmpdir(), 'sb3-flac-'))
    wavPath = join(scratchDir, 'input.wav')
    flacPath = join(scratchDir, 'output.flac')
  }
  let verified = false
  try
  {
    await writeFile(wavPath, wav)
    try
    {
      execFileSync(
        resolved.executable,
        [...resolved.flags, '--silent', '--force', '-o', flacPath, wavPath],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      )
    }
    catch (cause)
    {
      throw new FlacEncodeErrorV1(
        'FLAC_ENCODER_FAILED',
        `FLAC encoding failed for ${resolved.label}`,
        { cause }
      )
    }
    finally
    {
      await rm(wavPath, { force: true })
    }
    const flac = await readFile(flacPath)
    const streaminfo = parseFlacStreaminfoV1(flac)
    if (
      streaminfo.sampleRate !== parsed.rate ||
      streaminfo.channels !== parsed.channels ||
      streaminfo.bitsPerSample !== 16 ||
      streaminfo.totalSamples !== parsed.frames
    )
    {
      throw new FlacEncodeErrorV1(
        'FLAC_STREAMINFO_MISMATCH',
        `FLAC STREAMINFO ${JSON.stringify(streaminfo)} does not match ${resolved.label}`
      )
    }
    let decoded: Buffer
    try
    {
      decoded = execFileSync(
        resolved.executable,
        [
          '-d',
          '--silent',
          '--force-raw-format',
          '--endian=little',
          '--sign=signed',
          '--stdout',
          flacPath,
        ],
        {
          maxBuffer: resolved.maxDecodeBufferBytes,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
    }
    catch (cause)
    {
      throw new FlacEncodeErrorV1(
        'FLAC_ENCODER_FAILED',
        `FLAC verification decode failed for ${resolved.label}`,
        { cause }
      )
    }
    if (!decoded.equals(parsed.data))
    {
      throw new FlacEncodeErrorV1(
        'FLAC_DECODE_MISMATCH',
        `FLAC does not decode to the exact PCM samples of ${resolved.label}`
      )
    }
    const outputSha256 = sha256Hex(flac)
    if (
      resolved.expectedSha256 !== undefined &&
      outputSha256 !== resolved.expectedSha256
    )
    {
      throw new FlacEncodeErrorV1(
        'FLAC_PIN_MISMATCH',
        `FLAC SHA-256 ${outputSha256} does not match expected ${resolved.expectedSha256} for ${resolved.label}`
      )
    }
    verified = true
    return Object.freeze({
      bytes: flac,
      sourceSha256,
      outputSha256,
      streaminfo,
      flags: resolved.flags,
    })
  }
  finally
  {
    if (scratchDir !== undefined)
    {
      await rm(scratchDir, { recursive: true, force: true })
    }
    else if (!verified)
    {
      await rm(flacPath, { force: true })
    }
  }
}
