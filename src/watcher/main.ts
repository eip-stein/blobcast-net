// blobcast watcher — now an alternative, 100%-client-side frontend for
// eth-radio / Radio Free Ethereum (github.com/bonklek/eth-radio)'s on-chain
// Station protocol. All protocol logic lives in ./ethradio/*; this file is
// just the generic TV-shell UI plumbing (tabs, screen/status/log helpers) plus
// wiring for the 直播 Live tuner and the (disabled) 配信 Broadcast tab.
//
// blobcast's OWN retired protocol (chain.ts/blobs.ts/player.ts/schedule.ts/
// recover.ts/featured.ts) is no longer used by the main watch path but left in
// place untouched, per this migration's scope.

import { initBroadcastTab } from './broadcast/ui.ts'
import { initEthRadioTab } from './ethradio/ui.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const logEl = $<HTMLPreElement>('log')
const statusEl = $<HTMLSpanElement>('status')

// ── tabs ────────────────────────────────────────────────────────────────────
for (const btn of document.querySelectorAll<HTMLButtonElement>('nav button')) {
  btn.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((b) => b.classList.remove('active'))
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'))
    btn.classList.add('active')
    $(btn.dataset.pane!).classList.add('active')
  })
}
function showPane(id: string) {
  document.querySelector<HTMLButtonElement>(`nav button[data-pane="${id}"]`)?.click()
}

// ── TV screen state ─────────────────────────────────────────────────────────
type Screen = 'offline' | 'scheduled' | 'live'
function setScreen(state: Screen, text?: string) {
  $('offline').classList.toggle('hidden', state === 'live')
  $('led').classList.toggle('on', state === 'live')
  if (state !== 'live') $('offline-text').textContent = text ?? 'BLOBCAST OFFLINE'
}

function log(msg: string) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`
  logEl.textContent = (logEl.textContent + '\n' + line).split('\n').slice(-200).join('\n')
  logEl.scrollTop = logEl.scrollHeight
}
function setStatus(s: string) {
  statusEl.textContent = s
}

setScreen('offline')

// Idle-screen receiver clock: the offline overlay (index.html #offline) mimics
// the eth-radio receiver frame; its TIME cell ticks a live UTC clock so the
// "standby" screen reads as a powered-on tuner rather than a frozen mockup.
const clockEl = document.getElementById('rfe-clock')
if (clockEl) {
  const tick = () => {
    const d = new Date()
    const p = (n: number) => String(n).padStart(2, '0')
    clockEl.textContent = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`
  }
  tick()
  setInterval(tick, 1000)
}

// ── 配信 Broadcast tab: kept present-but-disabled (see index.html's
// .pane-disabled / `disabled` attributes) — all its buttons carry `disabled`
// so none of this ever fires, but it's wired anyway so nothing throws if the
// pane is ever re-enabled.
initBroadcastTab({
  log,
  onWatchUrl: (url) => {
    $('bc-watch-url').textContent = `watch: ${url}`
  },
})

// ── 直播 Live tab: eth-radio tuner ───────────────────────────────────────────
const ethradio = initEthRadioTab({ log, setStatus, setScreen, showPane })

// Quick bootstrap via URL hash: #stream=<id>&rpc=...&beacon=...&station=...
const params = new URLSearchParams(location.hash.slice(1))
if (params.get('rpc')) $<HTMLInputElement>('rpc').value = params.get('rpc')!
if (params.get('beacon')) $<HTMLInputElement>('beacon').value = params.get('beacon')!
if (params.get('station')) $<HTMLInputElement>('station').value = params.get('station')!
if (params.get('stream')) {
  $<HTMLInputElement>('streamId').value = params.get('stream')!
  void ethradio.tuneLatest().catch((err) => log(`error: ${(err as Error).message ?? err}`))
}

log('scanning for streams — the most recent one starts automatically (muted; 🔇 to unmute)')
