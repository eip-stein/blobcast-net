// Minimal KZG interface the blob-tx path needs — implemented by c-kzg (Node)
// and kzg-wasm (browser). Byte-oriented; hex adapters live at the edges.

export interface BlobKzg {
  blobToKzgCommitment(blob: Uint8Array): Uint8Array
  computeBlobKzgProof(blob: Uint8Array, commitment: Uint8Array): Uint8Array
  /** EIP-7594: the 128 cell proofs for one blob, in cell order. */
  computeCellProofs(blob: Uint8Array): Uint8Array[]
}
