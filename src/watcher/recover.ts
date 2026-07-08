// Browser-side stream recovery: scan the chain for a stream's segments, pull the
// blobs, and reassemble init + fragments into a downloadable MP4. Works on finished
// broadcasts and on in-progress ones (saves everything aired so far).

import { KIND_SEGMENT } from '../core/constants.ts'
import { base64ToBytes, type Manifest } from '../core/manifest.ts'
import { fetchPayload } from './blobs.ts'
import { findBlockAtTime, taggedTxsInBlock, type WatchCtx } from './chain.ts'

/** Stop scanning after this many consecutive blocks without a stream tx. */
const SILENT_GAP_BLOCKS = 25n
const SCAN_BATCH = 10

export async function recoverStream(
  ctx: WatchCtx,
  manifest: Manifest,
  onProgress: (msg: string) => void,
): Promise<Uint8Array> {
  if (manifest.scheduledStart > Date.now() / 1000) {
    throw new Error('stream has not started yet — nothing to save')
  }
  const from = await findBlockAtTime(ctx.client, manifest.scheduledStart - 5)
  const head = await ctx.client.getBlockNumber()
  onProgress(`recovering "${manifest.title}" — scanning from block ${from}`)

  const segments = new Map<number, Uint8Array>()
  let lastHit = from
  for (let n = from; n <= head && n - lastHit <= SILENT_GAP_BLOCKS; ) {
    const batchEnd = n + BigInt(SCAN_BATCH) - 1n < head ? n + BigInt(SCAN_BATCH) - 1n : head
    const blocks = await Promise.all(
      Array.from({ length: Number(batchEnd - n + 1n) }, (_, i) =>
        ctx.client.getBlock({ blockNumber: n + BigInt(i), includeTransactions: true }),
      ),
    )
    for (const block of blocks) {
      for (const tx of taggedTxsInBlock(ctx, block)) {
        if (tx.tag.kind !== KIND_SEGMENT || tx.tag.streamId !== manifest.streamId) continue
        lastHit = block.number!
        if (segments.has(tx.tag.seqno)) continue
        const { body } = await fetchPayload(ctx, tx)
        segments.set(tx.tag.seqno, body)
        onProgress(`saved seg ${tx.tag.seqno} (${body.length} B, block ${block.number})`)
      }
    }
    n = batchEnd + 1n
  }
  if (segments.size === 0) throw new Error('no segments found for this stream')

  const seqnos = [...segments.keys()].sort((a, b) => a - b)
  for (let i = 0; i < seqnos.length; i++) {
    if (seqnos[i] !== i) throw new Error(`missing segment ${i} — cannot assemble a playable file`)
  }

  const init = base64ToBytes(manifest.initSegmentB64)
  const total = init.length + seqnos.reduce((sum, s) => sum + segments.get(s)!.length, 0)
  const out = new Uint8Array(total)
  out.set(init, 0)
  let off = init.length
  for (const s of seqnos) {
    out.set(segments.get(s)!, off)
    off += segments.get(s)!.length
  }
  onProgress(`recovered ${segments.size} segments, ${total} bytes`)
  return out
}

export function downloadVideo(data: Uint8Array, title: string): void {
  const name = `${title.replace(/[^\w-]+/g, '_') || 'blobcast'}.mp4`
  const url = URL.createObjectURL(new Blob([data as BlobPart], { type: 'video/mp4' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
