// Isomorphic EIP-4844 blob-tx builder producing the post-Fusaka (EIP-7594)
// network wrapper: 0x03 || rlp([tx_payload_body, 1, blobs, commitments,
// cell_proofs]) with 128 cell proofs per blob. viem cannot emit this wrapper yet
// (PR #4022 open), so we sign the canonical tx and assemble the wrapper here.
// Used by the Node CLI (c-kzg) and the in-browser broadcaster (kzg-wasm).

import {
  bytesToHex,
  commitmentsToVersionedHashes,
  concatHex,
  fromRlp,
  hexToBytes,
  toRlp,
  type Hex,
} from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import type { BlobKzg } from './kzg.ts'

export interface BlobTxParams {
  account: PrivateKeyAccount
  chainId: number
  nonce: number
  to: Hex
  data: Hex
  blobs: readonly Hex[]
  gas: bigint
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  maxFeePerBlobGas: bigint
}

export interface BuiltBlobTx {
  /** Raw tx with the v1 (cell-proof) network wrapper, ready for eth_sendRawTransaction. */
  raw: Hex
  blobVersionedHashes: Hex[]
}

export async function buildBlobTxV1(kzg: BlobKzg, params: BlobTxParams): Promise<BuiltBlobTx> {
  const blobBytes = params.blobs.map((b) => hexToBytes(b))
  const commitments = blobBytes.map((b) => bytesToHex(kzg.blobToKzgCommitment(b)))
  const blobVersionedHashes = [...commitmentsToVersionedHashes({ commitments })]

  const signed = await params.account.signTransaction({
    type: 'eip4844',
    chainId: params.chainId,
    nonce: params.nonce,
    to: params.to,
    value: 0n,
    data: params.data,
    gas: params.gas,
    maxFeePerGas: params.maxFeePerGas,
    maxPriorityFeePerGas: params.maxPriorityFeePerGas,
    maxFeePerBlobGas: params.maxFeePerBlobGas,
    blobVersionedHashes,
  })

  // signed = 0x03 || rlp(tx_payload_body); rewrap per EIP-7594.
  const txPayloadBody = fromRlp(`0x${signed.slice(4)}` as Hex)
  const cellProofs: Hex[] = []
  for (const blob of blobBytes) {
    for (const proof of kzg.computeCellProofs(blob)) cellProofs.push(bytesToHex(proof))
  }
  const raw = concatHex([
    '0x03',
    toRlp([txPayloadBody, '0x01', params.blobs as Hex[], commitments, cellProofs]),
  ])
  return { raw, blobVersionedHashes }
}
