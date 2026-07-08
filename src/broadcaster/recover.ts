// Recover a finished broadcast from chain data alone: given the manifest tx, scan
// forward for the stream's segment txs, pull the blobs from the beacon API (or
// Blobscan once beacon retention has expired), verify seqno continuity, and write
// init + fragments back out — byte-identical to the fMP4 the broadcaster split.

import { writeFileSync } from 'node:fs'
import { createPublicClient, http, type PublicClient } from 'viem'
import { payloadFromBlobs } from '../core/blobcodec.ts'
import { fetchTxBlobs, type BlobSource } from '../core/blobfetch.ts'
import { CHAIN_PRESETS, KIND_MANIFEST, KIND_SEGMENT } from '../core/constants.ts'
import { base64ToBytes, decodeManifest, type Manifest } from '../core/manifest.ts'
import { decodePayload, decodeTag } from '../core/wire.ts'
import { hexToBytes, resolveBlockId, taggedTxsInBlock, type TaggedTx, type WatchCtx } from '../watcher/chain.ts'

/** Stop scanning after this many consecutive blocks without a stream tx. */
const SILENT_GAP_BLOCKS = 25n
const SCAN_BATCH = 10

export async function recoverStream(opts: {
  rpcUrl: string
  manifestTx: string
  outPath: string
}): Promise<{ manifest: Manifest; segments: number; bytes: number }> {
  const client = createPublicClient({ transport: http(opts.rpcUrl) })
  const chainId = await client.getChainId()
  const preset = CHAIN_PRESETS[chainId]
  const ctx: WatchCtx = {
    client,
    chainId,
    beaconUrl: preset?.beaconUrl ?? opts.rpcUrl,
    blobscanApi: preset?.blobscanApi,
    blockIdMode: preset?.blockIdMode ?? (chainId === 31337 ? 'execution-number' : 'parent-beacon-root'),
    broadcaster: '', // filled from the manifest tx below
  }
  const source: BlobSource = {
    beaconUrl: ctx.beaconUrl,
    blobscanApi: ctx.blobscanApi,
    blockIdMode: ctx.blockIdMode,
    rpcRequest:
      chainId === 31337
        ? (method, params) => client.request({ method: method as never, params: params as never })
        : undefined,
  }

  // Manifest: gives us the broadcaster address, streamId, and init segment.
  const mtx = await client.getTransaction({ hash: opts.manifestTx as `0x${string}` })
  const mtag = decodeTag(hexToBytes(mtx.input))
  if (!mtag || mtag.kind !== KIND_MANIFEST) throw new Error('tx is not a blobcast manifest')
  ctx.broadcaster = mtx.from.toLowerCase()
  const manifest = decodeManifest(
    await fetchBody(client, source, {
      tag: mtag,
      txHash: opts.manifestTx,
      versionedHashes: (mtx.blobVersionedHashes ?? []) as string[],
      blockNumber: mtx.blockNumber!,
    }),
  )
  console.log(`manifest: "${manifest.title}" streamId ${manifest.streamId} by ${mtx.from}`)

  // Scan forward from the manifest block until the stream goes silent.
  const head = await client.getBlockNumber()
  const segments = new Map<number, Uint8Array>()
  let lastHit = mtx.blockNumber!
  for (let n = mtx.blockNumber!; n <= head && n - lastHit <= SILENT_GAP_BLOCKS; ) {
    const batchEnd = n + BigInt(SCAN_BATCH) - 1n < head ? n + BigInt(SCAN_BATCH) - 1n : head
    const blocks = await Promise.all(
      Array.from({ length: Number(batchEnd - n + 1n) }, (_, i) =>
        client.getBlock({ blockNumber: n + BigInt(i), includeTransactions: true }),
      ),
    )
    for (const block of blocks) {
      for (const tx of taggedTxsInBlock(ctx, block)) {
        if (tx.tag.kind !== KIND_SEGMENT || tx.tag.streamId !== manifest.streamId) continue
        lastHit = block.number!
        if (segments.has(tx.tag.seqno)) continue
        const body = await fetchBody(client, source, tx)
        segments.set(tx.tag.seqno, body)
        console.log(`  seg ${tx.tag.seqno}: ${body.length} B (block ${block.number})`)
      }
    }
    n = batchEnd + 1n
  }
  if (segments.size === 0) throw new Error('no segments found for this stream')

  // Continuity check, then reassemble exactly what the broadcaster split.
  const seqnos = [...segments.keys()].sort((a, b) => a - b)
  for (let i = 0; i < seqnos.length; i++) {
    if (seqnos[i] !== i) throw new Error(`missing segment ${i} (found: ${seqnos.join(',')})`)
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
  writeFileSync(opts.outPath, out)
  return { manifest, segments: segments.size, bytes: total }
}

async function fetchBody(
  client: PublicClient,
  source: BlobSource,
  tx: { tag: TaggedTx['tag']; txHash: string; versionedHashes: string[]; blockNumber: bigint },
): Promise<Uint8Array> {
  const ctxLike = {
    client,
    blockIdMode: source.blockIdMode,
  } as WatchCtx
  const blockId = await resolveBlockId(ctxLike, tx.blockNumber)
  const blobs = await fetchTxBlobs(source, {
    txHash: tx.txHash,
    versionedHashes: tx.versionedHashes,
    blockId,
  })
  const payload = decodePayload(payloadFromBlobs(blobs))
  if (!payload) throw new Error(`tx ${tx.txHash}: payload missing blobcast header`)
  if (payload.tag.streamId !== tx.tag.streamId || payload.tag.seqno !== tx.tag.seqno) {
    throw new Error(`tx ${tx.txHash}: payload tag mismatch`)
  }
  return payload.body
}
