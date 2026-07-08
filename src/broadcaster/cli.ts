// blobcast broadcaster CLI.
//
//   blobcast schedule --file clip.mp4 --start 2026-07-08T20:00Z --title "milady stream"
//   blobcast stream   --file clip.mp4 --stream-id 0x… --start <same ISO>
//   blobcast stream   --file clip.mp4 --now            # schedule + stream in one shot
//   blobcast recover  --manifest 0xTXHASH --out out.mp4   # rebuild video from chain
//
// Config precedence: flags > env (BLOBCAST_*) > anvil defaults. A .env in the
// project root is loaded if present (Node 18 has no --env-file).

import { webcrypto } from 'node:crypto'
if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as Crypto

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { parseGwei, type Hex } from 'viem'
import {
  CHAIN_PRESETS,
  KIND_MANIFEST,
  MANIFEST_SEQNO,
  SEGMENT_DURATION_S,
  WIRE_VERSION,
} from '../core/constants.ts'
import { bytesToBase64, encodeManifest, type Manifest } from '../core/manifest.ts'
import { encodePayload, randomStreamId } from '../core/wire.ts'
import { DEFAULT_MIME_CODEC, encodeUnderBudget } from './encode.ts'
import { streamSegments } from './pacer.ts'
import { recoverStream } from './recover.ts'
import { BlobSender } from './sender.ts'

loadDotEnv()

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    file: { type: 'string' },
    title: { type: 'string', default: 'blobcast stream' },
    start: { type: 'string' },
    'stream-id': { type: 'string' },
    now: { type: 'boolean', default: false },
    /** Seconds of lead time before start when using --now. */
    lead: { type: 'string', default: '45' },
    rpc: { type: 'string' },
    key: { type: 'string' },
    'video-kbps': { type: 'string' },
    'blob-fee-cap-gwei': { type: 'string' },
    manifest: { type: 'string' },
    out: { type: 'string' },
  },
})

const command = positionals[0]
const rpcUrl = flags.rpc ?? process.env.BLOBCAST_RPC_URL ?? CHAIN_PRESETS[31337]!.rpcUrl
const privateKey = (flags.key ?? process.env.BLOBCAST_PRIVATE_KEY) as Hex | undefined

async function main() {
  if (command === 'recover') {
    const manifestTx = flags.manifest ?? fail('--manifest <txhash> is required for recover')
    const outPath = flags.out ?? 'recovered.mp4'
    const res = await recoverStream({ rpcUrl, manifestTx, outPath })
    console.log(
      `recovered "${res.manifest.title}": ${res.segments} segments, ` +
        `${res.bytes} bytes -> ${outPath} (fragmented MP4; remux with ` +
        `\`ffmpeg -i ${outPath} -c copy clean.mp4\` if your player is picky)`,
    )
    return
  }
  if (command !== 'schedule' && command !== 'stream') {
    console.error('usage: blobcast <schedule|stream|recover> [options]')
    process.exit(1)
  }
  if (!flags.file) fail('--file is required')
  if (!privateKey) fail('set --key or BLOBCAST_PRIVATE_KEY')
  readFileSync(flags.file) // fail early and clearly if unreadable

  const sender = new BlobSender(rpcUrl, privateKey)
  if (flags['blob-fee-cap-gwei']) {
    sender.maxBlobFeeCap = parseGwei(flags['blob-fee-cap-gwei'] as `${number}`)
  }
  await sender.init()
  console.log(`broadcaster ${sender.address} via ${rpcUrl}`)

  const videoKbps = flags['video-kbps'] ? Number(flags['video-kbps']) : undefined
  const { split, videoKbps: finalKbps } = await encodeUnderBudget(flags.file, { videoKbps })
  console.log(`encoded at ${finalKbps}k: ${split.segments.length} segments of ${SEGMENT_DURATION_S}s`)

  if (command === 'schedule') {
    const scheduledStart = parseStart(flags.start ?? fail('--start is required for schedule'))
    await publishManifest(sender, split.init, scheduledStart, randomStreamId())
    return
  }

  // stream
  let streamId: string
  let scheduledStart: number
  if (flags.now) {
    scheduledStart = Math.floor(Date.now() / 1000) + Number(flags.lead)
    streamId = await publishManifest(sender, split.init, scheduledStart, randomStreamId())
  } else {
    streamId = flags['stream-id'] ?? fail('--stream-id is required (or use --now)')
    scheduledStart = parseStart(flags.start ?? fail('--start is required (or use --now)'))
  }

  const wait = scheduledStart - Date.now() / 1000
  console.log(`streaming ${split.segments.length} segments starting in ${Math.max(0, wait).toFixed(0)}s`)
  await streamSegments({ sender, streamId, segments: split.segments, scheduledStart })
  console.log('stream complete')
}

async function publishManifest(
  sender: BlobSender,
  init: Uint8Array,
  scheduledStart: number,
  streamId: string,
): Promise<string> {
  const manifest: Manifest = {
    v: 1,
    streamId,
    title: flags.title!,
    scheduledStart,
    segmentDuration: SEGMENT_DURATION_S,
    mimeCodec: DEFAULT_MIME_CODEC,
    width: 1280,
    height: 720,
    fps: 24,
    initSegmentB64: bytesToBase64(init),
  }
  const tag = { version: WIRE_VERSION, kind: KIND_MANIFEST, streamId, seqno: MANIFEST_SEQNO } as const
  const res = await sender.sendPayload(tag, encodePayload(tag, encodeManifest(manifest)))
  console.log(`manifest published: streamId ${streamId}, tx ${res.hash}`)
  console.log(
    `watch: http://localhost:5173/#addr=${sender.address}&manifest=${res.hash}` +
      `&rpc=${encodeURIComponent(rpcUrl)}`,
  )
  return streamId
}

/** Accepts ISO-8601 or "+N" (seconds from now). */
function parseStart(value: string): number {
  if (value.startsWith('+')) return Math.floor(Date.now() / 1000) + Number(value.slice(1))
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) fail(`cannot parse --start "${value}" (use ISO-8601 or +seconds)`)
  return Math.floor(ms / 1000)
}

function loadDotEnv() {
  try {
    for (const line of readFileSync('.env', 'utf8').split('\n')) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/)
      if (m && !(m[1]! in process.env)) process.env[m[1]!] = m[2]!
    }
  } catch {
    // no .env — fine
  }
}

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
