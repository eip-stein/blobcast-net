# blobcast

720p / 24 fps / AV1 video streaming over Ethereum **EIP-4844 blobs**. No contract, no
server — a broadcaster publishes fMP4 segments as blob transactions, and a browser
watcher follows the broadcaster's address, pulls the blobs back off the chain, and
plays them through Media Source Extensions.

```
video.mp4 ─ffmpeg(SVT-AV1+Opus)→ fMP4 ─split→ 12s fragments ─→ blob txs (type 3)
                                                                    │  one tx per block, ≤6 blobs
                                                                    ▼
                                                     anvil / Sepolia / mainnet
                                                                    │
                                             beacon API /eth/v1/beacon/blobs/{block_id}
                                                                    ▼
                                              browser watcher (viem + MSE, Chrome)
```

## The physics

- One blob = 131,072 B, of which 126,976 B are usable payload (31/32 field-element
  encoding). Max **6 blobs per tx** (EIP-7594) → 761,855 B per tx.
- Budget: **one blob tx per 12 s block ≈ 508 kbps**. Video is encoded with SVT-AV1 in
  capped-CRF mode (~400 kbps ceiling + 32 kbps Opus); the broadcaster re-encodes with a
  lower ceiling automatically if any segment would bust the 6-blob budget.
- Latency is HLS-like, not WebRTC-like: 12 s blocks + a 2-segment player buffer put
  "live" **~25–40 s behind** the broadcaster.
- Blobs are pruned after 4096 epochs (**~18.2 days**) — a broadcast is ephemeral;
  after that only archives like Blobscan still have the data (the watcher falls back
  to Blobscan automatically).

## Wire format (this is the whole protocol)

Every blob tx from the broadcaster is a self-send (`to == from`) carrying an 18-byte
calldata tag, repeated at the start of the blob payload:

```
magic "BLBC" (4) | version (1) | kind (1: 0=manifest 1=segment) | streamId u64 (8) | seqno u32 (4)
```

- **manifest** (seqno `0xffffffff`): JSON — title, scheduledStart, mimeCodec,
  dimensions, and the base64 fMP4 init segment. Publishing a manifest ahead of
  `scheduledStart` *is* "scheduling a broadcast".
- **segment** N: raw fMP4 fragment (one moof+mdat, 12 s), sent at
  `scheduledStart + N*12s`. Blob order inside the tx is canonical.

Watchers filter `type == eip4844 && from == broadcaster && input starts with "BLBC"`.
Discovery = knowing the broadcaster address (or a watch URL / manifest tx hash).

## Quickstart (local devnet)

Prereqs: Node 18+, ffmpeg with `libsvtav1` + `libopus`, Foundry ≥ 1.5
(`foundryup`; anvil ≥ 1.5 serves the beacon-style blob endpoint on :8545).
Note: if another toolchain (e.g. Aztec) shadows `anvil` in your PATH, call
`~/.foundry/bin/anvil` explicitly.

```sh
npm install
cp .env.example .env                  # anvil defaults, key 0

~/.foundry/bin/anvil --block-time 12  # terminal 1
npm run dev                           # terminal 2 — watcher on :5173
bash scripts/make-sample.sh           # terminal 3 — 2-min test clip
npm run broadcast -- stream --file samples/test.mp4 --now --lead 45 --title "gm"
```

The broadcaster prints a `watch:` URL — open it in **Chrome** (AV1-in-MSE; Safari
needs hardware AV1 decode). Playback starts muted (autoplay policy).

Sanity check of the blob roundtrip alone: `npm run m1`.

### Scheduling for later

```sh
npm run broadcast -- schedule --file clip.mp4 --start 2026-07-09T20:00Z --title "premiere"
npm run broadcast -- stream   --file clip.mp4 --stream-id 0x… --start 2026-07-09T20:00Z
```

Watchers that open the URL early see `SCHEDULED hh:mm` on the TV and tune in when
segment 0 lands. A watcher with no manifest tx scans new blocks and lists any
broadcasts it sees in the 番組表 (schedule) tab.

## Sepolia / mainnet

Set in `.env` (or pass `--rpc` / `--key`):

```
BLOBCAST_RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
BLOBCAST_BEACON_URL=https://ethereum-sepolia-beacon-api.publicnode.com
BLOBCAST_PRIVATE_KEY=0x…   # funded, DEDICATED key — never your main key
```

The watcher needs the same beacon URL in its config tab (presets exist for chain ids
1 / 11155111 / 31337). Blob retrieval maps execution block N to a beacon block via
block N+1's `parentBeaconBlockRoot` (EIP-4788).

**Cell proofs:** viem only builds the pre-Fusaka v0 blob-proof wrapper, and
post-Fusaka mempools expect EIP-7594 cell proofs — providers convert
inconsistently (confirmed flaky on a load-balanced endpoint). `BlobSender`
(`src/core/sender.ts` + `src/core/blobtx.ts`) sidesteps this entirely: off
anvil it signs the canonical tx and assembles the real
`rlp([tx_payload_body, 1, blobs, commitments, cell_proofs])` wrapper itself
(128 cell proofs/blob), the same on Node (c-kzg) and in the browser (kzg-wasm).
Verified on Sepolia with the real wrapper, not provider conversion.

**Broadcasting needs an RPC that accepts large request bodies.** A 6-blob
`eth_sendRawTransaction` is a ~1.6 MB JSON-RPC call; free public endpoints (e.g.
PublicNode) 503 on it. dRPC (keyed) works; QuickNode/Alchemy should too. Watching is
unaffected — beacon blob GETs are large only in the *response*, and PublicNode's
beacon API serves them fine (with CORS) straight to the browser. The sender also
passes explicit `gas` so viem never runs `eth_estimateGas` (which would ship the
entire blobs array in the request body).

Mainnet checklist:
- Blob fees are tiny (~$0.001/blob at ~0.006 gwei); **execution gas dominates** —
  budget roughly **$10–15/hour** of streaming. Sepolia is free.
- Use `--blob-fee-cap-gwei` to bound fee spikes; the sender bumps 2× on stall (30 s)
  up to 3 times, then aborts loudly (a stuck nonce blocks everything behind it).
- One tx per block keeps you inside geth blobpool rules (no nonce gaps, ~16 pending cap).
- Sustained streaming consumes ~40% of the 14-blob/block network target — you are
  bidding against L2s; expect the blob base fee to notice.

## Broadcasting from the browser

The watcher's **配信 Broadcast** tab streams a local video file without the CLI —
no ffmpeg, no `.env` key, no server. It runs the whole broadcaster pipeline in-tab:

1. Pick a file, hit **encode** — WebCodecs + [mediabunny](https://mediabunny.dev)
   decode and re-encode to AV1/Opus, reusing the CLI's exact box-splitter
   (`src/broadcaster/mp4split.ts`) and overshoot-retry budget loop, so browser
   and ffmpeg output are byte-shape-identical.
2. **Create session key** — a fresh EOA generated in-page, kept in memory only
   (never localStorage, nothing survives a reload). Blob txs are EOA-only, so
   this is a burner key, not account abstraction.
3. **Fund** — on a real network, one wallet popup (`eth_sendTransaction`) sends
   the session key a small balance; after that it signs every segment itself,
   with **zero further prompts**. On anvil this is automatic (funded from the
   well-known dev account) so there's nothing to click while testing locally.
4. **GO LIVE** — publishes the manifest, then paces segments exactly like the
   CLI. KZG proving (commitments, blob proof, 128 EIP-7594 cell proofs — via
   [kzg-wasm](https://github.com/ethereumjs/kzg-wasm) in a Web Worker) for
   segment *i+1* overlaps the wait for segment *i*'s slot, so the ~2–5 s/blob
   proving cost doesn't stall the 12 s cadence.
5. **Sweep back** — returns the session key's remaining balance to the funder
   in one self-signed tx (no popup) once the stream ends. A `beforeunload`
   guard warns before closing the tab while the key still holds funds.

Security model: the session key is exactly as trusted as any hot wallet with a
small balance — fund it with only what one stream costs (mainnet: ~$10–15/hr,
see below), and prefer testnet while trying this out. It never touches disk.

## Deploying the watcher (IPFS + GNS)

The watcher is a static site (built with relative paths), deployable per the
[GNS hosting guide](https://gwei.domains/guide/):

```sh
bash scripts/deploy-ipfs.sh   # vite build + add to IPFS (bgipfs/kubo), prints the CID
bash scripts/pin-pinata.sh    # durable pin on Pinata (needs PINATA_JWT in .env)
```

The script prefers [bgipfs](https://www.npmjs.com/package/bgipfs) (BuidlGuidl's
free pinning service, the guide's recommendation) and falls back to a local kubo
node. Then on [gwei.domains](https://gwei.domains): connect the wallet that owns
your `.gwei` name → **Set Website** → paste the CID (stored on-chain as an
ENSIP-7 contenthash). The site becomes `https://<yourname>.gwei.domains`.

The watcher also resolves `.gwei` names ([@donnoh/gns-utils](https://www.npmjs.com/package/@donnoh/gns-utils)):
type `name.gwei` anywhere an address goes — quick bar or broadcaster field —
and it resolves via the GNS registry (mainnet first, Sepolia fallback; same
contract on both). Broadcasters with a primary name get reverse-resolved in
the log. A `.gwei` name effectively becomes a **channel handle**.

## Layout

```
src/core/            wire format, blob codec (exact toBlobs inverse), blob fetch,
                     presets, isomorphic BlobSender + EIP-7594 wrapper builder
src/broadcaster/     cli, ffmpeg encode (capped-CRF auto-tuned), mp4 box splitter,
                     Node BlobSender (c-kzg), live pacer
src/watcher/         Vite browser app: chain follower, blob fetch, MSE player, retro UI
src/watcher/broadcast/  browser-side broadcasting: session key, kzg-wasm Web Worker,
                     mediabunny encoder, pacer, the 配信 tab's UI wiring
scripts/             m1-echo roundtrip test, sample clip generator
```

Note: the watcher deliberately does not use viem's `fromBlobs` — it mis-detects the
`0x80` terminator on multi-blob payloads whose data contains `0x80` near a blob
boundary (video always does). `src/core/blobcodec.ts` is the exact decoder.

## License

VPL + Source Seppuku License — see [`LICENSE-VPL`](LICENSE-VPL) and
[`LICENSE-SSL`](LICENSE-SSL). Both accompany every redistribution.
