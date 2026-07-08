// Streams baked into the build so a fresh visitor has something to tune into.
// No contract means no onchain index — this is the curated bootstrap list.
// Uses free public endpoints only (never keyed RPCs — this ships in the bundle).

export interface FeaturedStream {
  title: string
  /** Broadcaster address or .gwei name. */
  addr: string
  manifestTx: string
  rpc: string
  beacon?: string
}

export const FEATURED_STREAMS: FeaturedStream[] = [
  {
    title: 'blobcast sepolia final — 2 min AV1 test pattern (Sepolia)',
    addr: '0xd230f57c7c86F562bcDaEc8bac9E68e2006B795D',
    manifestTx: '0x5d98c15640a7c48309cb9c72f71b919f90c952bf26500c72aa4449a698efd2e4',
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  },
]
