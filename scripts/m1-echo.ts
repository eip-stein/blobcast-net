// Milestone 1: blob roundtrip on anvil.
// Sends ~300 KB of random bytes as a 3-blob tx, fetches the blobs back through the
// same path the watcher uses (beacon shim -> anvil RPC fallback), and byte-compares.
// Spawns anvil itself if nothing is listening on 8545.

import { spawn, type ChildProcess } from 'node:child_process'
import { webcrypto } from 'node:crypto'
import { homedir } from 'node:os'

// Node 18 has no global WebCrypto (browsers and Node >=19 do).
if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as Crypto
import { createPublicClient, http } from 'viem'
import { payloadFromBlobs } from '../src/core/blobcodec.ts'
import { fetchTxBlobs } from '../src/core/blobfetch.ts'
import { KIND_SEGMENT, WIRE_VERSION } from '../src/core/constants.ts'
import { decodePayload, encodePayload, randomStreamId } from '../src/core/wire.ts'
import { BlobSender } from '../src/broadcaster/sender.ts'

// 127.0.0.1, not localhost: Node 18 fetch resolves localhost to ::1 first,
// but anvil listens on IPv4 only.
const RPC = 'http://127.0.0.1:8545'
const ANVIL_BIN = process.env.ANVIL_BIN ?? `${homedir()}/.foundry/bin/anvil`
const ANVIL_KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const

async function rpcUp(): Promise<boolean> {
  try {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    })
    return res.ok
  } catch {
    return false
  }
}

async function main() {
  let anvil: ChildProcess | undefined
  if (await rpcUp()) {
    console.log('using anvil already running on :8545')
  } else {
    console.log(`starting ${ANVIL_BIN} --block-time 2`)
    anvil = spawn(ANVIL_BIN, ['--block-time', '2'], { stdio: 'ignore' })
    for (let i = 0; i < 50 && !(await rpcUp()); i++) await new Promise((r) => setTimeout(r, 200))
    if (!(await rpcUp())) throw new Error('anvil did not come up on :8545')
  }

  try {
    const payloadBody = new Uint8Array(300_000)
    crypto.getRandomValues(payloadBody.subarray(0, 65536))
    for (let off = 65536; off < payloadBody.length; off += 65536) {
      payloadBody.set(payloadBody.subarray(0, Math.min(65536, payloadBody.length - off)), off)
    }
    const tag = {
      version: WIRE_VERSION,
      kind: KIND_SEGMENT,
      streamId: randomStreamId(),
      seqno: 0,
    } as const
    const payload = encodePayload(tag, payloadBody)

    const sender = new BlobSender(RPC, ANVIL_KEY0)
    await sender.init()
    console.log(`sending ${payload.length} bytes from ${sender.address} ...`)
    const sent = await sender.sendPayload(tag, payload)
    console.log(
      `mined in block ${sent.receipt.blockNumber} — tx ${sent.hash} (${sent.blobCount} blobs)`,
    )

    const client = createPublicClient({ transport: http(RPC) })
    const tx = await client.getTransaction({ hash: sent.hash })
    if (!tx.blobVersionedHashes?.length) throw new Error('tx has no blobVersionedHashes')

    const blobs = await fetchTxBlobs(
      { beaconUrl: RPC, blockIdMode: 'execution-number', rpcRequest: (method, params) => client.request({ method: method as any, params: params as any }) },
      {
        txHash: sent.hash,
        versionedHashes: tx.blobVersionedHashes as string[],
        blockId: String(sent.receipt.blockNumber),
      },
    )
    console.log(`fetched ${blobs.length} blobs back`)

    const roundtripped = payloadFromBlobs(blobs)
    const decoded = decodePayload(roundtripped)
    if (!decoded) throw new Error('payload failed tag decode')
    if (decoded.tag.seqno !== tag.seqno || decoded.tag.streamId !== tag.streamId) {
      throw new Error('tag mismatch after roundtrip')
    }
    if (decoded.body.length !== payloadBody.length) {
      throw new Error(`length mismatch: ${decoded.body.length} != ${payloadBody.length}`)
    }
    for (let i = 0; i < payloadBody.length; i++) {
      if (decoded.body[i] !== payloadBody[i]) throw new Error(`byte mismatch at ${i}`)
    }
    console.log(`ROUNDTRIP OK (${payload.length} bytes, ${sent.blobCount} blobs)`)
  } finally {
    anvil?.kill()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
