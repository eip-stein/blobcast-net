// Blob tx sender: one instance per stream, owns the nonce sequence.
// Geth's blobpool rejects nonce gaps and needs ~100% fee bumps for replacement,
// so we track the nonce locally and bump-replace on stall rather than ever skipping.

import cKzg from 'c-kzg'
import {
  blobsToCommitments,
  bytesToHex,
  commitmentsToVersionedHashes,
  concatHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  fromRlp,
  hexToBytes,
  http,
  parseGwei,
  toBlobs,
  toRlp,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { encodeTag, type Tag } from '../core/wire.ts'

// c-kzg v4 embeds the official trusted setup; viem just needs these two methods
// (its setupKzg helper predates the v4 loadTrustedSetup(precompute, path?) signature).
cKzg.loadTrustedSetup(0)
const kzg = {
  blobToKzgCommitment: cKzg.blobToKzgCommitment,
  computeBlobKzgProof: cKzg.computeBlobKzgProof,
}

// Generous: load-balanced RPCs can lag 20-30s serving a receipt that exists.
const RECEIPT_TIMEOUT_MS = 45_000
const MAX_BUMPS = 3

export interface SendResult {
  hash: Hex
  blobCount: number
  bytes: number
  receipt: TransactionReceipt
}

export class BlobSender {
  readonly account: PrivateKeyAccount
  private publicClient!: PublicClient
  private walletClient!: WalletClient
  private nonce = 0
  private chainId = 0
  /** Serializes raw sendTransaction calls so txs hit the pool in nonce order
   * (geth's blobpool rejects gaps), while receipt-waits overlap freely. */
  private sendMutex: Promise<unknown> = Promise.resolve()
  /** Optional ceiling for maxFeePerBlobGas (mainnet safety valve). */
  maxBlobFeeCap?: bigint

  constructor(
    private rpcUrl: string,
    privateKey: Hex,
  ) {
    this.account = privateKeyToAccount(privateKey)
  }

  async init(): Promise<void> {
    const transport = http(this.rpcUrl)
    const probe = createPublicClient({ transport })
    this.chainId = await probe.getChainId()
    const chain = defineChain({
      id: this.chainId,
      name: `chain-${this.chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [this.rpcUrl] } },
    })
    this.publicClient = createPublicClient({ chain, transport })
    this.walletClient = createWalletClient({ account: this.account, chain, transport })
    this.nonce = await this.publicClient.getTransactionCount({
      address: this.account.address,
      blockTag: 'pending',
    })
  }

  get address(): Hex {
    return this.account.address
  }

  /**
   * Send one payload as a single blob tx (calldata = 18-byte tag, blobs = payload)
   * and wait for inclusion, bump-replacing on stall. Throws after MAX_BUMPS —
   * a stuck nonce blocks everything behind it, so dying loudly beats limping.
   */
  async sendPayload(tag: Tag, payload: Uint8Array): Promise<SendResult> {
    const blobs = toBlobs({ data: bytesToHex(payload) })
    const nonce = this.nonce++

    let blobFee = await this.suggestBlobFee()
    let { maxFeePerGas, maxPriorityFeePerGas } = await this.suggestExecFees()

    let lastHash: Hex | undefined
    for (let attempt = 0; ; attempt++) {
      let hash: Hex
      try {
        hash = await this.queueSend(() =>
          this.submitBlobTx({
            blobs,
            data: bytesToHex(encodeTag(tag)),
            nonce,
            blobFee,
            maxFeePerGas,
            maxPriorityFeePerGas,
          }),
        )
      } catch (err) {
        // A bump resend rejected with "nonce too low" means the earlier attempt
        // was mined and the RPC was just slow serving its receipt — recover it.
        if (lastHash && /nonce too low|already known/i.test(String(err))) {
          const receipt = await this.publicClient.waitForTransactionReceipt({
            hash: lastHash,
            timeout: RECEIPT_TIMEOUT_MS,
          })
          return { hash: lastHash, blobCount: blobs.length, bytes: payload.length, receipt }
        }
        throw err
      }
      lastHash = hash
      try {
        const receipt = await this.publicClient.waitForTransactionReceipt({
          hash,
          timeout: RECEIPT_TIMEOUT_MS,
        })
        return { hash, blobCount: blobs.length, bytes: payload.length, receipt }
      } catch (err) {
        if (attempt >= MAX_BUMPS) {
          throw new Error(
            `blob tx nonce ${nonce} still not mined after ${MAX_BUMPS} fee bumps ` +
              `(last: ${hash}); aborting stream — check fees/provider. ${err}`,
          )
        }
        // Same nonce, all fees doubled (blob replacement needs ~100% bump).
        blobFee = this.capBlobFee(blobFee * 2n)
        maxFeePerGas *= 2n
        maxPriorityFeePerGas *= 2n
      }
    }
  }

  /**
   * Anvil still takes the pre-Fusaka v0 sidecar that viem builds natively. Real
   * networks post-Osaka expect the EIP-7594 wrapper —
   * rlp([tx_payload_body, 1, blobs, commitments, cell_proofs]) with 128 cell
   * proofs per blob — which viem can't produce yet, so we sign the canonical tx
   * and assemble the wrapper ourselves. (Some provider backends convert v0
   * wrappers, but load-balanced fleets do so inconsistently — seen live on dRPC.)
   * Explicit gas everywhere: eth_estimateGas would put the multi-MB blobs array
   * in the request body, which public providers 503 on.
   */
  private async submitBlobTx(opts: {
    blobs: readonly Hex[]
    data: Hex
    nonce: number
    blobFee: bigint
    maxFeePerGas: bigint
    maxPriorityFeePerGas: bigint
  }): Promise<Hex> {
    const { blobs, data, nonce, blobFee, maxFeePerGas, maxPriorityFeePerGas } = opts
    // BLOBCAST_FORCE_V1 lets us exercise the EIP-7594 wrapper against anvil.
    if (this.chainId === 31337 && !process.env.BLOBCAST_FORCE_V1) {
      return this.walletClient.sendTransaction({
        account: this.account,
        chain: this.walletClient.chain,
        to: this.account.address,
        data,
        blobs,
        kzg,
        nonce,
        gas: 50_000n,
        maxFeePerBlobGas: blobFee,
        maxFeePerGas,
        maxPriorityFeePerGas,
      })
    }

    const commitments = blobsToCommitments({ blobs, kzg })
    const blobVersionedHashes = [...commitmentsToVersionedHashes({ commitments })]
    const signed = await this.account.signTransaction({
      type: 'eip4844',
      chainId: this.chainId,
      nonce,
      to: this.account.address,
      value: 0n,
      data,
      gas: 50_000n,
      maxFeePerGas,
      maxPriorityFeePerGas,
      maxFeePerBlobGas: blobFee,
      blobVersionedHashes,
    })
    // signed = 0x03 || rlp(tx_payload_body); rewrap per EIP-7594.
    const txPayloadBody = fromRlp(`0x${signed.slice(4)}` as Hex)
    const cellProofs: Hex[] = []
    for (const blob of blobs) {
      const [, proofs] = cKzg.computeCellsAndKzgProofs(hexToBytes(blob))
      for (const proof of proofs) cellProofs.push(bytesToHex(proof))
    }
    const raw = concatHex([
      '0x03',
      toRlp([txPayloadBody, '0x01', blobs, commitments, cellProofs]),
    ])
    return this.publicClient.request({
      method: 'eth_sendRawTransaction',
      params: [raw],
    })
  }

  private queueSend(fn: () => Promise<Hex>): Promise<Hex> {
    const run = this.sendMutex.then(fn, fn)
    this.sendMutex = run.catch(() => {})
    return run
  }

  private async suggestBlobFee(): Promise<bigint> {
    const base = await this.publicClient.getBlobBaseFee()
    // 2x headroom; never below 1 gwei on public networks so replacement bumps
    // have room, but on a fresh devnet (base fee 1 wei) any value works.
    const floor = this.chainId === 31337 ? 1n : parseGwei('1')
    const fee = base * 2n > floor ? base * 2n : floor
    return this.capBlobFee(fee)
  }

  private capBlobFee(fee: bigint): bigint {
    if (this.maxBlobFeeCap && fee > this.maxBlobFeeCap) {
      throw new Error(
        `required maxFeePerBlobGas ${fee} exceeds --blob-fee-cap ${this.maxBlobFeeCap}`,
      )
    }
    return fee
  }

  private async suggestExecFees() {
    const fees = await this.publicClient.estimateFeesPerGas()
    return {
      maxFeePerGas: (fees.maxFeePerGas * 3n) / 2n,
      maxPriorityFeePerGas: (fees.maxPriorityFeePerGas * 3n) / 2n,
    }
  }
}
