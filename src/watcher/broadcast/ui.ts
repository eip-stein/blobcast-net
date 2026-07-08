// 配信 Broadcast tab: pick a file, fund a throwaway session key with ONE wallet
// confirmation, then stream hands-free — no further popups. Ties together
// encode.ts (file -> AV1/Opus fMP4 segments), session.ts (session key funding),
// kzg-client.ts (browser KZG worker), core/sender.ts (isomorphic BlobSender),
// and pacer.ts (segment timing) into the actual product flow. The dev-only
// echo-test/dev-encode buttons elsewhere in the Config pane are scaffolding
// this reuses, not a replacement for it.

import { createPublicClient, formatEther, http } from 'viem'
import { CHAIN_PRESETS, KIND_MANIFEST, MANIFEST_SEQNO, SEGMENT_DURATION_S, WIRE_VERSION } from '../../core/constants.ts'
import { bytesToBase64, encodeManifest, type Manifest } from '../../core/manifest.ts'
import { BlobSender } from '../../core/sender.ts'
import { encodePayload, randomStreamId } from '../../core/wire.ts'
import { encodeFileToFmp4, type EncodeFileResult } from './encode.ts'
import { KzgWorkerClient } from './kzg-client.ts'
import { streamSegmentsBrowser } from './pacer.ts'
import { BroadcastSession } from './session.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

export interface BroadcastCallbacks {
  log: (msg: string) => void
  onWatchUrl: (url: string) => void
}

/** Wires every control in the #pane-broadcast section. Call once at startup. */
export function initBroadcastTab(cb: BroadcastCallbacks): void {
  const { log } = cb
  let encoded: EncodeFileResult | undefined
  let session: BroadcastSession | undefined
  let kzgClient: KzgWorkerClient | undefined
  let live = false

  const fileInput = $<HTMLInputElement>('bc-file')
  const titleInput = $<HTMLInputElement>('bc-title')
  const startInput = $<HTMLInputElement>('bc-start')
  const rpcInput = $<HTMLInputElement>('bc-rpc')
  const fundAmountInput = $<HTMLInputElement>('bc-fund-amount')
  const encodeBtn = $<HTMLButtonElement>('bc-encode')
  const createKeyBtn = $<HTMLButtonElement>('bc-create-key')
  const fundBtn = $<HTMLButtonElement>('bc-fund')
  const goLiveBtn = $<HTMLButtonElement>('bc-go-live')
  const sweepBtn = $<HTMLButtonElement>('bc-sweep')
  const addrEl = $('bc-session-addr')
  const balanceEl = $('bc-session-balance')
  const summaryEl = $('bc-encode-summary')

  function rpcUrl(): string {
    return rpcInput.value.trim() || CHAIN_PRESETS[31337]!.rpcUrl
  }

  function publicClient() {
    return createPublicClient({ transport: http(rpcUrl()) })
  }

  function isAnvil(chainId: number): boolean {
    return chainId === 31337
  }

  async function refreshBalance() {
    if (!session) return
    const bal = await session.getBalance(publicClient())
    balanceEl.textContent = `${formatEther(bal)} ETH`
  }

  encodeBtn.addEventListener('click', () => {
    void (async () => {
      const file = fileInput.files?.[0]
      if (!file) return log('broadcast: pick a video file first')
      encodeBtn.disabled = true
      summaryEl.textContent = 'encoding…'
      try {
        encoded = await encodeFileToFmp4(file, { onProgress: log })
        const estSegBytes = encoded.segments.reduce((s, seg) => s + seg.length, 0) / encoded.segments.length
        summaryEl.textContent =
          `${encoded.segments.length} segments (${SEGMENT_DURATION_S}s each), ` +
          `${encoded.width}x${encoded.height}@${encoded.fps}fps, ` +
          `~${(estSegBytes / 1024).toFixed(0)} KB/segment avg`
        log(`broadcast: encode ready — ${encoded.segments.length} segments`)
      } catch (err) {
        summaryEl.textContent = '(encode failed — see log)'
        throw err
      } finally {
        encodeBtn.disabled = false
      }
    })().catch((err) => log(`broadcast: encode error — ${(err as Error).message ?? err}`))
  })

  createKeyBtn.addEventListener('click', () => {
    session = new BroadcastSession()
    kzgClient = new KzgWorkerClient()
    addrEl.textContent = session.address
    balanceEl.textContent = '0 ETH'
    log(`broadcast: session key created — ${session.address} (memory-only, never persisted)`)
  })

  fundBtn.addEventListener('click', () => {
    void (async () => {
      if (!session) return log('broadcast: create a session key first')
      const client = publicClient()
      const chainId = await client.getChainId()
      let hash
      if (isAnvil(chainId)) {
        // Dev shortcut: no wallet UX to test on a local devnet — fund straight
        // from anvil's public default account #0.
        hash = await session.fundFromAnvilDefault(rpcUrl())
        log(`broadcast: funded from anvil default account — tx ${hash}, waiting for confirmation…`)
      } else {
        await session.connectWallet()
        const amount = fundAmountInput.value.trim() || '0.01'
        log(`broadcast: requesting wallet confirmation to fund session key with ${amount} ETH…`)
        hash = await session.fund(amount)
        log(`broadcast: funded — tx ${hash}, waiting for confirmation… (no further wallet popups for this stream)`)
      }
      // sendTransaction resolves on submission, not inclusion — wait for the
      // receipt before refreshing balance, otherwise the display (and anyone
      // reading it as "ready to go live") races the block that actually funds it.
      await client.waitForTransactionReceipt({ hash })
      await refreshBalance()
      log('broadcast: funding confirmed')
    })().catch((err) => log(`broadcast: funding error — ${(err as Error).message ?? err}`))
  })

  sweepBtn.addEventListener('click', () => {
    void (async () => {
      if (!session) return log('broadcast: no session key to sweep')
      const client = publicClient()
      const hash = await session.sweepBack(client, rpcUrl())
      if (hash) {
        await client.waitForTransactionReceipt({ hash })
        log(`broadcast: swept remaining balance back — tx ${hash}`)
      } else {
        log('broadcast: nothing to sweep')
      }
      await refreshBalance()
    })().catch((err) => log(`broadcast: sweep error — ${(err as Error).message ?? err}`))
  })

  goLiveBtn.addEventListener('click', () => {
    void goLive().catch((err) => log(`broadcast: FAILED — ${(err as Error).message ?? err}`))
  })

  async function goLive(): Promise<void> {
    if (!encoded) throw new Error('encode a file first')
    if (!session || !kzgClient) throw new Error('create a session key first')
    if (live) throw new Error('a broadcast is already running')
    live = true
    goLiveBtn.disabled = true

    try {
      const rpc = rpcUrl()
      const sender = new BlobSender({ rpcUrl: rpc, account: session.account, kzg: kzgClient })
      await sender.init()
      log(`broadcast: sender ready — ${sender.address} via ${rpc}`)

      const streamId = randomStreamId()
      const startRaw = startInput.value.trim()
      const scheduledStart = startRaw
        ? Math.floor(Date.parse(startRaw) / 1000)
        : Math.floor(Date.now() / 1000) + 45
      const title = titleInput.value.trim() || 'browser broadcast'

      const manifest: Manifest = {
        v: 1,
        streamId,
        title,
        scheduledStart,
        segmentDuration: SEGMENT_DURATION_S,
        mimeCodec: encoded.mimeCodec,
        width: encoded.width,
        height: encoded.height,
        fps: encoded.fps,
        initSegmentB64: bytesToBase64(encoded.init),
      }
      const manifestTag = {
        version: WIRE_VERSION,
        kind: KIND_MANIFEST,
        streamId,
        seqno: MANIFEST_SEQNO,
      } as const
      const manifestPayload = encodePayload(manifestTag, encodeManifest(manifest))
      // KzgWorkerClient's BlobKzg methods are synchronous cache reads — the
      // manifest's blobs must be proven (async, via prepare()) before sendPayload
      // derives and looks them up. See kzg-client.ts's module comment.
      const { toBlobs, bytesToHex, hexToBytes } = await import('viem')
      const manifestBlobs = toBlobs({ data: bytesToHex(manifestPayload) })
      await kzgClient.prepare(manifestBlobs.map((b) => hexToBytes(b)))

      const manifestRes = await sender.sendPayload(manifestTag, manifestPayload)
      log(`broadcast: manifest published — streamId ${streamId}, tx ${manifestRes.hash}`)

      const watchUrl =
        `${location.origin}${location.pathname}#addr=${sender.address}` +
        `&manifest=${manifestRes.hash}&rpc=${encodeURIComponent(rpc)}`
      cb.onWatchUrl(watchUrl)
      log(`broadcast: watch at ${watchUrl}`)

      const wait = scheduledStart - Date.now() / 1000
      log(`broadcast: streaming ${encoded.segments.length} segments, starting in ${Math.max(0, wait).toFixed(0)}s`)

      await streamSegmentsBrowser({
        sender,
        kzgClient,
        streamId,
        segments: encoded.segments,
        scheduledStart,
        onSegment: (seq, res, sentAt) => {
          const r = res.receipt
          log(
            `seg ${seq}: ${res.bytes}B/${res.blobCount} blobs -> block ${r.blockNumber} ` +
              `in ${((Date.now() - sentAt) / 1000).toFixed(1)}s`,
          )
        },
      })
      log('broadcast: stream complete')
    } finally {
      live = false
      goLiveBtn.disabled = false
    }
  }
}
