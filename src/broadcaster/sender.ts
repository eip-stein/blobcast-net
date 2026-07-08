// Node wiring for the isomorphic BlobSender: c-kzg (native) as the KZG backend.
// c-kzg v4 embeds the official trusted setup. Set BLOBCAST_FORCE_V1=1 to exercise
// the EIP-7594 wrapper against anvil (which otherwise gets the v0 sidecar).

import cKzg from 'c-kzg'
import type { Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { BlobKzg } from '../core/kzg.ts'
import { BlobSender as CoreBlobSender } from '../core/sender.ts'

export type { SendResult } from '../core/sender.ts'

cKzg.loadTrustedSetup(0)

const nodeKzg: BlobKzg = {
  blobToKzgCommitment: cKzg.blobToKzgCommitment,
  computeBlobKzgProof: cKzg.computeBlobKzgProof,
  computeCellProofs: (blob) => {
    const [, proofs] = cKzg.computeCellsAndKzgProofs(blob)
    return proofs
  },
}

export class BlobSender extends CoreBlobSender {
  constructor(rpcUrl: string, privateKey: Hex) {
    super({
      rpcUrl,
      account: privateKeyToAccount(privateKey),
      kzg: nodeKzg,
      wrapper: process.env.BLOBCAST_FORCE_V1 ? 'v1' : 'auto',
    })
  }
}
