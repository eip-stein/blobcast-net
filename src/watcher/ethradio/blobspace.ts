// Blobspace panel data: last N slots' blob occupancy, cross-referenced against
// a stream's known blob versioned hashes to highlight "ours" vs other traffic.
// Ported from eth-radio's own "blobspace" slot grid concept — kept simple:
// degrades gracefully (skips slots that error) rather than retrying hard.
//
// Slots are returned sorted ascending by slot number (oldest -> newest, so the
// grid reads left-to-right as a timeline) and each carries a real wall-clock
// timestamp (genesis + slot*12s) plus how many epochs remain before beacon
// nodes are no longer required to serve that slot's blobs (see
// BLOB_RETENTION_EPOCHS) — recent slots here are always far from that limit,
// but the same computation is reused for older segments elsewhere in the app.

import { versionedHashOfCommitment } from '../../core/blobfetch.ts'
import { BLOB_RETENTION_EPOCHS, SLOTS_PER_EPOCH } from './constants.ts'

export interface BlobspaceBlob {
  index: number
  versionedHash: string
  ours: boolean
}

export interface BlobspaceSlot {
  slot: number
  timestampMs: number | null
  /** Epochs remaining before beacon nodes may prune this slot's blobs; null if genesis time is unknown. */
  epochsUntilPruned: number | null
  blobs: BlobspaceBlob[]
  error?: string
}

interface BeaconSidecarEntry {
  index: string | number
  kzg_commitment: string
}

let genesisTimeCache: number | null = null

/** Beacon genesis time (unix seconds), fetched once and cached for the session. */
async function getGenesisTime(beaconUrl: string): Promise<number | null> {
  if (genesisTimeCache !== null) return genesisTimeCache
  try {
    const res = await fetch(`${beaconUrl}/eth/v1/beacon/genesis`, { headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const json = await res.json()
    const t = Number(json?.data?.genesis_time)
    if (!Number.isFinite(t)) return null
    genesisTimeCache = t
    return t
  } catch {
    return null
  }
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

  const genesisTime = await getGenesisTime(beaconUrl)

  const slots: BlobspaceSlot[] = []
  for (let s = headSlot; s > headSlot - count && s >= 0; s--) {
    try {
      slots.push(await fetchSlot(beaconUrl, s, ourVersionedHashes, genesisTime, headSlot))
    } catch (err) {
      const message = (err as Error).message ?? String(err)
      slots.push({
        slot: s,
        timestampMs: slotTimestampMs(s, genesisTime),
        epochsUntilPruned: epochsUntilPruned(s, headSlot),
        blobs: [],
        error: message,
      })
      log(`blobspace: slot ${s} skipped — ${message}`)
    }
  }
  // Ascending by slot number — oldest first, left-to-right as a timeline.
  return slots.sort((a, b) => a.slot - b.slot)
}

function slotTimestampMs(slot: number, genesisTime: number | null): number | null {
  return genesisTime === null ? null : (genesisTime + slot * 12) * 1000
}

function epochsUntilPruned(slot: number, headSlot: number): number {
  const ageSlots = Math.max(0, headSlot - slot)
  const ageEpochs = Math.floor(ageSlots / SLOTS_PER_EPOCH)
  return BLOB_RETENTION_EPOCHS - ageEpochs
}

/** "5s ago" / "2m ago" / "3h ago" / "4d ago" — same buckets as eth-radio's own overlay ticker. */
export function relativeAge(timestampMs: number | null): string {
  if (timestampMs === null) return ''
  const seconds = Math.max(0, Math.round((Date.now() - timestampMs) / 1000))
  if (seconds < 90) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 90) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

async function fetchSlot(
  beaconUrl: string,
  slot: number,
  ours: Set<string>,
  genesisTime: number | null,
  headSlot: number,
): Promise<BlobspaceSlot> {
  const timestampMs = slotTimestampMs(slot, genesisTime)
  const pruned = epochsUntilPruned(slot, headSlot)
  const res = await fetch(`${beaconUrl}/eth/v1/beacon/blob_sidecars/${slot}`, {
    headers: { accept: 'application/json' },
  })
  if (res.status === 404) return { slot, timestampMs, epochsUntilPruned: pruned, blobs: [] } // no block/blobs at this slot
  if (!res.ok) return { slot, timestampMs, epochsUntilPruned: pruned, blobs: [], error: `${res.status}` }
  const json = await res.json()
  const entries: BeaconSidecarEntry[] = Array.isArray(json?.data) ? json.data : []
  const blobs = await Promise.all(
    entries.map(async (e): Promise<BlobspaceBlob> => {
      const versionedHash = (await versionedHashOfCommitment(e.kzg_commitment)).toLowerCase()
      return { index: Number(e.index), versionedHash, ours: ours.has(versionedHash) }
    }),
  )
  return { slot, timestampMs, epochsUntilPruned: pruned, blobs }
}
