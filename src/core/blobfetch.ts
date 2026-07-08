// Blob retrieval, ordered to match a tx's blobVersionedHashes.
// Source priority: beacon /eth/v1/beacon/blobs (anvil >=1.5 serves the same shape
// on the JSON-RPC port) -> anvil_getBlobsByTransactionHash (devnet) -> Blobscan.
//
// Integrity: versionedHash = 0x01 || sha256(kzg_commitment)[1:]. The new beacon
// endpoint returns bare blobs (no commitments), so there we rely on its
// versioned_hashes filter (falling back to one-request-per-hash when the provider
// ignores it); when a response carries commitments (legacy sidecar shape, Blobscan)
// we verify and reorder by hash.

export interface BlobSource {
  beaconUrl: string
  blobscanApi?: string
  /** 'execution-number' (anvil shim) or 'parent-beacon-root' (real networks). */
  blockIdMode: 'execution-number' | 'parent-beacon-root'
  /** Raw JSON-RPC call, for anvil_* fallbacks. */
  rpcRequest?: (method: string, params: unknown[]) => Promise<unknown>
}

export interface TxBlobRef {
  txHash: string
  versionedHashes: string[]
  /** Beacon block_id: execution block number (anvil) or beacon block root. */
  blockId: string
}

const HEX_BLOB_LEN = 2 + 131072 * 2

export async function versionedHashOfCommitment(commitmentHex: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', hexToBytes(commitmentHex))
  const bytes = new Uint8Array(digest)
  bytes[0] = 0x01
  return bytesToHexStr(bytes)
}

/** Fetch this tx's blobs as hex strings in blobVersionedHashes order. Throws if no source has them. */
export async function fetchTxBlobs(source: BlobSource, ref: TxBlobRef): Promise<string[]> {
  const errors: string[] = []

  try {
    const blobs = await fetchFromBeacon(source.beaconUrl, ref)
    if (blobs) return blobs
    errors.push('beacon: blobs not found in response')
  } catch (err) {
    errors.push(`beacon: ${err}`)
  }

  if (source.rpcRequest) {
    try {
      const blobs = (await source.rpcRequest('anvil_getBlobsByTransactionHash', [
        ref.txHash,
      ])) as string[] | null
      if (blobs && blobs.length === ref.versionedHashes.length) return blobs
      errors.push('anvil rpc: null or count mismatch')
    } catch (err) {
      errors.push(`anvil rpc: ${err}`)
    }
  }

  if (source.blobscanApi) {
    try {
      return await Promise.all(
        ref.versionedHashes.map((vh) => fetchFromBlobscan(source.blobscanApi!, vh)),
      )
    } catch (err) {
      errors.push(`blobscan: ${err}`)
    }
  }

  throw new Error(`could not fetch blobs for ${ref.txHash}: ${errors.join(' | ')}`)
}

async function fetchFromBeacon(beaconUrl: string, ref: TxBlobRef): Promise<string[] | null> {
  // Beacon API array params are comma-separated in a single query param
  // (repeated params get last-one-wins parsing from anvil's axum router).
  const query = `versioned_hashes=${ref.versionedHashes.join(',')}`
  const entries = await beaconBlobsRequest(`${beaconUrl}/eth/v1/beacon/blobs/${ref.blockId}?${query}`)
  if (!entries) return null

  // Legacy/sidecar-shaped entries carry commitments: verify + reorder exactly.
  if (entries.every((e) => typeof e === 'object' && e !== null && 'kzg_commitment' in e)) {
    const byHash = new Map<string, string>()
    for (const e of entries as { blob: string; kzg_commitment: string }[]) {
      byHash.set(await versionedHashOfCommitment(e.kzg_commitment), e.blob.toLowerCase())
    }
    const ordered = ref.versionedHashes.map((vh) => byHash.get(vh.toLowerCase()))
    return ordered.every(Boolean) ? (ordered as string[]) : null
  }

  // Bare-blob entries: trust the filter when counts line up...
  const blobs = (entries as (string | { blob: string })[]).map((e) =>
    typeof e === 'string' ? e : e.blob,
  )
  if (blobs.length === ref.versionedHashes.length && blobs.every(isBlobHex)) return blobs

  // ...otherwise ask for each hash individually so ordering is by construction.
  const singles: string[] = []
  for (const vh of ref.versionedHashes) {
    const one = await beaconBlobsRequest(
      `${beaconUrl}/eth/v1/beacon/blobs/${ref.blockId}?versioned_hashes=${vh}`,
    )
    const blob = one?.map((e: any) => (typeof e === 'string' ? e : e.blob)).find(isBlobHex)
    if (!blob) return null
    singles.push(blob)
  }
  return singles
}

async function beaconBlobsRequest(url: string): Promise<any[] | null> {
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} from ${url}`)
  const body = await res.json()
  return Array.isArray(body?.data) ? body.data : null
}

async function fetchFromBlobscan(api: string, versionedHash: string): Promise<string> {
  const res = await fetch(`${api}/blobs/${versionedHash}`)
  if (!res.ok) throw new Error(`blobscan ${res.status} for ${versionedHash}`)
  const meta = await res.json()

  if (typeof meta.commitment === 'string') {
    const check = await versionedHashOfCommitment(meta.commitment)
    if (check.toLowerCase() !== versionedHash.toLowerCase()) {
      throw new Error(`blobscan commitment mismatch for ${versionedHash}`)
    }
  }
  if (isBlobHex(meta.data)) return meta.data

  for (const ref of meta.dataStorageReferences ?? []) {
    try {
      const url: string = ref.url ?? ref
      const dataRes = await fetch(url)
      if (!dataRes.ok) continue
      const text = (await dataRes.text()).trim()
      const hex = text.startsWith('0x') ? text : `0x${text}`
      if (isBlobHex(hex)) return hex
    } catch {
      // try next storage reference
    }
  }
  throw new Error(`blobscan had no fetchable data for ${versionedHash}`)
}

function isBlobHex(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('0x') && value.length === HEX_BLOB_LEN
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16)
  return out
}

function bytesToHexStr(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
