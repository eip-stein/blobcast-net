// Streams baked into the build so a fresh visitor has something to tune into —
// same rationale as ../featured.ts (the old protocol's version), pointed at real
// eth-radio streamIds instead of blobcast manifest txs. Fetched live during
// verification; not guaranteed to stay active forever (streamIds come and go on
// eth-radio), just offered as known streams to explore.

export interface FeaturedEthRadioStream {
  title: string
  streamId: string
  /** Which chain this streamId lives on — the 番組表 Schedule list filters by the
   * currently-selected network, so a Sepolia streamId isn't offered on mainnet. */
  chainId: number
}

export const FEATURED_ETHRADIO_STREAMS: FeaturedEthRadioStream[] = [
  {
    title: 'rfe-fumo-overlay-sepolia-v1 — actively live fumo avatar broadcast',
    streamId: 'rfe-fumo-overlay-sepolia-v1',
    chainId: 11155111,
  },
  {
    title: 'rfe-baked-clock-pipe-v6 — eth-radio’s own demo-server default stream',
    streamId: 'rfe-baked-clock-pipe-v6',
    chainId: 11155111,
  },
]
