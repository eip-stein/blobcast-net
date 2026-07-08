// Fetch + decode the payload of one blobcast tx.

import { payloadFromBlobs } from '../core/blobcodec.ts'
import { fetchTxBlobs } from '../core/blobfetch.ts'
import { decodePayload } from '../core/wire.ts'
import { resolveBlockId, type TaggedTx, type WatchCtx } from './chain.ts'

export async function fetchPayload(
  ctx: WatchCtx,
  tx: TaggedTx,
): Promise<{ body: Uint8Array }> {
  const blockId = await resolveBlockId(ctx, tx.blockNumber)
  const blobs = await fetchTxBlobs(
    {
      beaconUrl: ctx.beaconUrl,
      blobscanApi: ctx.blobscanApi,
      blockIdMode: ctx.blockIdMode,
      rpcRequest:
        ctx.chainId === 31337
          ? (method, params) =>
              ctx.client.request({ method: method as never, params: params as never })
          : undefined,
    },
    { txHash: tx.txHash, versionedHashes: tx.versionedHashes, blockId },
  )
  const payload = decodePayload(payloadFromBlobs(blobs))
  if (!payload) throw new Error(`tx ${tx.txHash}: blob payload missing blobcast header`)
  const { tag } = payload
  if (tag.streamId !== tx.tag.streamId || tag.seqno !== tx.tag.seqno || tag.kind !== tx.tag.kind) {
    throw new Error(`tx ${tx.txHash}: blob payload tag does not match calldata tag`)
  }
  return { body: payload.body }
}
