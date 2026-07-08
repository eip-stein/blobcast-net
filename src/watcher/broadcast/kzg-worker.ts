// Web Worker running kzg-wasm's loadKZG() once and answering batched KZG requests
// over postMessage. One request = all of one tx's blobs (up to 6); one response =
// commitment + blob proof + 128 cell proofs per blob, still as kzg-wasm's native
// 0x-hex strings — the main-thread client (./kzg-client.ts) converts to bytes.
//
// Typed without TS's "webworker" lib (the project's tsconfig only loads "dom",
// and dom+webworker together redeclare `self`/`postMessage` incompatibly): the
// `declare const self` below is module-scoped (this file has imports/exports, so
// it's a module, not a global script) and shadows the ambient DOM `self` for this
// file only, with just the shape this worker actually uses.

import { loadKZG } from 'kzg-wasm'

export interface WorkerRequest {
  id: number
  /** 0x-hex blobs, in tx order. */
  blobs: string[]
}

export interface WorkerBlobResult {
  commitment: string
  proof: string
  /** EIP-7594: 128 cell proofs, in cell order. */
  cellProofs: string[]
}

export type WorkerResponse =
  | { id: number; results: WorkerBlobResult[] }
  | { id: number; error: string }

declare const self: {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null
  postMessage: (msg: WorkerResponse) => void
}

// Kicked off immediately at worker boot; every request awaits this once (kzg-wasm's
// WASM init), so the first request pays the load cost and later ones don't.
const kzgReady = loadKZG()

self.onmessage = (ev) => {
  const { id, blobs } = ev.data
  kzgReady
    .then((kzg) => {
      const results: WorkerBlobResult[] = blobs.map((blobHex) => {
        const commitment = kzg.blobToKZGCommitment(blobHex)
        const proof = kzg.computeBlobKZGProof(blobHex, commitment)
        const { proofs: cellProofs } = kzg.computeCellsAndKZGProofs(blobHex)
        return { commitment, proof, cellProofs }
      })
      self.postMessage({ id, results })
    })
    .catch((err: unknown) => {
      self.postMessage({ id, error: (err as Error)?.message ?? String(err) })
    })
}
