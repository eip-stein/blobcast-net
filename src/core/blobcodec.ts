// Exact inverse of viem's toBlobs encoding.
//
// viem's own fromBlobs mis-detects the terminator on multi-blob payloads: it flags
// a 0x80 byte as terminator when no later 0x80 exists in the *current* blob, without
// looking ahead into the next blob — so any payload whose data contains 0x80 near a
// blob boundary (video certainly does) gets truncated. Encoding recap: each 32-byte
// field element is 0x00 prefix + 31 data bytes; after the data comes a single 0x80
// terminator; everything after that is zero padding to the end of the last blob.
// So decoding from the END is unambiguous: strip prefixes, skip trailing zeros,
// require 0x80, drop it.

const BYTES_PER_BLOB = 131072

export function payloadFromBlobs(blobs: (string | Uint8Array)[]): Uint8Array {
  const data = new Uint8Array(blobs.length * 4096 * 31)
  let n = 0
  for (const raw of blobs) {
    const blob = typeof raw === 'string' ? hexToBytes(raw) : raw
    if (blob.length !== BYTES_PER_BLOB) {
      throw new Error(`expected ${BYTES_PER_BLOB}-byte blob, got ${blob.length}`)
    }
    for (let i = 0; i < BYTES_PER_BLOB; i += 32) {
      data.set(blob.subarray(i + 1, i + 32), n)
      n += 31
    }
  }
  let end = n
  while (end > 0 && data[end - 1] === 0) end--
  if (end === 0 || data[end - 1] !== 0x80) {
    throw new Error('blob payload has no 0x80 terminator — wrong blobs or wrong order?')
  }
  return data.subarray(0, end - 1)
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16)
  return out
}
