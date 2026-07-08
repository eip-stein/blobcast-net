// Schedule view: manifests seen this session (discovery is the CLI-printed URL or
// live pickup from watched blocks — no contract means no onchain index to query).

import type { Manifest } from '../core/manifest.ts'

export interface ScheduleEntry {
  manifest: Manifest
  txHash: string
}

export class ScheduleView {
  private entries = new Map<string, ScheduleEntry>()

  constructor(
    private el: HTMLElement,
    private onWatch: (entry: ScheduleEntry) => void,
    private onSave: (entry: ScheduleEntry) => void,
  ) {}

  add(manifest: Manifest, txHash: string): void {
    if (this.entries.has(manifest.streamId)) return
    this.entries.set(manifest.streamId, { manifest, txHash })
    this.render()
  }

  private render(): void {
    this.el.replaceChildren()
    for (const entry of this.entries.values()) {
      const { manifest } = entry
      const row = document.createElement('div')
      row.className = 'schedule-row'

      const info = document.createElement('div')
      const start = new Date(manifest.scheduledStart * 1000)
      const when = start.getTime() > Date.now() ? `starts ${start.toLocaleString()}` : `started ${start.toLocaleString()}`
      info.textContent = `${manifest.title} — ${when} — ${manifest.width}x${manifest.height}@${manifest.fps} (${manifest.streamId})`

      const watchBtn = document.createElement('button')
      watchBtn.textContent = 'watch'
      watchBtn.addEventListener('click', () => this.onWatch(entry))

      const saveBtn = document.createElement('button')
      saveBtn.textContent = '録画 save'
      saveBtn.title = 'recover the video from chain blobs and download it'
      saveBtn.addEventListener('click', () => this.onSave(entry))

      row.append(watchBtn, saveBtn, info)
      this.el.append(row)
    }
  }
}
