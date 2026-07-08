// Station log discovery: chunked eth_getLogs over SegmentPublished, dedup by
// (streamId, sequence) keeping the highest (blockNumber, logIndex) — same
// defensive habit eth-radio's own demo server uses, even though the contract
// itself already prevents true duplicate publishes. Also verifies the
// previousSegmentHash integrity chain purely from event data (no blob fetch
// needed for that check — it's cheaper to do here than after reconstruction).

import type { PublicClient } from 'viem'
import { GETLOGS_CHUNK_BLOCKS, SEGMENT_PUBLISHED_EVENT, ZERO_HASH } from './constants.ts'

export interface StationSegment {
  streamId: string
  sequence: number
  publisher: string
  durationMs: number
  payloadBytes: number
  /** 0x-prefixed sha256 of the segment payload, from the event. */
  payloadSha256: string
  codec: string
  /** 0x-prefixed. Zero hash for sequence 0; sha256 of the previous segment's payload otherwise. */
  previousSegmentHash: string
  blobVersionedHashes: string[]
  blockNumber: bigint
  logIndex: number
  transactionHash: string
}

export interface StationStreamInfo {
  streamId: string
  count: number
  latestSequence: number
  /** Block of the highest-sequence known segment — used for "last active" dating. */
  latestBlockNumber: bigint
  /** Block of the lowest-sequence (usually 0) known segment — the first part of
   * this stream to fall out of the beacon blob retention window. */
  oldestBlockNumber: bigint
}

/** Chunked eth_getLogs for SegmentPublished, decoded to StationSegment[], in log order. */
export async function fetchSegmentLogs(
  client: PublicClient,
  stationAddress: string,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<StationSegment[]> {
  const out: StationSegment[] = []
  let start = fromBlock
  while (start <= toBlock) {
    const windowEnd = start + GETLOGS_CHUNK_BLOCKS - 1n
    const end = windowEnd > toBlock ? toBlock : windowEnd
    const logs = await client.getLogs({
      address: stationAddress as `0x${string}`,
      event: SEGMENT_PUBLISHED_EVENT,
      fromBlock: start,
      toBlock: end,
    })
    for (const entry of logs) {
      const args = entry.args
      if (args.streamId === undefined) continue // decode failure — skip defensively
      out.push({
        streamId: args.streamId,
        sequence: Number(args.sequence ?? 0n),
        publisher: args.publisher ?? '0x0000000000000000000000000000000000000000',
        durationMs: Number(args.durationMs ?? 0n),
        payloadBytes: Number(args.payloadBytes ?? 0),
        payloadSha256: args.payloadSha256 ?? ZERO_HASH,
        codec: args.codec ?? '',
        previousSegmentHash: args.previousSegmentHash ?? ZERO_HASH,
        blobVersionedHashes: [...(args.blobVersionedHashes ?? [])],
        blockNumber: entry.blockNumber,
        logIndex: entry.logIndex,
        transactionHash: entry.transactionHash,
      })
    }
    start = end + 1n
  }
  return out
}

/** In-memory index of all known segments across all streamIds, with polling for new ones. */
export class StationIndex {
  private segments = new Map<string, StationSegment>() // key: `${streamId}#${sequence}`
  private lastBlock: bigint | null = null

  constructor(private log: (msg: string) => void) {}

  /** Fetch all logs from fromBlock through current head. */
  async bootstrap(client: PublicClient, stationAddress: string, fromBlock: bigint): Promise<StationSegment[]> {
    const head = await client.getBlockNumber()
    const logs = await fetchSegmentLogs(client, stationAddress, fromBlock, head)
    const added = this.ingest(logs)
    this.lastBlock = head
    return added
  }

  /** Fetch only new logs since the last bootstrap/poll. Call bootstrap() first. */
  async pollOnce(client: PublicClient, stationAddress: string): Promise<StationSegment[]> {
    if (this.lastBlock === null) throw new Error('StationIndex.bootstrap() must run before pollOnce()')
    const head = await client.getBlockNumber()
    if (head <= this.lastBlock) return []
    const logs = await fetchSegmentLogs(client, stationAddress, this.lastBlock + 1n, head)
    this.lastBlock = head
    return this.ingest(logs)
  }

  private ingest(logs: StationSegment[]): StationSegment[] {
    const added: StationSegment[] = []
    for (const seg of logs) {
      const key = `${seg.streamId}#${seg.sequence}`
      const existing = this.segments.get(key)
      if (existing) {
        const better =
          seg.blockNumber > existing.blockNumber ||
          (seg.blockNumber === existing.blockNumber && seg.logIndex > existing.logIndex)
        if (!better) continue
      }
      this.segments.set(key, seg)
      added.push(seg)
      this.verifyChain(seg)
    }
    return added
  }

  private verifyChain(seg: StationSegment): void {
    if (seg.sequence === 0) {
      if (seg.previousSegmentHash.toLowerCase() !== ZERO_HASH) {
        this.log(`warning: ${seg.streamId}#0 previousSegmentHash is not the zero hash`)
      }
      return
    }
    const prev = this.segments.get(`${seg.streamId}#${seg.sequence - 1}`)
    if (!prev) return // predecessor not seen (yet) — nothing to check against
    if (seg.previousSegmentHash.toLowerCase() !== prev.payloadSha256.toLowerCase()) {
      this.log(
        `warning: hash-chain mismatch — ${seg.streamId}#${seg.sequence}.previousSegmentHash ` +
          `!= sha256(${seg.streamId}#${seg.sequence - 1}.payload)`,
      )
    }
  }

  streams(): StationStreamInfo[] {
    const byStream = new Map<
      string,
      { count: number; latestSeq: number; latestBlock: bigint; oldestSeq: number; oldestBlock: bigint }
    >()
    for (const seg of this.segments.values()) {
      const cur = byStream.get(seg.streamId) ?? {
        count: 0,
        latestSeq: -1,
        latestBlock: seg.blockNumber,
        oldestSeq: Number.POSITIVE_INFINITY,
        oldestBlock: seg.blockNumber,
      }
      cur.count++
      if (seg.sequence >= cur.latestSeq) {
        cur.latestSeq = seg.sequence
        cur.latestBlock = seg.blockNumber
      }
      if (seg.sequence <= cur.oldestSeq) {
        cur.oldestSeq = seg.sequence
        cur.oldestBlock = seg.blockNumber
      }
      byStream.set(seg.streamId, cur)
    }
    return [...byStream.entries()].map(([streamId, v]) => ({
      streamId,
      count: v.count,
      latestSequence: v.latestSeq,
      latestBlockNumber: v.latestBlock,
      oldestBlockNumber: v.oldestBlock,
    }))
  }

  segmentsFor(streamId: string): StationSegment[] {
    return [...this.segments.values()]
      .filter((s) => s.streamId === streamId)
      .sort((a, b) => a.sequence - b.sequence)
  }

  allVersionedHashesFor(streamId: string): Set<string> {
    const out = new Set<string>()
    for (const seg of this.segmentsFor(streamId)) {
      for (const vh of seg.blobVersionedHashes) out.add(vh.toLowerCase())
    }
    return out
  }
}
