// Browser counterpart to src/broadcaster/pacer.ts: segment i is sent at
// scheduledStart + i * SEGMENT_DURATION_S. Sends are fired without awaiting
// inclusion (BlobSender keeps them nonce-ordered); any failed inclusion aborts
// the whole stream, since a stuck nonce blocks everything behind it.
//
// One thing the Node pacer doesn't need: KzgWorkerClient.blobToKzgCommitment/
// computeBlobKzgProof/computeCellProofs are synchronous cache reads (see
// kzg-client.ts) — the cache must be populated by an awaited prepare(blobs) call
// before BlobSender.sendPayload derives those blobs and calls into kzg. We
// pipeline this one segment ahead of the pacing clock so proving (2-5s for 6
// blobs) overlaps the wait for the next send time instead of stalling it.

import { toBlobs, bytesToHex, hexToBytes } from 'viem'
import { KIND_SEGMENT, SEGMENT_DURATION_S, WIRE_VERSION } from '../../core/constants.ts'
import type { BlobSender, SendResult } from '../../core/sender.ts'
import { encodePayload, type Tag } from '../../core/wire.ts'
import type { KzgWorkerClient } from './kzg-client.ts'

export async function streamSegmentsBrowser(opts: {
  sender: BlobSender
  kzgClient: KzgWorkerClient
  streamId: string
  segments: Uint8Array[]
  /** Unix seconds. */
  scheduledStart: number
  onSegment?: (seq: number, res: SendResult, sentAtMs: number) => void
}): Promise<void> {
  const { sender, kzgClient, streamId, segments, scheduledStart, onSegment } = opts
  const pending: Promise<void>[] = []
  let aborted: Error | undefined

  const tagFor = (i: number): Tag => ({ version: WIRE_VERSION, kind: KIND_SEGMENT, streamId, seqno: i })

  // Prime the KZG cache for segment 0 before the pacing loop starts waiting.
  let prepared = prepareFor(kzgClient, tagFor(0), segments[0])

  for (let i = 0; i < segments.length; i++) {
    const targetMs = (scheduledStart + i * SEGMENT_DURATION_S) * 1000
    const waitMs = targetMs - Date.now()
    if (waitMs > 0) await sleep(waitMs)
    if (aborted) break

    await prepared // cache for THIS segment's blobs is ready by the time we need it
    // Kick off proving for the NEXT segment now, so it overlaps this send + the wait.
    prepared = prepareFor(kzgClient, tagFor(i + 1), segments[i + 1])

    const tag = tagFor(i)
    const payload = encodePayload(tag, segments[i]!)
    const sentAt = Date.now()
    pending.push(
      sender.sendPayload(tag, payload).then(
        (res) => onSegment?.(i, res, sentAt),
        (err) => {
          aborted = err instanceof Error ? err : new Error(String(err))
        },
      ),
    )
  }

  await Promise.all(pending)
  if (aborted) throw aborted
}

function prepareFor(kzgClient: KzgWorkerClient, tag: Tag, segment: Uint8Array | undefined): Promise<void> {
  if (!segment) return Promise.resolve()
  // Same derivation BlobSender.sendPayload uses internally (toBlobs of the exact
  // tagged payload, same tag — including seqno — that will actually be sent) —
  // must match exactly so the cache key kzg-client looks up on send is a hit.
  const payload = encodePayload(tag, segment)
  const blobs = toBlobs({ data: bytesToHex(payload) })
  return kzgClient.prepare(blobs.map((b) => hexToBytes(b)))
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}
