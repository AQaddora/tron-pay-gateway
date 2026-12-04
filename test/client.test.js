import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { TronClient, NETWORKS, TronClientError } from '../src/tron/client.js'

const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const ADDR = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'

/** fetch stub: routes by URL substring, records calls. */
function fakeFetch(routes) {
  const calls = []
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    for (const [match, body] of routes) {
      if (String(url).includes(match)) {
        const res = typeof body === 'function' ? body(url, init) : body
        if (res instanceof Response) return res
        return new Response(JSON.stringify(res), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    return new Response('not found', { status: 404 })
  }
  fn.calls = calls
  return fn
}

test('network presets', () => {
  assert.equal(NETWORKS.mainnet.usdt, 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')
  assert.equal(NETWORKS.nile.usdt, 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf')
  assert.match(NETWORKS.shasta.baseUrl, /shasta/)
  assert.throws(() => new TronClient({ network: 'moon' }), /network/)
})

test('getHeadBlockNumber posts to /wallet/getnowblock and sends the API key header', async () => {
  const fetch = fakeFetch([['/wallet/getnowblock', fx('nowblock')]])
  const client = new TronClient({ network: 'nile', apiKey: 'k-123', fetch })
  assert.equal(await client.getHeadBlockNumber(), 73288538)
  assert.equal(fetch.calls[0].init.method, 'POST')
  assert.equal(fetch.calls[0].init.headers['TRON-PRO-API-KEY'], 'k-123')
})

test('getTrc20Transfers normalises TronGrid rows and follows pagination', async () => {
  const page2 = { data: [{ transaction_id: 'dd'.repeat(32), token_info: { address: NETWORKS.nile.usdt, decimals: 6, symbol: 'USDT' }, block_timestamp: 1790000000000, from: 'TPRnpaN7TD6ro7en8DdAyUASCPoa7eSGpn', to: ADDR, type: 'Transfer', value: '42' }], success: true, meta: {} }
  const fetch = fakeFetch([['/page2', page2], [`/v1/accounts/${ADDR}/transactions/trc20`, fx('trc20')]])
  const client = new TronClient({ network: 'nile', fetch })
  const rows = await client.getTrc20Transfers(ADDR, { minTimestamp: 1700000000000 })
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    txId: 'fff794d570637c87eb797ea7f19c1014f7590e95f372340b86ff9fda5ec3e259',
    from: 'TPRnpaN7TD6ro7en8DdAyUASCPoa7eSGpn',
    to: ADDR,
    valueUnits: 1_000_000n,
    timestamp: 1796411844000,
    asset: 'USDT',
    contract: NETWORKS.nile.usdt,
    blockNumber: null,
    confirmed: true,
  })
  assert.equal(rows[2].valueUnits, 42n)
  const first = new URL(fetch.calls[0].url)
  assert.equal(first.searchParams.get('only_to'), 'true')
  assert.equal(first.searchParams.get('only_confirmed'), 'true')
  assert.equal(first.searchParams.get('contract_address'), NETWORKS.nile.usdt)
  assert.equal(first.searchParams.get('min_timestamp'), '1700000000000')
})

test('getTrc20Transfers drops rows for other tokens, wrong direction or wrong type', async () => {
  const body = fx('trc20')
  body.data.push({ ...body.data[0], transaction_id: '11'.repeat(32), token_info: { address: 'TOTHER', decimals: 6, symbol: 'FAKE' } })
  body.data.push({ ...body.data[0], transaction_id: '22'.repeat(32), to: 'TSomeoneElse' })
  body.data.push({ ...body.data[0], transaction_id: '33'.repeat(32), type: 'Approval' })
  delete body.meta.links
  const fetch = fakeFetch([['/transactions/trc20', body]])
  const rows = await new TronClient({ network: 'nile', fetch }).getTrc20Transfers(ADDR)
  assert.deepEqual(rows.map((r) => r.txId.slice(0, 4)), ['fff7', '6c10'])
})

test('getTrxTransfers keeps only successful TransferContract rows and decodes hex addresses + memo', async () => {
  const fetch = fakeFetch([[`/v1/accounts/${ADDR}/transactions?`, fx('trx')]])
  const rows = await new TronClient({ network: 'nile', fetch }).getTrxTransfers(ADDR, { confirmed: false })
  assert.equal(rows.length, 2) // TRC-10 and failed tx dropped
  assert.deepEqual(rows[0], {
    txId: 'aa'.repeat(32),
    from: 'TGiF1v1oKL5WBUXut5FnawesXge8vvjw9M',
    to: ADDR,
    valueUnits: 2_500_000n,
    timestamp: 1796411200000,
    asset: 'TRX',
    contract: null,
    blockNumber: 73288300,
    memo: null,
    confirmed: false,
  })
  assert.equal(rows[1].memo, 'order-42')
  const url = new URL(fetch.calls[0].url)
  assert.equal(url.searchParams.get('only_unconfirmed'), 'true')
  assert.equal(url.searchParams.has('only_confirmed'), false)
})

test('getTransactionInfo returns block number and success, or null when unknown', async () => {
  const fetch = fakeFetch([['/wallet/gettransactioninfobyid', (url, init) => (JSON.parse(init.body).value.startsWith('fff7') ? fx('txinfo') : {})]])
  const client = new TronClient({ network: 'nile', fetch })
  assert.deepEqual(await client.getTransactionInfo('fff794d570637c87eb797ea7f19c1014f7590e95f372340b86ff9fda5ec3e259'), {
    txId: 'fff794d570637c87eb797ea7f19c1014f7590e95f372340b86ff9fda5ec3e259',
    blockNumber: 73288512,
    timestamp: 1796411844000,
    success: true,
  })
  assert.equal(await client.getTransactionInfo('00'.repeat(32)), null)
})

test('HTTP errors surface as TronClientError with status', async () => {
  const fetch = fakeFetch([['/wallet/getnowblock', () => new Response('slow down', { status: 429 })]])
  const client = new TronClient({ network: 'mainnet', fetch })
  await assert.rejects(client.getHeadBlockNumber(), (err) => err instanceof TronClientError && err.status === 429)
})

test('pagination follows next links to the end and fails loudly past the hard cap', async () => {
  let n = 0
  const endless = fakeFetch([['/transactions/trc20', () => ({ data: [], success: true, meta: { links: { next: `https://nile.trongrid.io/v1/accounts/${ADDR}/transactions/trc20?p=${++n}` } } })]])
  await assert.rejects(new TronClient({ network: 'nile', fetch: endless }).getTrc20Transfers(ADDR), (err) => err instanceof TronClientError && /exceeded/.test(err.message))
  let m = 0
  const seven = fakeFetch([['/transactions/trc20', () => ({ data: [], success: true, meta: ++m < 7 ? { links: { next: `https://nile.trongrid.io/v1/accounts/${ADDR}/transactions/trc20?p=${m}` } } : {} })]])
  assert.deepEqual(await new TronClient({ network: 'nile', fetch: seven }).getTrc20Transfers(ADDR), [])
  assert.equal(m, 7)
})

test('explorer links', () => {
  const c = new TronClient({ network: 'nile', fetch: fakeFetch([]) })
  assert.equal(c.txUrl('abc'), 'https://nile.tronscan.org/#/transaction/abc')
  assert.equal(c.addressUrl(ADDR), `https://nile.tronscan.org/#/address/${ADDR}`)
})
