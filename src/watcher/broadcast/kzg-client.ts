// Main-thread BlobKzg implementation backed by the kzg-worker.ts Web Worker.
//
// Why this isn't just "await postMessage" per call: both viem's blob-sidecar path
// (blobsToCommitments/blobsToProofs, see node_modules/viem/.../utils/blob/*.js —
// `Uint8Array.from(kzg.blobToKzgCommitment(blob))`) and core/blobtx.ts's v1 wrapper
// path call BlobKzg methods SYNCHRONOUSLY, with no await. A Promise-returning
// method would break both at runtime (and wouldn't satisfy the BlobKzg type).
//
// So this client precomputes instead: call `await prepare(blobs)` once per tx (one
// batched worker round-trip for every blob BlobSender is about to send), which
// populates a cache; the BlobKzg methods themselves are then synchronous cache
// reads. Callers must derive `blobs` the same way BlobSender.sendPayload does
// internally (`toBlobs({ data: bytesToHex(payload) })` — deterministic, so calling
// it twice on the same payload yields identical blobs) and call prepare() before
// sendPayload().

import { bytesToHex, hexToBytes, type Hex } from 'viem'
import type { BlobKzg } from '../../core/kzg.ts'
import type { WorkerBlobResult, WorkerRequest, WorkerResponse } from './kzg-worker.ts'

interface CacheEntry {
  commitment: Uint8Array
  proof: Uint8Array
  cellProofs: Uint8Array[]
}

export class KzgWorkerClient implements BlobKzg {
  private readonly worker: Worker
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (r: WorkerBlobResult[]) => void; reject: (e: unknown) => void }
  >()
  private readonly cache = new Map<string, CacheEntry>()

  constructor() {
    this.worker = new Worker(new URL('./kzg-worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if ('error' in msg) p.reject(new Error(`kzg worker: ${msg.error}`))
      else p.resolve(msg.results)
    }
    this.worker.onerror = (ev: ErrorEvent) => {
      const err = new Error(`kzg worker crashed: ${ev.message}`)
      for (const p of this.pending.values()) p.reject(err)
      this.pending.clear()
    }
  }

  /** One round-trip: compute + cache commitment/proof/cell-proofs for every blob of one tx. */
  async prepare(blobs: Uint8Array[]): Promise<void> {
    const hexBlobs = blobs.map((b) => bytesToHex(b))
    const id = this.nextId++
    const resultPromise = new Promise<WorkerBlobResult[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    const req: WorkerRequest = { id, blobs: hexBlobs }
    this.worker.postMessage(req)
    const results = await resultPromise
    if (results.length !== blobs.length) {
      throw new Error(`kzg worker returned ${results.length} results for ${blobs.length} blobs`)
    }
    for (let i = 0; i < blobs.length; i++) {
      const r = results[i]!
      this.cache.set(hexBlobs[i]!, {
        commitment: hexToBytes(r.commitment as Hex),
        proof: hexToBytes(r.proof as Hex),
        cellProofs: r.cellProofs.map((c) => hexToBytes(c as Hex)),
      })
    }
  }

  blobToKzgCommitment(blob: Uint8Array): Uint8Array {
    return this.entry(blob).commitment
  }

  computeBlobKzgProof(blob: Uint8Array, _commitment: Uint8Array): Uint8Array {
    return this.entry(blob).proof
  }

  computeCellProofs(blob: Uint8Array): Uint8Array[] {
    return this.entry(blob).cellProofs
  }

  /** Frees the worker. Call once the sender is done with this client. */
  terminate(): void {
    this.worker.terminate()
  }

  private entry(blob: Uint8Array): CacheEntry {
    const hit = this.cache.get(bytesToHex(blob))
    if (!hit) {
      throw new Error(
        'KzgWorkerClient: blob not prepared — call await prepare(blobs) with the exact ' +
          'blobs BlobSender will send before calling sendPayload()',
      )
    }
    return hit
  }
}
