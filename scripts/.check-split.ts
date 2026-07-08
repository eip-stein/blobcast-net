import { encodeUnderBudget } from '../src/broadcaster/encode.ts'
import { TAG_BYTES, USABLE_BYTES_PER_BLOB } from '../src/core/constants.ts'

async function main() {
  const { fmp4, split, videoKbps } = await encodeUnderBudget('samples/test.mp4')
  console.log(`final: maxrate ${videoKbps}k, fmp4 ${fmp4.length} B, init ${split.init.length} B, ${split.segments.length} segments`)
  split.segments.forEach((s, i) => {
    const blobs = Math.ceil((s.length + TAG_BYTES) / USABLE_BYTES_PER_BLOB)
    console.log(`seg ${i}: ${s.length} bytes -> ${blobs} blobs`)
  })
  console.log('SPLIT OK')
}
main().catch((e) => { console.error(e); process.exit(1) })
