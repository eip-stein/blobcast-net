// blobcast watcher: follow a broadcaster address, fetch blob segments, play via MSE.

import { createGnsClient, isGwei, normalizeName, SEPOLIA_RPCS } from '@donnoh/gns-utils'
import { KIND_MANIFEST } from '../core/constants.ts'
import { base64ToBytes, decodeManifest, type Manifest } from '../core/manifest.ts'
import { fetchPayload } from './blobs.ts'
import { encodeFileToFmp4 } from './broadcast/encode.ts'
import { runBrowserEchoTest } from './broadcast/echo-test.ts'
import { initBroadcastTab } from './broadcast/ui.ts'
import {
  connect,
  findBlockAtTime,
  hexToBytes,
  taggedTxsInBlock,
  type TaggedTx,
  type WatchCtx,
} from './chain.ts'
import { FEATURED_STREAMS } from './featured.ts'
import { Player } from './player.ts'
import { downloadVideo, recoverStream } from './recover.ts'
import { ScheduleView } from './schedule.ts'
import { decodeTag } from '../core/wire.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const video = $<HTMLVideoElement>('video')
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

// ── config prefill ──────────────────────────────────────────────────────────
// Local dev defaults to anvil; a deployed copy (IPFS/gwei gateway) defaults to
// public Sepolia endpoints so the config works without touching anything.
const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname)
const params = new URLSearchParams(location.hash.slice(1))
$<HTMLInputElement>('rpc').value =
  params.get('rpc') ?? (isLocal ? 'http://127.0.0.1:8545' : 'https://ethereum-sepolia-rpc.publicnode.com')
$<HTMLInputElement>('beacon').value = params.get('beacon') ?? ''
$<HTMLInputElement>('addr').value = params.get('addr') ?? ''
$<HTMLInputElement>('manifest').value = params.get('manifest') ?? ''

let session = 0
let livePlayer: Player | undefined

const scheduleView = new ScheduleView(
  $('schedule'),
  (entry) => {
    showPane('pane-live')
    void startStream(currentCtx!, entry.manifest, ++session).catch(onError)
  },
  (entry) => void saveStream(entry.manifest).catch(onError),
)
let currentCtx: WatchCtx | undefined
let currentManifest: Manifest | undefined

$('watch').addEventListener('click', () => void watch().catch(onError))
$('power').addEventListener('click', () => void watch().catch(onError))
$('golive').addEventListener('click', () => livePlayer?.goLive())
$('save').addEventListener('click', () => {
  if (!currentManifest) return log('nothing to save — watch a stream first')
  void saveStream(currentManifest).catch(onError)
})

// ── dev tool: encode a local file in-browser (WebCodecs) and preview via MSE ─
// Proves src/watcher/broadcast/encode.ts produces genuinely MSE-playable output by
// feeding it straight into the same Player class used for live/recovered streams.
$('dev-encode').addEventListener('click', () => void devEncodePreview().catch(onError))

async function devEncodePreview(): Promise<void> {
  const file = $<HTMLInputElement>('dev-file').files?.[0]
  if (!file) return log('dev encode: pick a file first')

  const mySession = ++session // supersede any running watch()/follow loop
  showPane('pane-live')
  setScreen('offline', 'ENCODING…')
  setStatus('encoding (dev)')
  log(`dev encode: "${file.name}" (${(file.size / 1e6).toFixed(1)} MB)`)

  const result = await encodeFileToFmp4(file, { onProgress: log })
  if (session !== mySession) return // superseded while encoding

  log(
    `dev encode complete: ${result.segments.length} segments, ` +
      `${result.width}x${result.height}@${result.fps}fps, ${result.mimeCodec}`,
  )
  currentManifest = undefined
  const player = new Player(video, result.mimeCodec, log)
  livePlayer = player
  await player.init(result.init)
  setScreen('live')
  setStatus('live (dev preview)')
  result.segments.forEach((seg, i) => player.push(i, seg))
}

// ── dev tool: browser blob echo test (anvil) ─────────────────────────────────
// Proves the KZG worker + isomorphic BlobSender + wire format work end-to-end from
// the browser: sends one blob tx from a throwaway session key, fetches it back the
// same way the watcher reads live segments, and byte-compares. See
// src/watcher/broadcast/echo-test.ts.
$('echo-test').addEventListener('click', () => {
  const rpc = $<HTMLInputElement>('rpc').value.trim() || 'http://127.0.0.1:8545'
  void runBrowserEchoTest(rpc, log)
})

// ── GNS (.gwei) name resolution ─────────────────────────────────────────────
// The GNS registry lives at the same contract on mainnet and Sepolia; names are
// canonically on mainnet, so try there first and fall back to Sepolia (test names).
const gnsMainnet = createGnsClient()
const gnsSepolia = createGnsClient({ rpc: SEPOLIA_RPCS })

async function resolveBroadcaster(input: string): Promise<string> {
  if (/^0x[0-9a-fA-F]{40}$/.test(input)) return input
  const name = normalizeName(input)
  setStatus(`resolving ${name}`)
  const addr = (await gnsMainnet.resolve(name)) ?? (await gnsSepolia.resolve(name))
  if (!addr) throw new Error(`GNS cannot resolve "${name}" — not registered?`)
  log(`${name} → ${addr}`)
  return addr
}

function showGweiName(addr: string): void {
  void (async () => {
    const name = (await gnsMainnet.reverseResolve(addr)) ?? (await gnsSepolia.reverseResolve(addr))
    if (name) log(`broadcaster ${addr.slice(0, 8)}… is ${name}`)
  })().catch(() => {})
}

let saving = false
async function saveStream(manifest: Manifest): Promise<void> {
  if (!currentCtx) throw new Error('not connected')
  if (saving) return log('a save is already running')
  saving = true
  try {
    const data = await recoverStream(currentCtx, manifest, log)
    downloadVideo(data, manifest.title)
    log('download started — fragmented MP4, plays in Chrome/mpv as-is')
  } finally {
    saving = false
  }
}

// Quick bar: accepts a full watch URL, a manifest tx hash, or a broadcaster address.
$<HTMLInputElement>('quick').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return
  const value = $<HTMLInputElement>('quick').value.trim()
  if (!value) return
  const hashIdx = value.indexOf('#')
  if (hashIdx >= 0) {
    const p = new URLSearchParams(value.slice(hashIdx + 1))
    for (const key of ['rpc', 'beacon', 'addr', 'manifest']) {
      if (p.get(key)) $<HTMLInputElement>(key).value = p.get(key)!
    }
  } else if (/^0x[0-9a-fA-F]{64}$/.test(value)) {
    $<HTMLInputElement>('manifest').value = value
  } else if (/^0x[0-9a-fA-F]{40}$/.test(value) || isGwei(normalizeName(value))) {
    $<HTMLInputElement>('addr').value = value
    $<HTMLInputElement>('manifest').value = ''
  } else {
    log(`quick bar: cannot parse "${value.slice(0, 40)}"`)
    return
  }
  void watch().catch(onError)
})

function onError(err: unknown) {
  log(`error: ${(err as Error).message ?? err}`)
  setStatus('error')
  setScreen('offline', 'BLOBCAST OFFLINE')
}

function log(msg: string) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`
  logEl.textContent = (logEl.textContent + '\n' + line).split('\n').slice(-200).join('\n')
  logEl.scrollTop = logEl.scrollHeight
}
function setStatus(s: string) {
  statusEl.textContent = s
}

async function watch(): Promise<void> {
  const mySession = ++session
  const rpc = $<HTMLInputElement>('rpc').value.trim()
  const addrInput = $<HTMLInputElement>('addr').value.trim()
  const beacon = $<HTMLInputElement>('beacon').value.trim() || undefined
  const manifestTx = $<HTMLInputElement>('manifest').value.trim()
  if (!addrInput) {
    showPane('pane-config')
    throw new Error('broadcaster address or .gwei name is required')
  }

  setScreen('offline', 'CONNECTING…')
  const addr = await resolveBroadcaster(addrInput)
  setStatus('connecting')
  const ctx = await connect(rpc, addr, beacon)
  currentCtx = ctx
  log(`connected to chain ${ctx.chainId}, beacon ${ctx.beaconUrl}`)
  showGweiName(addr)

  if (manifestTx) {
    const manifest = await loadManifestFromTx(ctx, manifestTx)
    scheduleView.add(manifest, manifestTx)
    await startStream(ctx, manifest, mySession)
  } else {
    setStatus('scanning for manifests')
    setScreen('offline', 'SCANNING FOR BROADCASTS…')
    log('no manifest tx given — watching new blocks for scheduled broadcasts')
    const head = await ctx.client.getBlockNumber()
    await followBlocks(ctx, head, mySession, async (tx) => {
      if (tx.tag.kind !== KIND_MANIFEST) return
      const { body } = await fetchPayload(ctx, tx)
      const manifest = decodeManifest(body)
      scheduleView.add(manifest, tx.txHash)
      log(`manifest found: "${manifest.title}" (${manifest.streamId})`)
    })
  }
}

async function loadManifestFromTx(ctx: WatchCtx, txHash: string): Promise<Manifest> {
  const tx = await ctx.client.getTransaction({ hash: txHash as `0x${string}` })
  const tag = decodeTag(hexToBytes(tx.input))
  if (!tag || tag.kind !== KIND_MANIFEST) throw new Error('tx is not a blobcast manifest')
  const tagged: TaggedTx = {
    tag,
    txHash,
    versionedHashes: (tx.blobVersionedHashes ?? []) as string[],
    blockNumber: tx.blockNumber!,
  }
  const { body } = await fetchPayload(ctx, tagged)
  return decodeManifest(body)
}

async function startStream(ctx: WatchCtx, manifest: Manifest, mySession: number): Promise<void> {
  log(`watching "${manifest.title}" — ${manifest.mimeCodec}`)
  currentManifest = manifest
  const player = new Player(video, manifest.mimeCodec, log)
  livePlayer = player
  await player.init(base64ToBytes(manifest.initSegmentB64))

  const now = Date.now() / 1000
  let from: bigint
  if (manifest.scheduledStart > now) {
    const at = new Date(manifest.scheduledStart * 1000).toLocaleTimeString()
    setStatus(`scheduled ${at}`)
    setScreen('scheduled', `SCHEDULED ${at}`)
    from = await ctx.client.getBlockNumber()
  } else {
    setStatus('catching up')
    setScreen('scheduled', 'TUNING IN…')
    // Slightly before start so we cannot miss segment 0.
    from = await findBlockAtTime(ctx.client, manifest.scheduledStart - 5)
    log(`catching up from block ${from}`)
  }

  await followBlocks(ctx, from, mySession, async (tx) => {
    if (tx.tag.kind === KIND_MANIFEST) {
      const { body } = await fetchPayload(ctx, tx)
      scheduleView.add(decodeManifest(body), tx.txHash)
      return
    }
    if (tx.tag.streamId !== manifest.streamId) return
    const { body } = await fetchPayload(ctx, tx)
    player.push(tx.tag.seqno, body)
    setScreen('live')
    setStatus(`live — seg ${tx.tag.seqno}`)
    log(`seg ${tx.tag.seqno}: ${body.length} B from ${tx.versionedHashes.length} blobs (block ${tx.blockNumber})`)
  })
}

/**
 * Uniform catch-up + live follower: walks blocks sequentially from `from`,
 * polling at the head. Per-tx handling gets retries (blobs can lag a provider
 * by a moment); ordering guarantees come from the Player's seqno queue.
 */
async function followBlocks(
  ctx: WatchCtx,
  from: bigint,
  mySession: number,
  onTx: (tx: TaggedTx) => Promise<void>,
): Promise<void> {
  const seen = new Set<string>()
  let n = from
  while (session === mySession) {
    const head = await ctx.client.getBlockNumber({ cacheTime: 4000 })
    if (n > head) {
      await sleep(4000)
      continue
    }
    const block = await ctx.client.getBlock({ blockNumber: n, includeTransactions: true })
    for (const tx of taggedTxsInBlock(ctx, block)) {
      if (seen.has(tx.txHash)) continue
      seen.add(tx.txHash)
      void withRetries(() => onTx(tx), 5, 3000).catch((err) =>
        log(`tx ${tx.txHash.slice(0, 10)}… failed: ${err.message ?? err}`),
      )
    }
    n++
  }
}

async function withRetries<T>(fn: () => Promise<T>, tries: number, delayMs: number): Promise<T> {
  let lastErr: unknown
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      await sleep(delayMs)
    }
  }
  throw lastErr
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ── 配信 Broadcast tab: pick a file, one wallet confirmation, GO LIVE ────────
initBroadcastTab({
  log,
  onWatchUrl: (url) => {
    $('bc-watch-url').textContent = `watch: ${url}`
  },
})

// ── featured streams: prebaked entries so the schedule is never empty ───────
{
  const holder = $('featured')
  for (const f of FEATURED_STREAMS) {
    const row = document.createElement('div')
    row.className = 'schedule-row'
    const btn = document.createElement('button')
    btn.textContent = 'watch'
    btn.addEventListener('click', () => {
      $<HTMLInputElement>('rpc').value = f.rpc
      $<HTMLInputElement>('beacon').value = f.beacon ?? ''
      $<HTMLInputElement>('addr').value = f.addr
      $<HTMLInputElement>('manifest').value = f.manifestTx
      showPane('pane-live')
      void watch().catch(onError)
    })
    const info = document.createElement('div')
    info.textContent = f.title
    row.append(btn, info)
    holder.append(row)
  }
}

setScreen('offline')
if (params.get('addr')) $('watch').click()
