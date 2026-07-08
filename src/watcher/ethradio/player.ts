// Sequential <video> src-swap queue — NOT MediaSource/MSE. eth-radio's segments
// are independently-muxed standalone WebM files (ffmpeg `-f segment
// -segment_format webm`, each with a complete EBML header), not designed for
// MSE SourceBuffer continuous-append like blobcast's own fMP4 fragments are
// (see ../player.ts for that — different container, do not reuse its logic).
// eth-radio's own reference frontend does exactly this pattern; replicated here.

import type { ReconstructedSegment } from './reconstruct.ts'
import type { StationSegment } from './station.ts'

export type ReconstructFn = (segment: StationSegment) => Promise<ReconstructedSegment>

/** Revoke object URLs once a segment falls this far behind the current playhead. */
const PRUNE_BEHIND = 2

export class EthRadioPlayer {
  private segments = new Map<number, StationSegment>()
  private objectUrls = new Map<number, string>()
  private reconstructing = new Map<number, Promise<ReconstructedSegment>>()
  private streamId: string | null = null
  private playingSeq: number | null = null
  /** Waiting for this specific not-yet-known sequence to be discovered. */
  private pendingSeq: number | null = null
  /** tuneToLatest() with nothing known yet — play whatever sequence shows up first. */
  private awaitingAny = false
  private stopped = true

  constructor(
    private video: HTMLVideoElement,
    private reconstruct: ReconstructFn,
    private log: (msg: string) => void,
  ) {
    this.video.addEventListener('ended', () => this.onEnded())
    // Chrome pauses (and defers loading for) muted video in hidden/occluded
    // tabs; resume when the tab becomes visible again. Same fix as the old
    // protocol's ../player.ts.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !this.stopped && this.playingSeq !== null && this.video.paused) {
        void this.video.play().catch(() => {})
      }
    })
  }

  /** Called as new logs arrive so playback can pick up continuation automatically. */
  onNewSegment(segment: StationSegment): void {
    if (this.stopped || segment.streamId !== this.streamId) return
    const isNew = !this.segments.has(segment.sequence)
    this.segments.set(segment.sequence, segment)
    if (!isNew) return

    if (this.awaitingAny) {
      this.awaitingAny = false
      void this.playSequence(segment.sequence)
      return
    }
    if (this.pendingSeq !== null && segment.sequence === this.pendingSeq) {
      this.pendingSeq = null
      void this.playSequence(segment.sequence)
      return
    }
    if (this.playingSeq !== null && segment.sequence === this.playingSeq + 1) {
      this.prefetch(segment.sequence) // start reconstructing the upcoming segment early
    }
  }

  async tuneToLatest(streamId: string, knownSegments: StationSegment[]): Promise<void> {
    this.reset(streamId, knownSegments)
    const seqs = [...this.segments.keys()]
    if (!seqs.length) {
      this.awaitingAny = true
      this.log(`tuned to "${streamId}" — no segments discovered yet, waiting…`)
      return
    }
    await this.playSequence(Math.max(...seqs))
  }

  async tuneToSequence(streamId: string, seq: number, knownSegments: StationSegment[]): Promise<void> {
    this.reset(streamId, knownSegments)
    await this.playSequence(seq)
  }

  stop(): void {
    this.stopped = true
    this.streamId = null
    this.playingSeq = null
    this.pendingSeq = null
    this.awaitingAny = false
    this.video.pause()
    this.video.removeAttribute('src')
    this.video.load()
    for (const url of this.objectUrls.values()) URL.revokeObjectURL(url)
    this.objectUrls.clear()
    this.reconstructing.clear()
  }

  private reset(streamId: string, knownSegments: StationSegment[]): void {
    this.stop()
    this.stopped = false
    this.streamId = streamId
    this.video.muted = true // satisfy autoplay policy on the first segment; UI has an unmute control
    this.segments.clear()
    for (const seg of knownSegments) {
      if (seg.streamId === streamId) this.segments.set(seg.sequence, seg)
    }
  }

  private prefetch(seq: number): Promise<ReconstructedSegment> {
    const existing = this.reconstructing.get(seq)
    if (existing) return existing
    const seg = this.segments.get(seq)
    if (!seg) return Promise.reject(new Error(`segment ${seq} unknown`))
    const p = this.reconstruct(seg)
    this.reconstructing.set(seq, p)
    p.catch((err) => this.log(`prefetch seg ${seq} failed: ${(err as Error).message ?? err}`))
    return p
  }

  private async playSequence(seq: number): Promise<void> {
    const seg = this.segments.get(seq)
    if (!seg) {
      this.pendingSeq = seq
      this.log(`waiting for segment ${seq}…`)
      return
    }
    this.playingSeq = seq
    this.log(`loading ${seg.streamId}#${seq}…`)

    let result: ReconstructedSegment
    try {
      result = await this.prefetch(seq)
    } catch (err) {
      this.log(`segment ${seq} failed to reconstruct: ${(err as Error).message ?? err}`)
      return
    }
    if (this.stopped || this.playingSeq !== seq) return // superseded while awaiting

    const url = URL.createObjectURL(new Blob([result.bytes as BlobPart], { type: 'video/webm' }))
    this.objectUrls.set(seq, url)
    // muted is set once per tune-in (see reset()), not on every automatic segment
    // swap — otherwise an unmuted user gets silently re-muted every ~12s.
    this.video.src = url
    try {
      await this.video.play()
    } catch (err) {
      this.log(`play() rejected: ${(err as Error).message ?? err}`)
    }
    this.log(
      `playing ${seg.streamId}#${seq} — ${result.bytes.length} B, ` +
        `sha256 ${result.sha256Match ? 'OK' : 'MISMATCH'}`,
    )
    this.prune(seq)
    this.prefetch(seq + 1).catch(() => {}) // start next segment's reconstruction now, don't wait for 'ended'
  }

  private onEnded(): void {
    if (this.stopped || this.playingSeq === null) return
    void this.playSequence(this.playingSeq + 1)
  }

  private prune(currentSeq: number): void {
    for (const [seq, url] of this.objectUrls) {
      if (seq < currentSeq - PRUNE_BEHIND) {
        URL.revokeObjectURL(url)
        this.objectUrls.delete(seq)
      }
    }
  }
}
