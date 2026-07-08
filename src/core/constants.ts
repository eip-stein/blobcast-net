// Wire protocol constants — this convention IS the protocol (no contract).

/** "BLBC" — first 4 bytes of calldata and of every blob payload. */
export const MAGIC = new Uint8Array([0x42, 0x4c, 0x42, 0x43])
export const MAGIC_HEX = '0x424c4243'

export const WIRE_VERSION = 1
export const TAG_BYTES = 18

export const KIND_MANIFEST = 0x00
export const KIND_SEGMENT = 0x01

/** seqno carried by manifest txs. */
export const MANIFEST_SEQNO = 0xffffffff

/** 4096 field elements x 31 usable bytes (viem toBlobs encoding). */
export const USABLE_BYTES_PER_BLOB = 4096 * 31
/** EIP-7594 cap, also enforced by viem. */
export const MAX_BLOBS_PER_TX = 6
/** viem maxBytesPerTransaction: 6 blobs minus per-field 0x00 prefixes and 0x80 terminator. */
export const MAX_PAYLOAD_BYTES = 761_855

export const SEGMENT_DURATION_S = 12
export const SLOT_SECONDS = 12

/** How a chain's beacon blob endpoint expects block_id, and where fallbacks live. */
export interface ChainPreset {
  chainId: number
  name: string
  rpcUrl: string
  beaconUrl: string
  /**
   * 'execution-number': anvil's beacon shim accepts the execution block number.
   * 'parent-beacon-root': real networks — use getBlock(N+1).parentBeaconBlockRoot.
   */
  blockIdMode: 'execution-number' | 'parent-beacon-root'
  /** Beacon genesis timestamp for slot-math fallback (undefined on devnet). */
  genesisTime?: number
  blobscanApi?: string
}

export const CHAIN_PRESETS: Record<number, ChainPreset> = {
  31337: {
    chainId: 31337,
    name: 'anvil',
    // 127.0.0.1, not localhost: anvil binds IPv4 only and Node 18 fetch tries ::1 first.
    rpcUrl: 'http://127.0.0.1:8545',
    beaconUrl: 'http://127.0.0.1:8545',
    blockIdMode: 'execution-number',
  },
  11155111: {
    chainId: 11155111,
    name: 'sepolia',
    rpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
    beaconUrl: 'https://ethereum-sepolia-beacon-api.publicnode.com',
    blockIdMode: 'parent-beacon-root',
    genesisTime: 1655733600,
    blobscanApi: 'https://api.sepolia.blobscan.com',
  },
  1: {
    chainId: 1,
    name: 'mainnet',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    beaconUrl: 'https://ethereum-beacon-api.publicnode.com',
    blockIdMode: 'parent-beacon-root',
    genesisTime: 1606824023,
    blobscanApi: 'https://api.blobscan.com',
  },
}
