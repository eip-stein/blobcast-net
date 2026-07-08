// Splits a fragmented MP4 into the MSE init segment (everything before the first
// media fragment) and per-fragment media segments. MP4 top-level framing is just
// [u32 size][4cc type], so no mp4 library is needed. A fragment is a moof+mdat run;
// styp/sidx/prft boxes directly before a moof belong to that fragment.

interface Box {
  type: string
  start: number
  end: number
}

export interface SplitResult {
  init: Uint8Array
  segments: Uint8Array[]
}

const FRAGMENT_PREFIX_TYPES = new Set(['styp', 'sidx', 'prft'])

export function scanBoxes(data: Uint8Array): Box[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const boxes: Box[] = []
  let pos = 0
  while (pos + 8 <= data.length) {
    let size = view.getUint32(pos)
    const type = String.fromCharCode(data[pos + 4]!, data[pos + 5]!, data[pos + 6]!, data[pos + 7]!)
    if (size === 1) {
      // 64-bit largesize; sizes here are far below 2^53 so Number is exact.
      size = Number(view.getBigUint64(pos + 8))
    } else if (size === 0) {
      size = data.length - pos // box extends to EOF
    }
    if (size < 8 || pos + size > data.length) {
      throw new Error(`malformed mp4: box "${type}" size ${size} at offset ${pos}`)
    }
    boxes.push({ type, start: pos, end: pos + size })
    pos += size
  }
  if (pos !== data.length) throw new Error(`malformed mp4: ${data.length - pos} trailing bytes`)
  return boxes
}

export function splitFmp4(data: Uint8Array): SplitResult {
  const boxes = scanBoxes(data)

  // A segment boundary sits at each moof, pulled back over its styp/sidx/prft run.
  const boundaries: number[] = []
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i]!.type !== 'moof') continue
    let first = i
    while (first > 0 && FRAGMENT_PREFIX_TYPES.has(boxes[first - 1]!.type)) first--
    const start = boxes[first]!.start
    if (boundaries[boundaries.length - 1] !== start) boundaries.push(start)
  }
  if (boundaries.length === 0) {
    throw new Error('no moof boxes found — input is not a fragmented MP4')
  }

  const segments = boundaries.map((start, i) =>
    data.subarray(start, boundaries[i + 1] ?? data.length),
  )
  return { init: data.subarray(0, boundaries[0]!), segments }
}
