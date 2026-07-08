// Blobspace panel data: last N slots' blob occupancy, cross-referenced against
// a stream's known blob versioned hashes to highlight "ours" vs other traffic.
// Ported from eth-radio's own "blobspace" slot grid concept — kept simple:
// degrades gracefully (skips slots that error) rather than retrying hard.

import { versionedHashOfCommitment } from '../../core/blobfetch.ts'

export interface BlobspaceBlob {
  index: number
  versionedHash: string
  ours: boolean
}

export interface BlobspaceSlot {
  slot: number
  blobs: BlobspaceBlob[]
  error?: string
}

interface BeaconSidecarEntry {
  index: string | number
  kzg_commitment: string
}

/** Fetches the last `count` slots' blob sidecars, skipping (not failing) any slot that errors. */
export async function fetchRecentBlobspace(
  beaconUrl: string,
  ourVersionedHashes: Set<string>,
  count: number,
  log: (msg: string) => void,
): Promise<BlobspaceSlot[]> {
  const headRes = await fetch(`${beaconUrl}/eth/v1/beacon/headers/head`, {
    headers: { accept: 'application/json' },
  })
  if (!headRes.ok) throw new Error(`beacon head fetch failed: ${headRes.status}`)
  const headJson = await headRes.json()
  const headSlot = Number(headJson?.data?.header?.message?.slot ?? NaN)
  if (!Number.isFinite(headSlot)) throw new Error('beacon head response missing slot')

  const slots: BlobspaceSlot[] = []
  for (let s = headSlot; s > headSlot - count && s >= 0; s--) {
    try {
      slots.push(await fetchSlot(beaconUrl, s, ourVersionedHashes))
    } catch (err) {
      const message = (err as Error).message ?? String(err)
      slots.push({ slot: s, blobs: [], error: message })
      log(`blobspace: slot ${s} skipped — ${message}`)
    }
  }
  return slots
}

async function fetchSlot(beaconUrl: string, slot: number, ours: Set<string>): Promise<BlobspaceSlot> {
  const res = await fetch(`${beaconUrl}/eth/v1/beacon/blob_sidecars/${slot}`, {
    headers: { accept: 'application/json' },
  })
  if (res.status === 404) return { slot, blobs: [] } // no block/blobs at this slot
  if (!res.ok) return { slot, blobs: [], error: `${res.status}` }
  const json = await res.json()
  const entries: BeaconSidecarEntry[] = Array.isArray(json?.data) ? json.data : []
  const blobs = await Promise.all(
    entries.map(async (e): Promise<BlobspaceBlob> => {
      const versionedHash = (await versionedHashOfCommitment(e.kzg_commitment)).toLowerCase()
      return { index: Number(e.index), versionedHash, ours: ours.has(versionedHash) }
    }),
  )
  return { slot, blobs }
}
