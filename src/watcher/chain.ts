// Chain following: connect to an RPC, filter the broadcaster's blob txs by calldata
// tag, and map execution blocks to beacon block_ids for blob retrieval.

import {
  createPublicClient,
  http,
  type Block,
  type PublicClient,
  type Transaction,
} from 'viem'
import { CHAIN_PRESETS, type ChainPreset } from '../core/constants.ts'
import { decodeTag, type Tag } from '../core/wire.ts'

export interface WatchCtx {
  client: PublicClient
  chainId: number
  beaconUrl: string
  blobscanApi?: string
  blockIdMode: ChainPreset['blockIdMode']
  /** Lowercased broadcaster address. */
  broadcaster: string
}

export interface TaggedTx {
  tag: Tag
  txHash: string
  versionedHashes: string[]
  blockNumber: bigint
}

export async function connect(
  rpcUrl: string,
  broadcaster: string,
  beaconOverride?: string,
): Promise<WatchCtx> {
  const client = createPublicClient({ transport: http(rpcUrl) })
  const chainId = await client.getChainId()
  const preset = CHAIN_PRESETS[chainId]
  const beaconUrl = beaconOverride || preset?.beaconUrl || rpcUrl
  return {
    client,
    chainId,
    beaconUrl,
    blobscanApi: preset?.blobscanApi,
    blockIdMode: preset?.blockIdMode ?? (chainId === 31337 ? 'execution-number' : 'parent-beacon-root'),
    broadcaster: broadcaster.toLowerCase(),
  }
}

/** Blobcast txs (any stream) from the broadcaster in a block. */
export function taggedTxsInBlock(ctx: WatchCtx, block: Block<bigint, true>): TaggedTx[] {
  const out: TaggedTx[] = []
  for (const tx of block.transactions as Transaction[]) {
    if (tx.type !== 'eip4844') continue
    if (tx.from.toLowerCase() !== ctx.broadcaster) continue
    const tag = decodeTag(hexToBytes(tx.input))
    if (!tag) continue
    if (!tx.blobVersionedHashes?.length) continue
    out.push({
      tag,
      txHash: tx.hash,
      versionedHashes: tx.blobVersionedHashes as string[],
      blockNumber: block.number!,
    })
  }
  return out
}

/**
 * Beacon block_id for execution block N. Anvil's shim takes the execution number;
 * real networks use block N+1's parentBeaconBlockRoot (EIP-4788), which exists as
 * soon as the next block lands — retry briefly at the live head.
 */
export async function resolveBlockId(ctx: WatchCtx, blockNumber: bigint): Promise<string> {
  if (ctx.blockIdMode === 'execution-number') return blockNumber.toString()
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      const next = await ctx.client.getBlock({ blockNumber: blockNumber + 1n })
      if (next.parentBeaconBlockRoot) return next.parentBeaconBlockRoot
    } catch {
      // next block not there yet
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`block ${blockNumber + 1n} never appeared; cannot derive beacon root`)
}

/** Lowest block with timestamp >= ts, by bisection. Returns head if the chain hasn't reached ts. */
export async function findBlockAtTime(client: PublicClient, ts: number): Promise<bigint> {
  const head = await client.getBlock()
  if (Number(head.timestamp) < ts) return head.number!
  let lo = 0n
  let hi = head.number!
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    const block = await client.getBlock({ blockNumber: mid })
    if (Number(block.timestamp) < ts) lo = mid + 1n
    else hi = mid
  }
  return lo
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16)
  return out
}
