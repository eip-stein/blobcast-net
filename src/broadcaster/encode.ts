// ffmpeg wrapper: re-encode any input to 720p24 AV1 (SVT-AV1) + Opus in a
// fragmented MP4 whose fragments align exactly to SEGMENT_DURATION_S boundaries
// (keyframes pinned, scene-cut keyframes disabled), sized for the 6-blob tx budget.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PAYLOAD_BYTES, SEGMENT_DURATION_S, TAG_BYTES } from '../core/constants.ts'
import { splitFmp4, type SplitResult } from './mp4split.ts'

export interface EncodeOptions {
  width?: number
  height?: number
  fps?: number
  /** Video bitrate ceiling in kbps. 400k + 32k Opus fits the ~508 kbps 6-blob budget. */
  videoKbps?: number
  audioKbps?: number
  /** SVT-AV1 CRF (capped-CRF mode: quality-driven under the videoKbps ceiling). */
  crf?: number
}

export const DEFAULT_MIME_CODEC = 'video/mp4; codecs="av01.0.05M.08,opus"'

/**
 * Encode input to a blobcast-ready fMP4 and return its bytes.
 * Output is cached in tmpdir keyed by input path + options + file mtime,
 * so schedule followed by stream doesn't encode twice.
 */
export async function encodeToFmp4(
  inputPath: string,
  opts: EncodeOptions = {},
): Promise<Uint8Array> {
  const { width = 1280, height = 720, fps = 24, videoKbps = 400, audioKbps = 32, crf = 38 } = opts
  const gop = fps * SEGMENT_DURATION_S

  const cacheDir = join(tmpdir(), 'blobcast')
  mkdirSync(cacheDir, { recursive: true })
  const key = createHash('sha256')
    .update(JSON.stringify([inputPath, statMtime(inputPath), width, height, fps, videoKbps, audioKbps, crf]))
    .digest('hex')
    .slice(0, 16)
  const outPath = join(cacheDir, `${key}.fmp4.mp4`)
  if (existsSync(outPath)) {
    console.log(`using cached encode ${outPath}`)
    return readFileSync(outPath)
  }

  const args = [
    '-y',
    '-i', inputPath,
    '-vf',
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
      `pad=${width}:${height}:-1:-1,fps=${fps}`,
    // Capped CRF: SVT-AV1 only honors -maxrate in CRF mode (not with -b:v), and a
    // hard local rate cap is exactly what the per-segment blob budget needs anyway.
    '-c:v', 'libsvtav1',
    '-preset', '8',
    '-crf', String(crf),
    '-maxrate', `${videoKbps}k`,
    '-bufsize', `${videoKbps * 2}k`,
    '-g', String(gop),
    '-svtav1-params', `keyint=${gop}:scd=0`,
    '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_DURATION_S})`,
    '-c:a', 'libopus',
    '-b:a', `${audioKbps}k`,
    '-ac', '2',
    '-f', 'mp4',
    '-movflags', 'empty_moov+frag_keyframe+default_base_moof',
    outPath,
  ]

  console.log(`encoding ${inputPath} -> ${outPath}`)
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', ['-loglevel', 'warning', '-stats', ...args], {
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    ff.on('error', reject)
    ff.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with code ${code}`)),
    )
  })
  return readFileSync(outPath)
}

/**
 * Encode, then verify every fragment fits the 6-blob tx budget; SVT-AV1's max-rate
 * compliance over 12 s windows is loose, so on overshoot re-encode with the ceiling
 * scaled down by the observed overshoot until everything fits.
 */
export async function encodeUnderBudget(
  inputPath: string,
  opts: EncodeOptions = {},
): Promise<{ fmp4: Uint8Array; split: SplitResult; videoKbps: number }> {
  let videoKbps = opts.videoKbps ?? 400
  const target = Math.floor(MAX_PAYLOAD_BYTES * 0.97) // small safety margin

  for (let attempt = 1; attempt <= 4; attempt++) {
    const fmp4 = await encodeToFmp4(inputPath, { ...opts, videoKbps })
    const split = splitFmp4(fmp4)
    const worst = Math.max(...split.segments.map((s) => s.length + TAG_BYTES))
    console.log(
      `attempt ${attempt}: ${split.segments.length} segments, worst ${worst} bytes ` +
        `(budget ${MAX_PAYLOAD_BYTES}) at maxrate ${videoKbps}k`,
    )
    if (worst <= target) return { fmp4, split, videoKbps }
    videoKbps = Math.floor(videoKbps * (target / worst) * 0.97)
    console.log(`over budget — retrying at maxrate ${videoKbps}k`)
  }
  throw new Error('could not fit segments into the 6-blob budget after 4 encode attempts')
}

function statMtime(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}
