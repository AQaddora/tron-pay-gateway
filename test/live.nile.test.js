// Live, read-only test against the TRON Nile testnet. Skipped unless TRON_LIVE=1
// (needs network access). It replays a real historical USDT transfer through
// the full watcher pipeline: TronGrid -> match -> tx info -> confirmations -> paid.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { TronClient } from '../src/tron/client.js'
import { createIntentService } from '../src/intents.js'
import { createWatcher } from '../src/watcher.js'

const LIVE = process.env.TRON_LIVE === '1'
// A Nile address that received 1 USDT in tx fff794d5… at block 73288512.
const ADDR = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const TX = 'fff794d570637c87eb797ea7f19c1014f7590e95f372340b86ff9fda5ec3e259'
const TX_TS = 1796411844000

test('nile: head block, USDT transfers and tx info are readable', { skip: !LIVE && 'set TRON_LIVE=1' }, async () => {
  const client = new TronClient({ network: 'nile', apiKey: process.env.TRON_API_KEY })
  const head = await client.getHeadBlockNumber()
  assert.ok(head > 73288512, `head ${head}`)
  const rows = await client.getTrc20Transfers(ADDR, { minTimestamp: TX_TS - 1000, confirmed: true })
  const hit = rows.find((r) => r.txId === TX)
  assert.ok(hit, 'known transfer present')
  assert.equal(hit.valueUnits, 1_000_000n)
  assert.equal(hit.to, ADDR)
  const info = await client.getTransactionInfo(TX)
  assert.equal(info.blockNumber, 73288512)
  assert.equal(info.success, true)
})

test('nile: watcher replays the historical transfer and marks the intent paid', { skip: !LIVE && 'set TRON_LIVE=1' }, async () => {
  const store = openStore(':memory:')
  const client = new TronClient({ network: 'nile', apiKey: process.env.TRON_API_KEY })
  const events = []
  const webhooks = { enqueue: (i, e) => events.push(e), deliverDue: async () => ({}) }
  let now = TX_TS - 60_000 // "create" the order a minute before the real payment
  const intents = createIntentService({ store, webhooks, now: () => now, config: { strategy: 'static', address: ADDR, requiredConfirmations: 19, expiryMinutes: 30, expiredGraceMs: 0 } })
  const pi = intents.create({ amount: '1', asset: 'USDT', reference: 'live-replay' })
  const watcher = createWatcher({ store, client, intents, webhooks, now: () => now, log: () => {}, config: { timestampSkewMs: 0 } })
  now = TX_TS + 5 * 60_000
  await watcher.tick()
  const got = store.getIntent(pi.id)
  assert.equal(watcher.stats.lastError, null)
  assert.equal(got.status, 'paid', JSON.stringify({ stats: watcher.stats, got }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
  assert.equal(got.receivedUnits, 1_000_000n)
  assert.ok(got.confirmations >= 19)
  const payments = store.paymentsForIntent(pi.id)
  assert.equal(payments.some((p) => p.txId === TX), true)
  assert.deepEqual(events, ['payment.paid'])
  // the transition is on the intent's persisted audit trail
  const trail = store.eventsForIntent(pi.id)
  assert.deepEqual(trail.map((e) => e.type), ['payment.seen', 'payment.paid'])
  assert.equal(trail[0].data.txId, TX)
  assert.equal(trail[1].data.received, '1')
})
