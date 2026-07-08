// Session key management for browser broadcasting: a fresh, in-memory-only private
// key that signs blob txs for the lifetime of a broadcast, funded from a connected
// wallet (one popup) and swept back to it when done (no popup — the session key
// signs its own sweep). Never persisted: no localStorage, nothing survives reload.

import {
  createWalletClient,
  http,
  parseEther,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'

/** anvil's well-known account #0 — public devnet key, safe to hardcode, never used off anvil. */
const ANVIL_DEV_KEY: Hex = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

const GAS_LIMIT = 21_000n

export class BroadcastSession {
  readonly account: PrivateKeyAccount
  private funder?: Hex
  private funded = false

  constructor() {
    this.account = privateKeyToAccount(generatePrivateKey())
  }

  get address(): Hex {
    return this.account.address
  }

  /** True once a funding tx has landed and beforeunload guarding is active. */
  get hasFunds(): boolean {
    return this.funded
  }

  /** The address that funded (or will sweep-receive from) this session, if known. */
  get funderAddress(): Hex | undefined {
    return this.funder
  }

  /** Requests accounts from the injected wallet. Throws if none is present. */
  async connectWallet(): Promise<Hex> {
    const eth = injectedProvider()
    if (!eth) throw new Error('no injected wallet found (window.ethereum) — install MetaMask or similar')
    const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[]
    if (!accounts?.length) throw new Error('wallet returned no accounts')
    this.funder = accounts[0] as Hex
    return this.funder
  }

  /**
   * The single "pre-confirm" wallet popup: sends `amountEth` from the connected
   * funder to this session key. Call connectWallet() first.
   */
  async fund(amountEth: string): Promise<Hex> {
    const eth = injectedProvider()
    if (!eth) throw new Error('no injected wallet found (window.ethereum)')
    if (!this.funder) throw new Error('call connectWallet() before fund()')
    const value = parseEther(amountEth)
    const hash = (await eth.request({
      method: 'eth_sendTransaction',
      params: [{ from: this.funder, to: this.account.address, value: `0x${value.toString(16)}` }],
    })) as Hex
    this.markFunded()
    return hash
  }

  /**
   * DEV SHORTCUT: on anvil there's no injected-wallet UX to test — fund the session
   * key straight from anvil's public default account #0 instead. Never call this off
   * chain 31337.
   */
  async fundFromAnvilDefault(rpcUrl: string, amountEth = '10'): Promise<Hex> {
    const dev = privateKeyToAccount(ANVIL_DEV_KEY)
    const wallet = createWalletClient({ account: dev, transport: http(rpcUrl) })
    const hash = await wallet.sendTransaction({
      account: dev,
      chain: null,
      to: this.account.address,
      value: parseEther(amountEth),
    })
    this.funder = dev.address
    this.markFunded()
    return hash
  }

  async getBalance(publicClient: PublicClient): Promise<bigint> {
    return publicClient.getBalance({ address: this.account.address })
  }

  /**
   * Sweeps the session key's balance (minus gas) back to the recorded funder,
   * signed by the session key itself — no wallet popup. Returns undefined if the
   * remaining balance isn't worth a tx (dust below gas cost).
   */
  async sweepBack(publicClient: PublicClient, rpcUrl: string): Promise<Hex | undefined> {
    if (!this.funder) throw new Error('no funder recorded — nothing to sweep back to')
    const [balance, gasPrice] = await Promise.all([
      publicClient.getBalance({ address: this.account.address }),
      publicClient.getGasPrice(),
    ])
    const gasCost = GAS_LIMIT * gasPrice
    if (balance <= gasCost) {
      this.clearFunded()
      return undefined
    }
    const wallet: WalletClient = createWalletClient({ account: this.account, transport: http(rpcUrl) })
    const hash = await wallet.sendTransaction({
      account: this.account,
      chain: null,
      to: this.funder,
      value: balance - gasCost,
      gas: GAS_LIMIT,
      gasPrice,
    })
    this.clearFunded()
    return hash
  }

  private readonly onBeforeUnload = (e: BeforeUnloadEvent): void => {
    e.preventDefault()
    e.returnValue = ''
  }

  /** Registers a beforeunload guard while the session key holds funds. */
  private markFunded(): void {
    if (this.funded) return
    this.funded = true
    window.addEventListener('beforeunload', this.onBeforeUnload)
  }

  /** Removes the beforeunload guard once funds are swept back (or found to be dust). */
  private clearFunded(): void {
    if (!this.funded) return
    this.funded = false
    window.removeEventListener('beforeunload', this.onBeforeUnload)
  }
}

interface InjectedProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>
}

function injectedProvider(): InjectedProvider | undefined {
  return (window as unknown as { ethereum?: InjectedProvider }).ethereum
}
