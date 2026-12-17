// packages/sb3/src/media/pcm-codec.ts
// RIFF/WAVE PCM16 inspection, dual-mono detection & mono folding helpers

export interface WavFormatChunkV1
{
  readonly tag: number
  readonly channels: number
  readonly rate: number
  readonly bits: number
}

export interface WavChunksV1
{
  readonly fmt: WavFormatChunkV1 | null
  readonly data: Buffer | null
}

export interface Pcm16WavV1
{
  readonly rate: number
  readonly channels: number
  readonly bits: 16
  readonly frames: number
  readonly data: Buffer
}

export interface StereoPcm16V1
{
  readonly rate: number
  readonly data: Buffer
}

export type PcmMonoFoldModeV1 = 'left' | 'mean'

const MAX_UINT32 = 0xffffffff

function toBufferView(bytes: Uint8Array): Buffer
{
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export function readWavChunks(bytes: Uint8Array): WavChunksV1 | null
{
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null
  const buf = toBufferView(bytes)
  if (
    buf.toString('latin1', 0, 4) !== 'RIFF' ||
    buf.toString('latin1', 8, 12) !== 'WAVE'
  )
  {
    return null
  }
  let fmt: WavFormatChunkV1 | null = null
  let data: Buffer | null = null
  for (let at = 12; at + 8 <= buf.length;)
  {
    const id = buf.toString('latin1', at, at + 4)
    const size = buf.readUInt32LE(at + 4)
    const payload = at + 8
    if (payload + size > buf.length) break
    if (id === 'fmt ' && size >= 16)
    {
      fmt = {
        tag: buf.readUInt16LE(payload),
        channels: buf.readUInt16LE(payload + 2),
        rate: buf.readUInt32LE(payload + 4),
        bits: buf.readUInt16LE(payload + 14),
      }
    }
    if (id === 'data') data = buf.subarray(payload, payload + size)
    at = payload + size + (size & 1)
  }
  return { fmt, data }
}

export function readPcm16Wav(bytes: Uint8Array): Pcm16WavV1 | null
{
  const chunks = readWavChunks(bytes)
  if (!chunks?.fmt || !chunks.data) return null
  const { fmt, data } = chunks
  if (
    fmt.tag !== 1 ||
    fmt.bits !== 16 ||
    fmt.channels < 1 ||
    fmt.channels > 8 ||
    fmt.rate < 1
  )
  {
    return null
  }
  const frameBytes = fmt.channels * 2
  if (data.byteLength % frameBytes !== 0) return null
  return {
    rate: fmt.rate,
    channels: fmt.channels,
    bits: 16,
    frames: data.byteLength / frameBytes,
    data,
  }
}

export function readStereoPcm16Wav(bytes: Uint8Array): StereoPcm16V1 | null
{
  const pcm = readPcm16Wav(bytes)
  if (!pcm || pcm.channels !== 2) return null
  return { rate: pcm.rate, data: pcm.data }
}

export function isDualMonoPcm16(pcm: Pick<StereoPcm16V1, 'data'>): boolean
{
  if (
    !pcm ||
    !(pcm.data instanceof Uint8Array) ||
    pcm.data.byteLength % 4 !== 0
  )
  {
    throw new RangeError(
      'stereo PCM16 data length must be a multiple of 4 bytes'
    )
  }
  const data = toBufferView(pcm.data)
  for (let at = 0; at < data.byteLength; at += 4)
  {
    if (data.readUInt16LE(at) !== data.readUInt16LE(at + 2)) return false
  }
  return true
}

export function encodePcm16Wav(
  pcm: Uint8Array,
  sampleRate: number,
  channels: 1 | 2
): Buffer
{
  if (channels !== 1 && channels !== 2)
  {
    throw new RangeError('PCM16 WAV encoding supports 1 or 2 channels')
  }
  const blockAlign = channels * 2
  if (
    !Number.isSafeInteger(sampleRate) ||
    sampleRate < 1 ||
    sampleRate * blockAlign > MAX_UINT32
  )
  {
    throw new RangeError('sampleRate must be a valid positive WAV sample rate')
  }
  if (
    !(pcm instanceof Uint8Array) ||
    pcm.byteLength % blockAlign !== 0 ||
    36 + pcm.byteLength > MAX_UINT32
  )
  {
    throw new RangeError(
      `PCM16 payload must align to ${blockAlign}-byte frames within RIFF limits`
    )
  }
  const out = Buffer.allocUnsafe(44 + pcm.byteLength)
  out.write('RIFF', 0, 'latin1')
  out.writeUInt32LE(36 + pcm.byteLength, 4)
  out.write('WAVEfmt ', 8, 'latin1')
  out.writeUInt32LE(16, 16)
  out.writeUInt16LE(1, 20)
  out.writeUInt16LE(channels, 22)
  out.writeUInt32LE(sampleRate, 24)
  out.writeUInt32LE(sampleRate * blockAlign, 28)
  out.writeUInt16LE(blockAlign, 32)
  out.writeUInt16LE(16, 34)
  out.write('data', 36, 'latin1')
  out.writeUInt32LE(pcm.byteLength, 40)
  out.set(pcm, 44)
  return out
}

export function foldStereoPcm16ToMonoPcm(
  data: Uint8Array,
  mode: PcmMonoFoldModeV1
): Buffer
{
  if (mode !== 'left' && mode !== 'mean')
  {
    throw new RangeError('mono fold mode must be "left" or "mean"')
  }
  if (!(data instanceof Uint8Array) || data.byteLength % 4 !== 0)
  {
    throw new RangeError(
      'stereo PCM16 data length must be a multiple of 4 bytes'
    )
  }
  const src = toBufferView(data)
  const frames = src.byteLength / 4
  const out = Buffer.allocUnsafe(frames * 2)
  if (mode === 'left')
  {
    for (let i = 0; i < frames; i++)
    {
      out.writeInt16LE(src.readInt16LE(4 * i), 2 * i)
    }
  }
  else
  {
    for (let i = 0; i < frames; i++)
    {
      const sample = Math.round(
        (src.readInt16LE(4 * i) + src.readInt16LE(4 * i + 2)) / 2
      )
      out.writeInt16LE(sample, 2 * i)
    }
  }
  return out
}

export function foldStereoPcm16ToMonoWav(
  pcm: StereoPcm16V1,
  mode: PcmMonoFoldModeV1
): Buffer
{
  if (!pcm || typeof pcm !== 'object')
  {
    throw new RangeError('stereo PCM16 input is required')
  }
  return encodePcm16Wav(foldStereoPcm16ToMonoPcm(pcm.data, mode), pcm.rate, 1)
}
