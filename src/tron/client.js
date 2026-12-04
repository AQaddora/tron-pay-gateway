// Thin, dependency-free client for the TronGrid HTTP API (the public full-node
// API offered by the TRON foundation, also available self-hosted via java-tron).
// Only the handful of endpoints the watcher needs are wrapped, every call goes
// through an injectable `fetch`, and all values are normalised into one shape
// so the rest of the gateway never sees TronGrid quirks.
import { hexToBase58, normalizeAddress } from './address.js'

export const NETWORKS = {
  mainnet: {
    baseUrl: 'https://api.trongrid.io',
    usdt: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    explorer: 'https://tronscan.org',
  },
  nile: {
    baseUrl: 'https://nile.trongrid.io',
    usdt: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
    explorer: 'https://nile.tronscan.org',
  },
  shasta: {
    baseUrl: 'https://api.shasta.trongrid.io',
    usdt: 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
    explorer: 'https://shasta.tronscan.org',
  },
}

export class TronClientError extends Error {
  constructor(message, { status = 0, url = '' } = {}) {
    super(message)
    this.name = 'TronClientError'
    this.status = status
    this.url = url
  }
}

const PAGE_SIZE = 200
// Hard cap on pages per query. Hitting it throws (rather than silently
// truncating) so the watcher reports an error instead of missing a payment.
const MAX_PAGES = 25

export class TronClient {
  /**
   * @param {object} opts
   * @param {'mainnet'|'nile'|'shasta'} [opts.network='mainnet']
   * @param {string} [opts.baseUrl]  override the TronGrid base URL (self-hosted node)
   * @param {string} [opts.usdtContract] override the USDT contract address
   * @param {string} [opts.apiKey]   TronGrid API key (TRON-PRO-API-KEY header)
   * @param {typeof fetch} [opts.fetch]
   * @param {number} [opts.timeoutMs=15000]
   */
  constructor({ network = 'mainnet', baseUrl, usdtContract, apiKey, fetch: fetchImpl, timeoutMs = 15_000 } = {}) {
    const preset = NETWORKS[network]
    if (!preset) throw new Error(`unknown tron network: ${network} (expected ${Object.keys(NETWORKS).join('|')})`)
    this.network = network
    this.baseUrl = (baseUrl || preset.baseUrl).replace(/\/$/, '')
    this.usdtContract = usdtContract || preset.usdt
    this.explorer = preset.explorer
    this.apiKey = apiKey || null
    this.fetch = fetchImpl || globalThis.fetch
    this.timeoutMs = timeoutMs
  }

  txUrl(txId) {
    return `${this.explorer}/#/transaction/${txId}`
  }

  addressUrl(address) {
    return `${this.explorer}/#/address/${address}`
  }

  async #request(url, { method = 'GET', body } = {}) {
    const headers = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.apiKey) headers['TRON-PRO-API-KEY'] = this.apiKey
    let res
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (err) {
      throw new TronClientError(`tron request failed: ${err.message}`, { url })
    }
    if (!res.ok) {
      throw new TronClientError(`tron request failed: HTTP ${res.status}`, { status: res.status, url })
    }
    return res.json()
  }

  async #paginate(firstUrl) {
    const rows = []
    let url = firstUrl
    for (let page = 0; url; page++) {
      if (page >= MAX_PAGES) {
        throw new TronClientError(`tron query exceeded ${MAX_PAGES * PAGE_SIZE} rows; narrow the window or use a dedicated address`, { url })
      }
      const json = await this.#request(url)
      if (json.success === false) throw new TronClientError(`tron api error: ${json.error || 'unknown'}`, { url })
      rows.push(...(json.data || []))
      url = json.meta?.links?.next || null
    }
    return rows
  }

  #accountUrl(address, path, { minTimestamp, confirmed, extra = {} }) {
    const url = new URL(`${this.baseUrl}/v1/accounts/${normalizeAddress(address)}${path}`)
    url.searchParams.set('only_to', 'true')
    url.searchParams.set('limit', String(PAGE_SIZE))
    url.searchParams.set('order_by', 'block_timestamp,asc')
    if (confirmed === true) url.searchParams.set('only_confirmed', 'true')
    if (confirmed === false) url.searchParams.set('only_unconfirmed', 'true')
    if (minTimestamp) url.searchParams.set('min_timestamp', String(minTimestamp))
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v)
    return url.toString()
  }

  /** Current head block number (unconfirmed tip). */
  async getHeadBlockNumber() {
    const json = await this.#request(`${this.baseUrl}/wallet/getnowblock`, { method: 'POST', body: {} })
    const n = json?.block_header?.raw_data?.number
    if (!Number.isInteger(n)) throw new TronClientError('getnowblock: malformed response')
    return n
  }

  /**
   * Incoming TRC-20 transfers to `address`.
   * @param {string} address
   * @param {{minTimestamp?: number, confirmed?: boolean, contract?: string}} [opts]
   *   confirmed: true => solidified only, false => unconfirmed only, undefined => both
   */
  async getTrc20Transfers(address, { minTimestamp, confirmed = true, contract = this.usdtContract } = {}) {
    const to = normalizeAddress(address)
    const rows = await this.#paginate(
      this.#accountUrl(to, '/transactions/trc20', { minTimestamp, confirmed, extra: { contract_address: contract } }),
    )
    const out = []
    for (const r of rows) {
      if (r.type !== 'Transfer') continue
      if (r.token_info?.address !== contract) continue
      if (r.to !== to) continue
      out.push({
        txId: r.transaction_id,
        from: r.from,
        to,
        valueUnits: BigInt(r.value),
        timestamp: Number(r.block_timestamp),
        asset: 'USDT',
        contract,
        blockNumber: null, // not exposed by this endpoint; use getTransactionInfo
        confirmed: confirmed !== false,
      })
    }
    return out
  }

  /** Incoming native TRX transfers (TransferContract) to `address`, successful only. */
  async getTrxTransfers(address, { minTimestamp, confirmed = true } = {}) {
    const to = normalizeAddress(address)
    const rows = await this.#paginate(this.#accountUrl(to, '/transactions', { minTimestamp, confirmed }))
    const out = []
    for (const r of rows) {
      const contract = r.raw_data?.contract?.[0]
      if (contract?.type !== 'TransferContract') continue
      if (r.ret?.[0]?.contractRet !== 'SUCCESS') continue
      const v = contract.parameter?.value || {}
      let toB58
      try {
        toB58 = hexToBase58(v.to_address)
      } catch {
        continue
      }
      if (toB58 !== to) continue
      const memoHex = r.raw_data?.data
      out.push({
        txId: r.txID,
        from: hexToBase58(v.owner_address),
        to,
        valueUnits: BigInt(v.amount),
        timestamp: Number(r.block_timestamp),
        asset: 'TRX',
        contract: null,
        blockNumber: Number.isInteger(r.blockNumber) ? r.blockNumber : null,
        memo: memoHex ? Buffer.from(memoHex, 'hex').toString('utf8') : null,
        confirmed: confirmed !== false,
      })
    }
    return out
  }

  /** Block placement of a transaction, or null if the node does not know it (yet). */
  async getTransactionInfo(txId) {
    const json = await this.#request(`${this.baseUrl}/wallet/gettransactioninfobyid`, {
      method: 'POST',
      body: { value: txId },
    })
    if (!json || !Number.isInteger(json.blockNumber)) return null
    return {
      txId: json.id,
      blockNumber: json.blockNumber,
      timestamp: Number(json.blockTimeStamp),
      success: (json.receipt?.result ?? 'SUCCESS') === 'SUCCESS',
    }
  }
}
