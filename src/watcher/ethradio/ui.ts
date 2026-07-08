// 直播 Live tab: eth-radio tuner. Mirrors ../broadcast/ui.ts's pattern — an
// init...(callbacks) function wired once from main.ts, receiving log/setStatus/
// setScreen/showPane as callbacks rather than importing main.ts (which owns the
// generic TV-shell UI plumbing).

import { createPublicClient, http, type PublicClient } from 'viem'
import {
  BLOBSPACE_REFRESH_MS,
  BLOBSPACE_SLOT_COUNT,
  DEFAULT_CHAIN_ID,
  DEFAULT_STREAM_ID,
  epochsUntilPruned as epochsUntilPrunedAt,
  POLL_INTERVAL_MS,
  STATION_CHAIN_PRESETS,
} from './constants.ts'
import { fetchRecentBlobspace, relativeAge, type BlobspaceSlot } from './blobspace.ts'
import { FEATURED_ETHRADIO_STREAMS } from './featured.ts'
import { EthRadioPlayer } from './player.ts'
import { reconstructSegment } from './reconstruct.ts'
import { StationIndex, type StationSegment, type StationStreamInfo } from './station.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Thrown by ensureConnected() when the selected chain has no Station address —
 * an expected "nothing to watch here" condition, not a failure, so callers show
 * a plain "no signal" state instead of the alarming red error screen. */
class NoStationError extends Error {}

export type ScreenState = 'offline' | 'scheduled' | 'live'

export interface EthRadioCallbacks {
  log: (msg: string) => void
  setStatus: (s: string) => void
  setScreen: (state: ScreenState, text?: string) => void
  showPane: (id: string) => void
}

export interface EthRadioTab {
  /** Tune to whatever streamId is currently in the #streamId input, latest known segment. */
  tuneLatest: () => Promise<void>
  /** Tune to whatever streamId is currently in the #streamId input, from sequence 0. */
  tuneStart: () => Promise<void>
}

/** Wires every control that drives the eth-radio tuner. Call once at startup. */
export function initEthRadioTab(cb: EthRadioCallbacks): EthRadioTab {
  const { log, setStatus, setScreen, showPane } = cb
  const video = $<HTMLVideoElement>('video')

  const networkSel = $<HTMLSelectElement>('network')
  const rpcInput = $<HTMLInputElement>('rpc')
  const beaconInput = $<HTMLInputElement>('beacon')
  const stationInput = $<HTMLInputElement>('station')
  const fromBlockInput = $<HTMLInputElement>('fromBlock')
  const streamIdInput = $<HTMLInputElement>('streamId')
  const powerBtn = $<HTMLButtonElement>('power')
  const startBtn = $<HTMLButtonElement>('tune-start')
  const saveBtn = $<HTMLButtonElement>('save')
  const muteBtn = $<HTMLButtonElement>('mute')
  const quickInput = $<HTMLInputElement>('quick')
  const featuredEl = $('featured')
  const knownStreamsEl = $('known-streams')
  const blobspaceEl = $('blobspace')
  const blobspaceRangeEl = $('blobspace-range')

  if (!streamIdInput.value.trim()) streamIdInput.value = DEFAULT_STREAM_ID

  // Autoplay-on-arrival (see the boot block at the bottom) picks a stream once
  // the initial log scan finishes — which can take a few seconds. If the user
  // has typed their own streamId in the meantime, don't overwrite it.
  let streamIdEdited = false
  streamIdInput.addEventListener('input', () => {
    streamIdEdited = true
  })

  const netSwitchBtns = [...document.querySelectorAll<HTMLButtonElement>('#netswitch button')]

  function applyPreset(chainId: number): void {
    const preset = STATION_CHAIN_PRESETS[chainId]
    if (!preset) return
    rpcInput.value = preset.rpcUrl
    beaconInput.value = preset.beaconUrl
    stationInput.value = preset.stationAddress
    fromBlockInput.value = preset.fromBlock.toString()
  }

  /** Reflect the active chain across both controls (header toggle + Config select). */
  function syncNetworkControls(chainId: number): void {
    networkSel.value = String(chainId)
    for (const b of netSwitchBtns) b.classList.toggle('active', Number(b.dataset.chain) === chainId)
  }

  // Source of truth for the active chain — not networkSel.value, which the
  // select's own change event mutates before the handler runs (so guarding
  // against it would always read as "unchanged").
  let currentChainId = DEFAULT_CHAIN_ID
  applyPreset(DEFAULT_CHAIN_ID)
  syncNetworkControls(DEFAULT_CHAIN_ID)
  // Change handlers are wired below (near the boot block) once connectAndAutoTune
  // exists, so switching network can re-scan and auto-tune the new chain.

  // Two independent cancellation counters: tuneEpoch invalidates an in-flight
  // tune() when a newer one starts; connEpoch invalidates the polling/blobspace
  // background loops when the connection (rpc/station/fromBlock) changes.
  // Kept separate so incrementing one never races the other's session check.
  let tuneEpoch = 0
  let connEpoch = 0
  let client: PublicClient | undefined
  let index: StationIndex | undefined
  let connectedKey: string | undefined
  let tunedStreamId: string | null = null
  let lastReconstructed: { streamId: string; seq: number; bytes: Uint8Array } | undefined
  /** Playback on/off — independent of the discovery connection, which stays
   * running in the background (see startPolling) so new streams keep showing
   * up in 番組表 Schedule even while the TV is switched off. */
  let isOn = false

  function setPowerButton(on: boolean): void {
    isOn = on
    powerBtn.title = on ? 'turn off' : 'tune in — latest segment'
    powerBtn.classList.toggle('is-on', on)
  }

  async function reconstruct(seg: StationSegment) {
    if (!client) throw new Error('not connected')
    const beacon = beaconInput.value.trim()
    const result = await reconstructSegment(client, beacon, seg, log)
    lastReconstructed = { streamId: result.segment.streamId, seq: result.segment.sequence, bytes: result.bytes }
    setScreen('live')
    setStatus(`live — ${result.segment.streamId} seg ${result.segment.sequence}${result.sha256Match ? '' : ' (HASH MISMATCH)'}`)
    return result
  }

  const player = new EthRadioPlayer(video, reconstruct, log)

  video.addEventListener('waiting', () => setStatus('buffering…'))

  // Sound toggle. The player starts every fresh tune-in muted (autoplay policy)
  // and otherwise leaves video.muted alone across automatic segment swaps, so
  // this just reflects/toggles it — 'volumechange' keeps the icon in sync even
  // when the player itself flips the flag on tune-in.
  function syncMuteButton(): void {
    muteBtn.textContent = video.muted ? '🔇' : '🔊'
    muteBtn.title = video.muted ? 'unmute' : 'mute'
  }
  video.addEventListener('volumechange', syncMuteButton)
  syncMuteButton()
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted
    if (!video.muted && video.paused) void video.play().catch(() => {})
  })

  // ── featured / known-streams lists ─────────────────────────────────────────
  function tuneToStreamId(streamId: string): void {
    streamIdInput.value = streamId
    showPane('pane-live')
    void tuneLatest().catch(onError)
  }

  function renderFeatured(): void {
    featuredEl.replaceChildren()
    const forChain = FEATURED_ETHRADIO_STREAMS.filter((f) => f.chainId === currentChainId)
    if (!forChain.length) {
      featuredEl.textContent = `(no featured streams on ${STATION_CHAIN_PRESETS[currentChainId]?.name ?? 'this network'} yet)`
      return
    }
    for (const f of forChain) {
      const row = document.createElement('div')
      row.className = 'schedule-row'
      const btn = document.createElement('button')
      btn.textContent = 'tune in'
      btn.addEventListener('click', () => tuneToStreamId(f.streamId))
      const info = document.createElement('div')
      info.textContent = f.title
      row.append(btn, info)
      featuredEl.append(row)
    }
  }
  renderFeatured()

  // Block timestamps (unix seconds) are a plain execution-block header field —
  // no beacon round-trip needed, unlike the blobspace panel's slot-based dating.
  // Cached by block number since many streams share nearby blocks.
  const blockTimestampCache = new Map<bigint, number>()
  async function getBlockTimestamp(c: PublicClient, blockNumber: bigint): Promise<number | null> {
    const cached = blockTimestampCache.get(blockNumber)
    if (cached !== undefined) return cached
    try {
      const block = await c.getBlock({ blockNumber })
      const ts = Number(block.timestamp) * 1000
      blockTimestampCache.set(blockNumber, ts)
      return ts
    } catch {
      return null
    }
  }

  let renderKnownStreamsEpoch = 0
  async function renderKnownStreams(): Promise<void> {
    if (!index || !client) return
    const myEpoch = ++renderKnownStreamsEpoch
    const c = client
    const streams = index.streams()
    if (!streams.length) {
      knownStreamsEl.textContent = '(no streams discovered in the scanned range yet)'
      return
    }

    // One unique block number per stream-edge (many will coincide/be cached).
    const withTiming = await Promise.all(
      streams.map(async (s) => ({
        stream: s,
        latestTs: await getBlockTimestamp(c, s.latestBlockNumber),
        oldestTs: await getBlockTimestamp(c, s.oldestBlockNumber),
      })),
    )
    if (myEpoch !== renderKnownStreamsEpoch) return // superseded by a newer render

    // Descending by latest-activity block — most recently active first, same
    // "newest first" convention as the blobspace grid. Streams whose latest
    // block timestamp isn't resolvable (RPC hiccup) sort last regardless.
    withTiming.sort((a, b) => {
      if (a.latestTs === null) return 1
      if (b.latestTs === null) return -1
      return b.latestTs - a.latestTs
    })

    knownStreamsEl.replaceChildren()
    for (const { stream: s, latestTs, oldestTs } of withTiming) {
      const row = document.createElement('div')
      row.className = 'schedule-row'
      const btn = document.createElement('button')
      btn.textContent = 'tune in'
      btn.addEventListener('click', () => tuneToStreamId(s.streamId))
      const info = document.createElement('div')
      const age = latestTs === null ? '' : ` — ${relativeAge(latestTs)}`
      info.textContent = `${s.streamId} — ${s.count} segment${s.count === 1 ? '' : 's'}, latest seq ${s.latestSequence}${age}`
      const badge = retentionBadge(oldestTs === null ? null : epochsUntilPrunedAt(oldestTs))
      if (badge) {
        const icon = document.createElement('span')
        icon.textContent = ` ${badge.icon}`
        icon.title = badge.note
        info.append(icon)
      }
      row.append(btn, info)
      knownStreamsEl.append(row)
    }
  }

  /**
   * The most recently active discovered stream, or null if none were found.
   * Ranked by the block of each stream's highest-sequence segment — the same
   * "last active" ordering 番組表 Schedule shows, but resolved from block
   * numbers already in the index rather than block timestamps, so it costs no
   * extra RPC round-trips on the page-load path.
   */
  function mostRecentlyActiveStream(idx: StationIndex): StationStreamInfo | null {
    let best: StationStreamInfo | null = null
    for (const s of idx.streams()) {
      if (!best || s.latestBlockNumber > best.latestBlockNumber) best = s
    }
    return best
  }

  // ── blobspace panel ─────────────────────────────────────────────────────────
  // Slots arrive pre-sorted ascending by slot number (oldest -> newest, see
  // blobspace.ts) so the grid reads left-to-right as a timeline.
  /** Below this many epochs remaining (~1 day), flag the slot as expiring soon. */
  const RETENTION_WARN_EPOCHS = 225

  /** Shared by the blobspace grid and the schedule list — same threshold either way. */
  function retentionBadge(epochsUntilPruned: number | null): { icon: string; note: string } | null {
    if (epochsUntilPruned === null) return null
    if (epochsUntilPruned <= 0) {
      return { icon: '🚫', note: 'outside the beacon retention window — blobs are likely pruned' }
    }
    if (epochsUntilPruned <= RETENTION_WARN_EPOCHS) {
      return { icon: '⏳', note: `unavailable in ~${epochsUntilPruned} epoch${epochsUntilPruned === 1 ? '' : 's'}` }
    }
    return null
  }

  function renderBlobspace(slots: BlobspaceSlot[]): void {
    blobspaceEl.replaceChildren()
    for (const slot of slots) {
      const cell = document.createElement('div')
      cell.className = 'blobspace-slot'
      const age = relativeAge(slot.timestampMs)
      const badge = retentionBadge(slot.epochsUntilPruned)
      cell.title = [
        `slot ${slot.slot}`,
        age,
        badge ? badge.note : null,
        slot.error ? `error: ${slot.error}` : null,
      ]
        .filter(Boolean)
        .join(' — ')
      if (slot.error) cell.classList.add('bs-error')
      else if (!slot.blobs.length) cell.classList.add('bs-empty')
      else {
        for (const b of slot.blobs) {
          const dot = document.createElement('span')
          dot.className = b.ours ? 'bs-blob bs-ours' : 'bs-blob'
          cell.append(dot)
        }
      }
      if (badge) {
        const icon = document.createElement('span')
        icon.className = 'bs-retention-icon'
        icon.textContent = badge.icon
        cell.append(icon)
      }
      blobspaceEl.append(cell)
    }

    // Found by min/max timestamp rather than array position, so this stays
    // correct regardless of which way fetchRecentBlobspace happens to sort.
    const withAge = slots.filter((s) => s.timestampMs !== null)
    if (withAge.length) {
      const newest = withAge.reduce((a, b) => (b.timestampMs! > a.timestampMs! ? b : a))
      const oldest = withAge.reduce((a, b) => (b.timestampMs! < a.timestampMs! ? b : a))
      blobspaceRangeEl.textContent = `${relativeAge(newest.timestampMs)} → ${relativeAge(oldest.timestampMs)}`
    } else {
      blobspaceRangeEl.textContent = ''
    }
  }

  async function refreshBlobspace(): Promise<void> {
    const beacon = beaconInput.value.trim()
    if (!beacon || !index) return
    const ours = tunedStreamId ? index.allVersionedHashesFor(tunedStreamId) : new Set<string>()
    const slots = await fetchRecentBlobspace(beacon, ours, BLOBSPACE_SLOT_COUNT, log)
    renderBlobspace(slots)
  }

  function startBlobspaceLoop(myEpoch: number): void {
    void (async () => {
      while (connEpoch === myEpoch) {
        await refreshBlobspace().catch((err) => log(`blobspace: ${(err as Error).message ?? err}`))
        await sleep(BLOBSPACE_REFRESH_MS)
      }
    })()
  }

  // ── connection + polling ────────────────────────────────────────────────────
  function startPolling(c: PublicClient, stationAddr: string, idx: StationIndex, myEpoch: number): void {
    void (async () => {
      while (connEpoch === myEpoch) {
        await sleep(POLL_INTERVAL_MS)
        if (connEpoch !== myEpoch) return
        try {
          const added = await idx.pollOnce(c, stationAddr)
          if (added.length) {
            void renderKnownStreams().catch((err) => log(`known streams: ${(err as Error).message ?? err}`))
            for (const seg of added) player.onNewSegment(seg)
          }
        } catch (err) {
          log(`poll error: ${(err as Error).message ?? err}`)
        }
      }
    })()
  }

  async function ensureConnected(): Promise<{ client: PublicClient; index: StationIndex }> {
    const rpc = rpcInput.value.trim()
    const stationAddr = stationInput.value.trim()
    const fromBlockStr = fromBlockInput.value.trim() || '0'
    if (!rpc) throw new Error('rpc URL is required (設定 Config)')
    if (!stationAddr) {
      throw new NoStationError(
        'no station address configured for this network — set one in 設定 Config, or switch network to sepolia',
      )
    }
    const key = `${rpc}|${stationAddr}|${fromBlockStr}`
    if (client && index && key === connectedKey) return { client, index }

    connEpoch++
    const myEpoch = connEpoch
    client = createPublicClient({ transport: http(rpc) })
    index = new StationIndex(log)
    connectedKey = key

    setStatus('scanning station logs')
    setScreen('offline', 'SCANNING…')
    const fromBlock = BigInt(fromBlockStr)
    log(`scanning ${stationAddr} from block ${fromBlock}…`)
    await index.bootstrap(client, stationAddr, fromBlock)
    const streams = index.streams()
    const total = streams.reduce((n, s) => n + s.count, 0)
    log(`discovered ${streams.length} stream(s), ${total} segment(s) total`)
    void renderKnownStreams().catch((err) => log(`known streams: ${(err as Error).message ?? err}`))

    startPolling(client, stationAddr, index, myEpoch)
    startBlobspaceLoop(myEpoch)

    return { client, index }
  }

  function networkName(): string {
    return STATION_CHAIN_PRESETS[currentChainId]?.name ?? 'this network'
  }

  /** The selected chain has no Station deployment — expected, not an error. */
  function showNoSignal(): void {
    const name = networkName()
    log(`no eth-radio Station on ${name} — nothing to tune into`)
    setStatus(`no ${name} deployment`)
    setScreen('offline', `NO ${name.toUpperCase()} SIGNAL`)
    setPowerButton(false)
  }

  function onError(err: unknown): void {
    if (err instanceof NoStationError) return showNoSignal()
    log(`error: ${(err as Error).message ?? err}`)
    setStatus('error')
    setScreen('offline', 'BLOBCAST OFFLINE')
    setPowerButton(false)
  }

  async function tuneLatest(): Promise<void> {
    tuneEpoch++
    const mySession = tuneEpoch
    const streamId = streamIdInput.value.trim() || DEFAULT_STREAM_ID
    streamIdInput.value = streamId
    setPowerButton(true)
    setScreen('offline', 'CONNECTING…')
    setStatus('connecting')
    const { index: idx } = await ensureConnected()
    if (tuneEpoch !== mySession) return // superseded
    tunedStreamId = streamId
    setStatus(`tuning ${streamId}`)
    setScreen('scheduled', 'TUNING IN…')
    await player.tuneToLatest(streamId, idx.segmentsFor(streamId))
  }

  async function tuneStart(): Promise<void> {
    tuneEpoch++
    const mySession = tuneEpoch
    const streamId = streamIdInput.value.trim() || DEFAULT_STREAM_ID
    streamIdInput.value = streamId
    setPowerButton(true)
    setScreen('offline', 'CONNECTING…')
    setStatus('connecting')
    const { index: idx } = await ensureConnected()
    if (tuneEpoch !== mySession) return
    tunedStreamId = streamId
    setStatus(`tuning ${streamId} from start`)
    setScreen('scheduled', 'TUNING IN…')
    await player.tuneToSequence(streamId, 0, idx.segmentsFor(streamId))
  }

  /** Stops playback only — the discovery connection (getLogs polling, known-streams
   * list, blobspace panel) keeps running in the background so new streams are
   * still discoverable with the TV switched off. */
  function turnOff(): void {
    tuneEpoch++ // invalidate any in-flight tune so it can't resurrect playback
    player.stop()
    tunedStreamId = null
    setPowerButton(false)
    setStatus('offline')
    setScreen('offline', 'BLOBCAST OFFLINE')
    log('turned off')
  }

  powerBtn.addEventListener('click', () => {
    if (isOn) turnOff()
    else void tuneLatest().catch(onError)
  })
  startBtn.addEventListener('click', () => void tuneStart().catch(onError))

  saveBtn.addEventListener('click', () => {
    if (!lastReconstructed) return log('nothing to save yet — tune in first')
    const blob = new Blob([lastReconstructed.bytes as BlobPart], { type: 'video/webm' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${lastReconstructed.streamId}-seg${lastReconstructed.seq}.webm`
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    log(`downloaded ${lastReconstructed.streamId}#${lastReconstructed.seq} (${lastReconstructed.bytes.length} B, WebM)`)
  })

  quickInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return
    const value = quickInput.value.trim()
    if (!value) return
    tuneToStreamId(value)
  })

  // Connect (getLogs scan + polling), then tune straight into the most recently
  // active discovered stream so arriving on the page — or switching network —
  // plays something rather than parking on the offline bars. The player mutes
  // the first segment (autoplay policy — see EthRadioPlayer.reset); 🔇 unmutes.
  //
  // Bails if the user got ahead of it: a #stream= hash bootstrap or a power/tune
  // click bumps tuneEpoch, isOn flips on, and typing in the stream field sets
  // streamIdEdited — in any of those cases their choice wins and we settle into
  // a plain "ready"/offline state instead.
  function connectAndAutoTune(): void {
    const bootEpoch = tuneEpoch
    ensureConnected()
      .then(({ index: idx }) => {
        if (tuneEpoch !== bootEpoch || isOn) return // user already tuned something
        const latest = !streamIdEdited ? mostRecentlyActiveStream(idx) : null
        if (!latest) {
          setStatus('ready')
          setScreen('offline', 'BLOBCAST OFFLINE')
          return
        }
        log(`auto-tuning most recent stream: ${latest.streamId} (seq ${latest.latestSequence})`)
        streamIdInput.value = latest.streamId
        return tuneLatest()
      })
      .catch((err) => {
        if (tuneEpoch !== bootEpoch || isOn) return // user moved on
        if (err instanceof NoStationError) return showNoSignal()
        log(`auto-connect: ${(err as Error).message ?? err}`)
        setStatus('ready')
        setScreen('offline', 'BLOBCAST OFFLINE')
      })
  }

  // Explicit network switch (header toggle or Config select). Fills the preset
  // fields for the chosen chain, then stops whatever's playing and re-scans +
  // auto-tunes the new chain from scratch — mainnet has no known Station
  // deployment yet, so switching there just surfaces "no station configured"
  // (ensureConnected throws, caught in connectAndAutoTune) rather than playing.
  function selectNetwork(chainId: number): void {
    const preset = STATION_CHAIN_PRESETS[chainId]
    if (!preset || chainId === currentChainId) return
    currentChainId = chainId
    syncNetworkControls(chainId)
    applyPreset(chainId)
    log(`switched network → ${preset.name}`)
    streamIdEdited = false // an explicit switch means "pick the best stream on this chain"
    streamIdInput.value = ''

    // Tear down the previous chain's connection and its background loops, and
    // clear every chain-specific view, so the 番組表 Schedule + blobspace panel
    // filter to the selected network. Without this, a chain with no Station
    // deployment (mainnet today) throws in ensureConnected() before it can
    // reconnect, leaving the old chain's polling loop alive and still writing
    // the previous chain's streams into the discovered list.
    connEpoch++ // stops the old polling + blobspace loops (their myEpoch no longer matches)
    client = undefined
    index = undefined
    connectedKey = undefined
    renderFeatured() // featured list is per-chain now (see FeaturedEthRadioStream.chainId)
    knownStreamsEl.textContent = preset.stationAddress
      ? '(scanning…)'
      : `(no Station contract deployed on ${preset.name} yet)`
    blobspaceEl.textContent = '(tune in to populate)'
    blobspaceRangeEl.textContent = ''

    turnOff() // stops playback + bumps tuneEpoch so any in-flight tune can't resurrect
    connectAndAutoTune()
  }
  for (const b of netSwitchBtns) b.addEventListener('click', () => selectNetwork(Number(b.dataset.chain)))
  networkSel.addEventListener('change', () => selectNetwork(Number(networkSel.value)))

  connectAndAutoTune()

  return { tuneLatest, tuneStart }
}
