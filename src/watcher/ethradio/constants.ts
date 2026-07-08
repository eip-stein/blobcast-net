// eth-radio / Radio Free Ethereum protocol constants. This app is an alternative,
// 100%-client-side frontend for eth-radio's on-chain Station contract — see
// github.com/bonklek/eth-radio. Values below were verified live against the
// canonical Sepolia deployment; see src/watcher/ethradio/*.ts module comments
// for how each is used.

import { parseAbiItem } from 'viem'

/** SegmentPublished(address,bytes32,uint256,string,uint64,uint32,bytes32,string,bytes32,bytes32[]) */
export const SEGMENT_PUBLISHED_EVENT = parseAbiItem(
  'event SegmentPublished(address indexed publisher, bytes32 indexed streamIdHash, uint256 indexed sequence, string streamId, uint64 durationMs, uint32 payloadBytes, bytes32 payloadSha256, string codec, bytes32 previousSegmentHash, bytes32[] blobVersionedHashes)',
)

export const ZERO_HASH = ('0x' + '00'.repeat(32)) as `0x${string}`

/** eth-radio's own demo-server default streamId — used as this app's default too, for parity. */
export const DEFAULT_STREAM_ID = 'rfe-baked-clock-pipe-v6'

/** eth-radio is Sepolia-only today (no known mainnet Station deployment) — default the network switch there. */
export const DEFAULT_CHAIN_ID = 11155111

export interface StationChainPreset {
  chainId: number
  name: string
  rpcUrl: string
  beaconUrl: string
  /** Empty string if no known deployment on this chain yet — user must fill in manually. */
  stationAddress: string
  /** Only meaningful when stationAddress is set. */
  fromBlock: bigint
}

export const STATION_CHAIN_PRESETS: Record<number, StationChainPreset> = {
  11155111: {
    chainId: 11155111,
    name: 'sepolia',
    // Verified working for eth_getLogs over the full ~4400 block range from
    // fromBlock to head; free PublicNode fails archive requests for the same
    // range, so this dRPC endpoint is the hardcoded default here (shared testnet
    // endpoint, safe to hardcode — user can still override the field).
    rpcUrl: 'https://lb.drpc.live/sepolia/AmAMU_uMEEY-lo9KaFQ_Z5MungU3aEoR8ZoNVjewFaCJ',
    beaconUrl: 'https://ethereum-sepolia-beacon-api.publicnode.com',
    stationAddress: '0x060c51d481808b506dfae72f054f39e11e4f4017',
    fromBlock: 11226386n,
  },
  1: {
    chainId: 1,
    name: 'mainnet',
    rpcUrl: 'https://eth.drpc.org',
    beaconUrl: 'https://ethereum-beacon-api.publicnode.com',
    // eth-radio's mainnet Station — a separate deployment from Sepolia (different
    // deployer nonce → different address), verified live: contract bytecode
    // present and SegmentPublished events emitted. Deployed at block 25490197
    // (2026-07-08), used as fromBlock so the initial getLogs scan skips the
    // ~25.49M blocks of mainnet history before the contract existed.
    stationAddress: '0xE714D4b783D9FfE0C485657AbA477D53245Ec511',
    fromBlock: 25490197n,
  },
}

/** eth_getLogs window size — ranges only grow over time, so always chunk. */
export const GETLOGS_CHUNK_BLOCKS = 10_000n

/** How often to poll for newly published segments once tuned in. */
export const POLL_INTERVAL_MS = 8_000

/** How often to refresh the blobspace slot-occupancy panel. */
export const BLOBSPACE_REFRESH_MS = 15_000

/** How many recent slots the blobspace panel shows. */
export const BLOBSPACE_SLOT_COUNT = 10

/** Beacon chain constant, not eth-radio-specific. */
export const SLOTS_PER_EPOCH = 32
/**
 * MIN_EPOCHS_FOR_BLOB_SIDECARS_REQUESTS — beacon nodes are only required to
 * keep serving blob sidecars for this many epochs (~18.2 days) after a slot;
 * past that, blobs are typically pruned and only archives (e.g. Blobscan)
 * still have the data. Segments older than this can still be found on-chain
 * (the SegmentPublished event itself is permanent) but their raw bytes may no
 * longer be reconstructable through the beacon API this app uses.
 */
export const BLOB_RETENTION_EPOCHS = 4096
const EPOCH_SECONDS = SLOTS_PER_EPOCH * 12

/**
 * Epochs remaining before a moment in time falls outside the beacon blob
 * retention window. Timestamp-based (not slot-number-based) so it works the
 * same whether the "moment" comes from a beacon slot or an execution block's
 * own timestamp — both are just unix seconds, and the window is a fixed
 * duration (4096 epochs ~= 18.2 days) either way.
 */
export function epochsUntilPruned(timestampMs: number): number {
  const ageSeconds = Math.max(0, (Date.now() - timestampMs) / 1000)
  const ageEpochs = Math.floor(ageSeconds / EPOCH_SECONDS)
  return BLOB_RETENTION_EPOCHS - ageEpochs
}
