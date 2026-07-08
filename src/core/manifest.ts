// Manifest = the "scheduled broadcast" announcement, published as a blob ahead of
// scheduledStart. Embeds the fMP4 init segment so a watcher can start MSE from the
// manifest alone.

export interface Manifest {
  v: number
  streamId: string
  title: string
  /** Unix seconds. Segment i is sent at scheduledStart + i * segmentDuration. */
  scheduledStart: number
  segmentDuration: number
  /** e.g. video/mp4; codecs="av01.0.05M.08,opus" — checked via MediaSource.isTypeSupported. */
  mimeCodec: string
  width: number
  height: number
  fps: number
  /** ftyp+moov, base64. */
  initSegmentB64: string
}

export function encodeManifest(m: Manifest): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(m))
}

export function decodeManifest(body: Uint8Array): Manifest {
  const m = JSON.parse(new TextDecoder().decode(body))
  for (const key of [
    'v',
    'streamId',
    'title',
    'scheduledStart',
    'segmentDuration',
    'mimeCodec',
    'width',
    'height',
    'fps',
    'initSegmentB64',
  ]) {
    if (!(key in m)) throw new Error(`manifest missing field "${key}"`)
  }
  return m as Manifest
}

// Init segments are ~1-2 KB, so simple chunked atob/btoa is plenty.
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
