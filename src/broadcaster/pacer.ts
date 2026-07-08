// Live pacing: segment i is sent at scheduledStart + i * SEGMENT_DURATION_S.
// Sends are fired without awaiting inclusion (BlobSender keeps them nonce-ordered);
// any failed inclusion aborts the whole stream, since a stuck nonce blocks the rest.

import { KIND_SEGMENT, SEGMENT_DURATION_S, WIRE_VERSION } from '../core/constants.ts'
import { encodePayload } from '../core/wire.ts'
import type { BlobSender, SendResult } from './sender.ts'

export async function streamSegments(opts: {
  sender: BlobSender
  streamId: string
  segments: Uint8Array[]
  /** Unix seconds. */
  scheduledStart: number
}): Promise<void> {
  const { sender, streamId, segments, scheduledStart } = opts
  const pending: Promise<void>[] = []
  let aborted: Error | undefined

  for (let i = 0; i < segments.length; i++) {
    const targetMs = (scheduledStart + i * SEGMENT_DURATION_S) * 1000
    const waitMs = targetMs - Date.now()
    if (waitMs > 0) await sleep(waitMs)
    if (aborted) break

    const tag = { version: WIRE_VERSION, kind: KIND_SEGMENT, streamId, seqno: i } as const
    const payload = encodePayload(tag, segments[i]!)
    const sentAt = Date.now()
    pending.push(
      sender.sendPayload(tag, payload).then(
        (res) => logSegment(i, res, sentAt),
        (err) => {
          aborted = err instanceof Error ? err : new Error(String(err))
        },
      ),
    )
  }

  await Promise.all(pending)
  if (aborted) throw aborted
}

function logSegment(seq: number, res: SendResult, sentAtMs: number) {
  const r = res.receipt
  const blobCost = (r.blobGasUsed ?? 0n) * (r.blobGasPrice ?? 0n)
  const execCost = r.gasUsed * r.effectiveGasPrice
  console.log(
    `seg ${seq}: ${res.bytes} B / ${res.blobCount} blobs -> block ${r.blockNumber} ` +
      `in ${((Date.now() - sentAtMs) / 1000).toFixed(1)}s ` +
      `(blob ${formatEth(blobCost)} + exec ${formatEth(execCost)} ETH) tx ${res.hash}`,
  )
}

function formatEth(wei: bigint): string {
  return (Number(wei / 1_000_000n) / 1e12).toPrecision(3)
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}
