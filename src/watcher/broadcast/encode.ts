// Browser-side counterpart to src/broadcaster/encode.ts: takes a user-picked local
// video File and produces the same {init, segments} shape via WebCodecs, using
// mediabunny to drive decode + AV1/Opus re-encode + fragmented-MP4 muxing.
//
// Strategy: mux the whole re-encode to one in-memory buffer (mediabunny's high-level
// Conversion API, fastStart: 'fragmented'), then reuse the broadcaster's box-scanning
// splitFmp4() unchanged to carve out {init, segments} — identical byte-level shape to
// the ffmpeg pipeline regardless of which encoder produced the MP4 boxes. This avoids
// depending on mediabunny's onMoof/onMdat callback timing lining up with our fragment
// boundaries.
//
// Keyframe cadence: mediabunny's Conversion cuts a new fragment on the first key frame
// once the current fragment has run for at least `minimumFragmentDuration`. We force a
// key frame every SEGMENT_DURATION_S seconds (frame-exact for our fixed 24fps output,
// since mediabunny keys frames by `floor(timestamp / keyFrameInterval)`), and set
// minimumFragmentDuration just under that so every key frame cuts a fragment — giving
// exactly one 12s segment per key frame, matching mp4split's expectations.

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny'
import { MAX_PAYLOAD_BYTES, SEGMENT_DURATION_S, TAG_BYTES } from '../../core/constants.ts'
import { splitFmp4 } from '../../broadcaster/mp4split.ts'

export interface EncodeFileOptions {
  width?: number
  height?: number
  fps?: number
  /** Video bitrate ceiling in kbps; retried downward on overshoot. */
  videoKbps?: number
  audioKbps?: number
  onProgress?: (msg: string) => void
}

export interface EncodeFileResult {
  init: Uint8Array
  segments: Uint8Array[]
  mimeCodec: string
  width: number
  height: number
  fps: number
}

const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 720
const DEFAULT_FPS = 24
const DEFAULT_VIDEO_KBPS = 400
const DEFAULT_AUDIO_KBPS = 32
const AUDIO_SAMPLE_RATE = 48_000 // WebCodecs Opus wants a fixed rate; resample to match.
const MAX_ATTEMPTS = 4
// Must be < SEGMENT_DURATION_S so the fragment boundary always lands on our forced
// key frame rather than drifting past it.
const MIN_FRAGMENT_DURATION_S = SEGMENT_DURATION_S - 1

/**
 * Re-encode a local video file (any format WebCodecs/mediabunny can decode) into a
 * blobcast-ready fragmented MP4, split into {init, segments} exactly like
 * src/broadcaster/mp4split.ts produces for the ffmpeg CLI path.
 */
export async function encodeFileToFmp4(
  file: File,
  opts: EncodeFileOptions = {},
): Promise<EncodeFileResult> {
  const width = opts.width ?? DEFAULT_WIDTH
  const height = opts.height ?? DEFAULT_HEIGHT
  const fps = opts.fps ?? DEFAULT_FPS
  const audioKbps = opts.audioKbps ?? DEFAULT_AUDIO_KBPS
  const onProgress = opts.onProgress ?? (() => {})

  let videoKbps = opts.videoKbps ?? DEFAULT_VIDEO_KBPS
  const budget = Math.floor(MAX_PAYLOAD_BYTES * 0.97) // same 97% safety margin as the CLI

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    onProgress(`attempt ${attempt}: decoding "${file.name}"…`)

    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) })
    try {
      const videoTrack = await input.getPrimaryVideoTrack()
      if (!videoTrack) throw new Error(`"${file.name}" has no video track`)
      const hasAudio = (await input.getPrimaryAudioTrack()) !== null

      const bufferTarget = new BufferTarget()
      const output = new Output({
        format: new Mp4OutputFormat({
          fastStart: 'fragmented',
          minimumFragmentDuration: MIN_FRAGMENT_DURATION_S,
        }),
        target: bufferTarget,
      })

      const conversion = await Conversion.init({
        input,
        output,
        video: {
          width,
          height,
          fit: 'contain', // scale-to-fit + letterbox, same intent as ffmpeg's scale+pad
          frameRate: fps,
          codec: 'av1',
          bitrate: videoKbps * 1000,
          keyFrameInterval: SEGMENT_DURATION_S,
        },
        audio: hasAudio
          ? { codec: 'opus', bitrate: audioKbps * 1000, sampleRate: AUDIO_SAMPLE_RATE }
          : { discard: true },
      })

      if (!conversion.isValid) {
        const reasons = conversion.discardedTracks.map((d) => d.reason).join(', ') || 'unknown'
        throw new Error(`mediabunny cannot encode this file (${reasons})`)
      }

      // mediabunny reports progress per-frame; only log on each new 5% step so the
      // watcher's 200-line ring buffer doesn't get flooded and bury the summary lines.
      let lastReportedStep = -1
      conversion.onProgress = (progress) => {
        const step = Math.floor(progress * 20)
        if (step === lastReportedStep) return
        lastReportedStep = step
        onProgress(`attempt ${attempt}: encoding… ${step * 5}%`)
      }
      await conversion.execute()

      // Normalize to the CLI encoder's exact format (no space after the codecs
      // comma) — this string is published on-chain in the manifest, and should be
      // byte-identical regardless of which encoder produced the stream.
      const mimeCodec = (await output.getMimeType()).replace(/,\s+/g, ',')
      if (!bufferTarget.buffer) throw new Error('mediabunny produced no output buffer')
      const fmp4 = new Uint8Array(bufferTarget.buffer)
      const split = splitFmp4(fmp4)
      const worst = Math.max(...split.segments.map((s) => s.length + TAG_BYTES))
      onProgress(
        `attempt ${attempt}: ${split.segments.length} segments, worst ${worst} bytes ` +
          `(budget ${MAX_PAYLOAD_BYTES}) at ${videoKbps}kbps video`,
      )

      if (worst <= budget) {
        return { init: split.init, segments: split.segments, mimeCodec, width, height, fps }
      }

      videoKbps = Math.floor(videoKbps * (budget / worst) * 0.97)
      onProgress(`attempt ${attempt}: over budget — retrying at ${videoKbps}kbps`)
    } finally {
      input.dispose()
    }
  }

  throw new Error(
    `could not fit segments into the 6-blob budget after ${MAX_ATTEMPTS} encode attempts`,
  )
}
