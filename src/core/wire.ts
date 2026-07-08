// 18-byte tag: magic(4) | version(1) | kind(1) | streamId(8) | seqno(4), big-endian.
// The same tag appears as tx calldata and as the first 18 bytes of the blob payload,
// so a blob fetched later from an archive (Blobscan) is self-describing without its tx.

import {
  KIND_MANIFEST,
  KIND_SEGMENT,
  MAGIC,
  MAX_PAYLOAD_BYTES,
  TAG_BYTES,
  WIRE_VERSION,
} from './constants.ts'

export interface Tag {
  version: number
  kind: typeof KIND_MANIFEST | typeof KIND_SEGMENT
  /** Random u64 identifying the stream, as 0x-prefixed 16-hex-char string. */
  streamId: string
  seqno: number
}

export function encodeTag(tag: Tag): Uint8Array {
  const out = new Uint8Array(TAG_BYTES)
  const view = new DataView(out.buffer)
  out.set(MAGIC, 0)
  out[4] = tag.version
  out[5] = tag.kind
  view.setBigUint64(6, BigInt(tag.streamId))
  view.setUint32(14, tag.seqno)
  return out
}

/** Returns null when magic/version/kind don't match — callers use this as the tx filter. */
export function decodeTag(bytes: Uint8Array): Tag | null {
  if (bytes.length < TAG_BYTES) return null
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset)
  const version = bytes[4]!
  const kind = bytes[5]!
  if (version !== WIRE_VERSION) return null
  if (kind !== KIND_MANIFEST && kind !== KIND_SEGMENT) return null
  return {
    version,
    kind,
    streamId: '0x' + view.getBigUint64(6).toString(16).padStart(16, '0'),
    seqno: view.getUint32(14),
  }
}

export function encodePayload(tag: Tag, body: Uint8Array): Uint8Array {
  const total = TAG_BYTES + body.length
  if (total > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `payload ${total} bytes exceeds the ${MAX_PAYLOAD_BYTES}-byte 6-blob tx limit ` +
        `(seq ${tag.seqno}); lower the video bitrate`,
    )
  }
  const out = new Uint8Array(total)
  out.set(encodeTag(tag), 0)
  out.set(body, TAG_BYTES)
  return out
}

export function decodePayload(bytes: Uint8Array): { tag: Tag; body: Uint8Array } | null {
  const tag = decodeTag(bytes)
  if (!tag) return null
  return { tag, body: bytes.subarray(TAG_BYTES) }
}

export function randomStreamId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
