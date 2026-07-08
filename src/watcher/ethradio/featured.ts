// Streams baked into the build so a fresh visitor has something to tune into —
// same rationale as ../featured.ts (the old protocol's version), pointed at real
// eth-radio streamIds instead of blobcast manifest txs. Fetched live during
// verification; not guaranteed to stay active forever (streamIds come and go on
// eth-radio), just offered as known streams to explore.

export interface FeaturedEthRadioStream {
  title: string
  streamId: string
}

export const FEATURED_ETHRADIO_STREAMS: FeaturedEthRadioStream[] = [
  {
    title: 'rfe-baked-clock-pipe-v6 — eth-radio’s own demo-server default stream',
    streamId: 'rfe-baked-clock-pipe-v6',
  },
  {
    title: 'rfe-testvideo-12s-fast8-v1 — long test stream, ~32 min (161 segments)',
    streamId: 'rfe-testvideo-12s-fast8-v1',
  },
  {
    title: 'rfe-budget-cap-v1',
    streamId: 'rfe-budget-cap-v1',
  },
]
