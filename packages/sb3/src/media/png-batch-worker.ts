// packages/sb3/src/media/png-batch-worker.ts
// worker-thread entry that prepares one PNG frame per isolated pipeline job

import { isMainThread, parentPort } from 'node:worker_threads'

import {
  AssetPipelineErrorV2,
  AssetPipelineJobV2,
  type AssetPipelineLimitsV2,
  type PngPivotV2,
  type PreparePngFrameInputV2,
} from './asset-pipeline.js'

export interface PngBatchWorkerRequestV1
{
  id: number
  input: PreparePngFrameInputV2
  limits: Partial<AssetPipelineLimitsV2>
}

export interface PngBatchWorkerFrameV1
{
  bytes: Uint8Array
  width: number
  height: number
  pivot: PngPivotV2
  sourceSha256: string
  transformSha256: string
  outputSha256: string
  md5ext: string
  dataFormat: 'png'
  costs: {
    pixelVisits: number
    outputBytes: number
    peakDecodedBytes: number
  }
}

export interface PngBatchWorkerResponseV1
{
  id: number
  frame?: PngBatchWorkerFrameV1
  error?: {
    code?: AssetPipelineErrorV2['code']
    message: string
  }
}

if (!isMainThread && parentPort !== null)
{
  const port = parentPort
  port.on('message', async (request: PngBatchWorkerRequestV1) =>
  {
    try
    {
      const job = new AssetPipelineJobV2(request.limits)
      const frame = await job.preparePngFrame(request.input)
      const usage = job.usage()
      const owned = new Uint8Array(frame.bytes)
      const response: PngBatchWorkerResponseV1 = {
        id: request.id,
        frame: {
          bytes: owned,
          width: frame.width,
          height: frame.height,
          pivot: { x: frame.pivot.x, y: frame.pivot.y },
          sourceSha256: frame.sourceSha256,
          transformSha256: frame.transformSha256,
          outputSha256: frame.outputSha256,
          md5ext: frame.md5ext,
          dataFormat: frame.dataFormat,
          costs: {
            pixelVisits: frame.costs.pixelVisits,
            outputBytes: frame.costs.outputBytes,
            peakDecodedBytes: usage.peakDecodedBytes,
          },
        },
      }
      port.postMessage(response, [owned.buffer])
    }
    catch (cause)
    {
      const code =
        cause instanceof AssetPipelineErrorV2 ? cause.code : undefined
      const message = cause instanceof Error ? cause.message : String(cause)
      const response: PngBatchWorkerResponseV1 = {
        id: request.id,
        error: { code, message },
      }
      port.postMessage(response)
    }
  })
}
