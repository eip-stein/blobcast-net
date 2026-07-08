// M3 gate: send ONE small blob tx to Sepolia (viem builds the pre-Fusaka v0 blob
// sidecar). If the mempool wants EIP-7594 cell proofs, submission fails here and we
// know to build the sidecar manually. On success, fetch the blob back through the
// public beacon API exactly like the watcher would.

import { webcrypto } from 'node:crypto'
if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as Crypto
import { readFileSync } from 'node:fs'
import { createPublicClient, http, type Hex } from 'viem'
import { payloadFromBlobs } from '../src/core/blobcodec.ts'
import { fetchTxBlobs } from '../src/core/blobfetch.ts'
import { CHAIN_PRESETS, KIND_SEGMENT, WIRE_VERSION } from '../src/core/constants.ts'
import { decodePayload, encodePayload, randomStreamId } from '../src/core/wire.ts'
import { BlobSender } from '../src/broadcaster/sender.ts'

for (const line of readFileSync('.env', 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
  if (m && !(m[1]! in process.env)) process.env[m[1]!] = m[2]!
}

const preset = CHAIN_PRESETS[11155111]!
const RPC = process.argv[2] ?? preset.rpcUrl

async function main() {
  const sender = new BlobSender(RPC, process.env.BLOBCAST_PRIVATE_KEY as Hex)
  await sender.init()
  console.log(`sender ${sender.address} via ${RPC}`)

  const tag = {
    version: WIRE_VERSION,
    kind: KIND_SEGMENT,
    streamId: randomStreamId(),
    seqno: 0,
  } as const
  const payload = encodePayload(tag, new TextEncoder().encode('blobcast sepolia smoke test'))

  console.log('submitting 1-blob tx (v0 proof wrapper)...')
  const sent = await sender.sendPayload(tag, payload)
  console.log(`MINED: block ${sent.receipt.blockNumber}, tx ${sent.hash}`)
  console.log(`blob gas price: ${sent.receipt.blobGasPrice} wei`)

  const client = createPublicClient({ transport: http(RPC) })
  const tx = await client.getTransaction({ hash: sent.hash })
  const next = await (async () => {
    for (let i = 0; i < 20; i++) {
      try {
        return await client.getBlock({ blockNumber: sent.receipt.blockNumber + 1n })
      } catch {
        await new Promise((r) => setTimeout(r, 4000))
      }
    }
    throw new Error('next block never appeared')
  })()
  console.log(`beacon root for block ${sent.receipt.blockNumber}: ${next.parentBeaconBlockRoot}`)

  const blobs = await fetchTxBlobs(
    { beaconUrl: preset.beaconUrl, blobscanApi: preset.blobscanApi, blockIdMode: 'parent-beacon-root' },
    {
      txHash: sent.hash,
      versionedHashes: tx.blobVersionedHashes as string[],
      blockId: next.parentBeaconBlockRoot!,
    },
  )
  const decoded = decodePayload(payloadFromBlobs(blobs))
  const text = new TextDecoder().decode(decoded!.body)
  if (text !== 'blobcast sepolia smoke test') throw new Error(`payload mismatch: "${text}"`)
  console.log(`SMOKE TEST OK — beacon retrieval verified ("${text}")`)
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:')
  console.error(err)
  process.exit(1)
})
