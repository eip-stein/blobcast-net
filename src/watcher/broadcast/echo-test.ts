// Dev-only, manual verification: proves the browser blob-send pipeline (KZG worker
// + isomorphic BlobSender + wire format) works end-to-end against a local anvil.
// Not part of the product UI — wired behind a button in the watcher's Config pane
// (see src/watcher/main.ts / index.html). A developer runs this manually against
// `anvil`; it is not meant for end users.
//
// Forces wrapper: 'v1' (the EIP-7594 cell-proof network wrapper) rather than
// BlobSender's anvil-default 'auto' (-> 'v0' sidecar): the v0 path only exercises
// blobToKzgCommitment/computeBlobKzgProof, leaving computeCellProofs — 128 proofs
// per blob, the bulk of the worker's job and the ONLY path real networks
// (Sepolia/mainnet) use — completely unverified. anvil accepts v1 txs too (see
// BLOBCAST_FORCE_V1 in src/broadcaster/sender.ts), so this is a strictly stronger
// test for the same local setup.

import { bytesToHex, hexToBytes, toBlobs } from 'viem'
import { KIND_SEGMENT, WIRE_VERSION } from '../../core/constants.ts'
import { BlobSender } from '../../core/sender.ts'
import { encodePayload, randomStreamId } from '../../core/wire.ts'
import { fetchPayload } from '../blobs.ts'
import { connect, type TaggedTx } from '../chain.ts'
import { KzgWorkerClient } from './kzg-client.ts'
import { BroadcastSession } from './session.ts'

const TEST_BODY_BYTES = 4096

export async function runBrowserEchoTest(
  rpcUrl: string,
  log: (msg: string) => void,
): Promise<boolean> {
  const kzgClient = new KzgWorkerClient()
  try {
    const session = new BroadcastSession()
    log(`echo test: session key ${session.address}`)

    await session.fundFromAnvilDefault(rpcUrl)
    log('echo test: funded from anvil default account #0')

    const sender = new BlobSender({ rpcUrl, account: session.account, kzg: kzgClient, wrapper: 'v1' })
    await sender.init()

    const body = new Uint8Array(TEST_BODY_BYTES)
    crypto.getRandomValues(body)
    const tag = {
      version: WIRE_VERSION,
      kind: KIND_SEGMENT,
      streamId: randomStreamId(),
      seqno: 0,
    } as const
    const payload = encodePayload(tag, body)

    // Same derivation BlobSender.sendPayload uses internally — deterministic, so
    // prepare()'s cache keys line up with what BlobSender (and viem/blobtx.ts)
    // will look up.
    const blobs = toBlobs({ data: bytesToHex(payload) })
    await kzgClient.prepare(blobs.map((b) => hexToBytes(b)))
    log(`echo test: sending ${payload.length}B (${blobs.length} blob) from ${sender.address}, wrapper v1`)

    const sent = await sender.sendPayload(tag, payload)
    log(`echo test: mined in block ${sent.receipt.blockNumber} — tx ${sent.hash}`)

    const ctx = await connect(rpcUrl, session.address)
    const tx = await ctx.client.getTransaction({ hash: sent.hash })
    if (!tx.blobVersionedHashes?.length) throw new Error('sent tx has no blobVersionedHashes')
    const tagged: TaggedTx = {
      tag,
      txHash: sent.hash,
      versionedHashes: tx.blobVersionedHashes as string[],
      blockNumber: sent.receipt.blockNumber,
    }
    const { body: fetched } = await fetchPayload(ctx, tagged)

    if (fetched.length !== body.length) {
      throw new Error(`length mismatch: got ${fetched.length}B, want ${body.length}B`)
    }
    for (let i = 0; i < body.length; i++) {
      if (fetched[i] !== body[i]) throw new Error(`byte mismatch at offset ${i}`)
    }

    const sweepHash = await session.sweepBack(ctx.client, rpcUrl)
    log(sweepHash ? `echo test: swept session key balance back — tx ${sweepHash}` : 'echo test: nothing to sweep')

    log(`echo test: PASS — ${fetched.length}B roundtripped through ${blobs.length} blob(s), v1 wrapper`)
    return true
  } catch (err) {
    log(`echo test: FAIL — ${(err as Error).message ?? err}`)
    return false
  } finally {
    kzgClient.terminate()
  }
}
