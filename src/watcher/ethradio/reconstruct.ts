// Blob-fetch + decode + sha256-verify pipeline for one eth-radio segment.
//
// Decode is DIFFERENT from blobcast's own src/core/blobcodec.ts payloadFromBlobs
// (which scans for a 0x80 terminator): eth-radio has no terminator convention —
// each 32-byte field element contributes bytes [1,32) (stripping the leading
// 0x00 prefix byte), concatenated across all blobs in blob order, then truncated
// to exactly `payloadBytes` (from the event). Written fresh here on purpose.

import type { PublicClient } from 'viem'
import { fetchTxBlobs, type BlobSource } from '../../core/blobfetch.ts'
import type { StationSegment } from './station.ts'

export interface ReconstructedSegment {
  segment: StationSegment
  bytes: Uint8Array
  sha256Hex: string
  sha256Match: boolean
}

const RECONSTRUCT_RETRIES = 2

/**
 * Beacon block_id for an execution block, via EIP-4788: block N+1's
 * parentBeaconBlockRoot. Small local equivalent of chain.ts's resolveBlockId —
 * not imported directly since that function is coupled to the old protocol's
 * WatchCtx shape (client + blockIdMode + more); this needs only the client.
 */
async function resolveBeaconBlockId(client: PublicClient, blockNumber: bigint): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const next = await client.getBlock({ blockNumber: blockNumber + 1n })
      if (next.parentBeaconBlockRoot) return next.parentBeaconBlockRoot
    } catch {
      // next block not landed yet — retry
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`block ${blockNumber + 1n} never appeared; cannot derive beacon block_id`)
}

/** Concatenate 31-usable-byte field elements across blobs, then truncate to payloadBytes. */
export function decodeSegmentPayload(blobsHex: string[], payloadBytes: number): Uint8Array {
  const chunks: Uint8Array[] = []
  let total = 0
  for (const hex of blobsHex) {
    const bytes = hexToBytes(hex)
    for (let offset = 0; offset < bytes.length; offset += 32) {
      const chunk = bytes.slice(offset + 1, offset + 32)
      chunks.push(chunk)
      total += chunk.length
    }
  }
  const out = new Uint8Array(total)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out.slice(0, payloadBytes)
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return '0x' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Fetch this segment's blobs, decode to raw payload bytes, and verify against
 * the event's payloadSha256. Retries the blob fetch+decode a couple of times
 * on mismatch (a bad/partial provider response, not necessarily fraud) before
 * giving up and returning the last (mismatched) attempt with sha256Match=false.
 */
export async function reconstructSegment(
  client: PublicClient,
  beaconUrl: string,
  segment: StationSegment,
  log: (msg: string) => void,
): Promise<ReconstructedSegment> {
  const tx = await client.getTransaction({ hash: segment.transactionHash as `0x${string}` })
  const versionedHashes = ((tx.blobVersionedHashes as string[] | undefined) ?? segment.blobVersionedHashes) ?? []
  if (!versionedHashes.length) {
    throw new Error(`tx ${segment.transactionHash} has no blob versioned hashes`)
  }

  const blockId = await resolveBeaconBlockId(client, segment.blockNumber)
  const source: BlobSource = { beaconUrl, blockIdMode: 'parent-beacon-root' }

  let last: ReconstructedSegment | undefined
  for (let attempt = 0; attempt <= RECONSTRUCT_RETRIES; attempt++) {
    const blobsHex = await fetchTxBlobs(source, {
      txHash: segment.transactionHash,
      versionedHashes,
      blockId,
    })
    const bytes = decodeSegmentPayload(blobsHex, segment.payloadBytes)
    const digest = await sha256Hex(bytes)
    const match = digest.toLowerCase() === segment.payloadSha256.toLowerCase()
    const result: ReconstructedSegment = { segment, bytes, sha256Hex: digest, sha256Match: match }
    if (match) return result
    last = result
    log(
      `sha256 mismatch for ${segment.streamId}#${segment.sequence} (attempt ${attempt + 1}/${RECONSTRUCT_RETRIES + 1}): ` +
        `got ${digest}, expected ${segment.payloadSha256}`,
    )
  }
  return last!
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16)
  return out
}
