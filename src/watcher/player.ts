// MSE playback: strictly seqno-ordered SourceBuffer appends. Out-of-order arrivals
// wait in a map; a gap simply stalls until the missing segment is fetched.

const START_BUFFER_SEGMENTS = 2
const KEEP_BEHIND_S = 60
const TRIM_WHEN_BUFFERED_S = 300

export class Player {
  private ms = new MediaSource()
  private sb?: SourceBuffer
  private ready: Promise<void>
  private pending = new Map<number, Uint8Array>()
  private nextSeq: number | null = null
  private appending = false
  private appendedCount = 0
  private started = false

  constructor(
    private video: HTMLVideoElement,
    private mimeCodec: string,
    private log: (msg: string) => void,
  ) {
    if (!MediaSource.isTypeSupported(mimeCodec)) {
      throw new Error(
        `this browser cannot play ${mimeCodec} via MSE — use Chrome (Safari needs hardware AV1)`,
      )
    }
    this.video.src = URL.createObjectURL(this.ms)
    this.ready = new Promise((resolve) =>
      this.ms.addEventListener('sourceopen', () => resolve(), { once: true }),
    )
    // Chrome pauses (and defers loading for) muted video in hidden/occluded tabs;
    // resume when the tab becomes visible again.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.started && this.video.paused) void this.video.play()
    })
  }

  async init(initSegment: Uint8Array): Promise<void> {
    await this.ready
    this.sb = this.ms.addSourceBuffer(this.mimeCodec)
    this.sb.addEventListener('updateend', () => this.onUpdateEnd())
    this.sb.addEventListener('error', () => this.log('SourceBuffer error (bad segment?)'))
    this.appendRaw(initSegment)
  }

  /** Queue a media segment; appends happen in seqno order starting from the first seen. */
  push(seqno: number, data: Uint8Array): void {
    if (this.nextSeq === null) this.nextSeq = seqno
    if (seqno < this.nextSeq) return // duplicate/old
    this.pending.set(seqno, data)
    this.tryAppend()
  }

  goLive(): void {
    const b = this.video.buffered
    if (b.length) this.video.currentTime = Math.max(b.start(b.length - 1), b.end(b.length - 1) - 15)
    void this.video.play()
  }

  private tryAppend(): void {
    if (!this.sb || this.appending || this.sb.updating) return
    if (this.nextSeq === null) return
    const data = this.pending.get(this.nextSeq)
    if (!data) return
    this.pending.delete(this.nextSeq)
    this.appendRaw(data)
  }

  private appendRaw(data: Uint8Array): void {
    this.appending = true
    try {
      this.sb!.appendBuffer(data as BufferSource)
    } catch (err) {
      if ((err as DOMException).name === 'QuotaExceededError') {
        this.log('MSE quota exceeded — trimming')
        this.trim(true)
        // retry after the remove() completes
        this.sb!.addEventListener('updateend', () => this.appendRaw(data), { once: true })
      } else {
        throw err
      }
    }
  }

  private onUpdateEnd(): void {
    if (!this.appending) return // this updateend belongs to a remove()
    this.appending = false
    this.appendedCount++

    if (this.appendedCount === 1) {
      // init segment appended; media segments may already be queued
      this.tryAppend()
      return
    }
    if (this.nextSeq !== null) this.nextSeq++

    const b = this.video.buffered
    if (!this.started && this.appendedCount >= 1 + START_BUFFER_SEGMENTS && b.length) {
      this.started = true
      this.video.currentTime = b.start(0)
      this.video.muted = true // satisfy autoplay policy; UI has an unmute control
      void this.video.play()
      this.log('playback started (muted — click 🔊 to unmute)')
    }
    this.trim(false)
    this.tryAppend()
  }

  private trim(force: boolean): void {
    const b = this.video.buffered
    if (!this.sb || this.sb.updating || !b.length) return
    const span = b.end(b.length - 1) - b.start(0)
    if (force || span > TRIM_WHEN_BUFFERED_S) {
      const cut = Math.max(b.start(0), this.video.currentTime - KEEP_BEHIND_S)
      if (cut > b.start(0)) this.sb.remove(b.start(0), cut)
    }
  }
}
