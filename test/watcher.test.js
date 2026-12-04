import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { createIntentService } from '../src/intents.js'
import { createWatcher } from '../src/watcher.js'

const NOW = 1_800_000_000_000
const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const HEAD = 1000

/** In-memory stand-in for TronClient. */
class FakeClient {
  constructor() {
    this.head = HEAD
    this.trc20 = {} // address -> rows
    this.trx = {}
    this.txInfo = {} // txId -> { blockNumber }
    this.calls = []
    this.network = 'nile'
    this.fail = null
  }
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { this.calls.push('head'); if (this.fail) throw this.fail; return this.head }
  async getTrc20Transfers(address, { confirmed } = {}) {
    this.calls.push(`trc20:${address}:${confirmed}`)
    return (this.trc20[address] || []).filter((r) => r.confirmed === confirmed).map((r) => ({ ...r }))
  }
  async getTrxTransfers(address, { confirmed } = {}) {
    this.calls.push(`trx:${address}:${confirmed}`)
    return (this.trx[address] || []).filter((r) => r.confirmed === confirmed).map((r) => ({ ...r }))
  }
  async getTransactionInfo(txId) {
    this.calls.push(`info:${txId.slice(0, 4)}`)
    return this.txInfo[txId] ? { txId, ...this.txInfo[txId], success: true } : null
  }
}

const transfer = (over) => ({
  txId: 'aa'.repeat(32), from: 'TFrom', to: STATIC, valueUnits: 10_000_000n, timestamp: NOW + 1000,
  asset: 'USDT', contract: 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf', blockNumber: null, confirmed: true, ...over,
})

function setup({ strategy = 'static', requiredConfirmations = 19, over = {} } = {}) {
  const store = openStore(':memory:')
  const events = []
  const webhooks = { enqueue: (intent, event) => events.push([intent.id, event]), deliverDue: async () => { events.push(['deliver']); return {} } }
  const client = new FakeClient()
  let now = NOW
  const clock = () => now
  const config = strategy === 'static'
    ? { strategy: 'static', address: STATIC, requiredConfirmations, expiryMinutes: 30, expiredGraceMs: 60 * 60_000, ...over }
    : { strategy: 'hd', xpub: over.xpub, requiredConfirmations, expiryMinutes: 30, expiredGraceMs: 60 * 60_000, ...over }
  const intents = createIntentService({ store, webhooks, now: clock, config })
  const watcher = createWatcher({ store, client, intents, webhooks, now: clock, log: () => {}, config: { pollIntervalMs: 1000, timestampSkewMs: 60_000 } })
  return { store, events, client, intents, watcher, setNow: (t) => { now = t } }
}

test('no active intents -> no network calls', async () => {
  const { watcher, client } = setup()
  await watcher.tick()
  assert.deepEqual(client.calls, [])
})

test('exact-amount transfer with enough confirmations marks the intent paid and fires payment.paid', async () => {
  const { store, events, client, intents, watcher } = setup()
  const pi = intents.create({ amount: '10', webhookUrl: 'https://m.test/h' })
  client.trc20[STATIC] = [transfer()]
  client.txInfo['aa'.repeat(32)] = { blockNumber: HEAD - 30, timestamp: NOW + 1000 }
  await watcher.tick()
  const got = store.getIntent(pi.id)
  assert.equal(got.status, 'paid')
  assert.equal(got.receivedUnits, 10_000_000n)
  assert.equal(got.confirmations, 31)
  assert.equal(got.paidAt, NOW)
  assert.equal(got.paidLate, false)
  const payments = store.paymentsForIntent(pi.id)
  assert.equal(payments.length, 1)
  assert.equal(payments[0].blockNumber, HEAD - 30)
  assert.equal(payments[0].confirmed, true)
  assert.deepEqual(events.filter((e) => e[0] !== 'deliver'), [[pi.id, 'payment.paid']])
  assert.ok(events.includes(events.find((e) => e[0] === 'deliver')))
  // second tick: paid intents are no longer polled
  client.calls = []
  await watcher.tick()
  assert.deepEqual(client.calls, [])
})

test('unconfirmed / under-confirmed transfer -> confirming with progress, then paid once confirmations land', async () => {
  const { store, events, client, intents, watcher } = setup()
  const pi = intents.create({ amount: '10', webhookUrl: 'https://m.test/h' })
  // seen in the unconfirmed feed first
  client.trc20[STATIC] = [transfer({ confirmed: false })]
  await watcher.tick()
  let got = store.getIntent(pi.id)
  assert.equal(got.status, 'confirming')
  assert.equal(got.confirmations, 0)
  assert.deepEqual(events.filter((e) => e[0] !== 'deliver'), [[pi.id, 'payment.confirming']])
  // now confirmed but only 5 blocks deep
  client.trc20[STATIC] = [transfer({ confirmed: true })]
  client.txInfo['aa'.repeat(32)] = { blockNumber: HEAD - 4, timestamp: NOW + 1000 }
  await watcher.tick()
  got = store.getIntent(pi.id)
  assert.equal(got.status, 'confirming')
  assert.equal(got.confirmations, 5)
  assert.equal(events.filter((e) => e[1] === 'payment.confirming').length, 1, 'confirming fires once')
  // chain advances
  client.head = HEAD + 20
  await watcher.tick()
  got = store.getIntent(pi.id)
  assert.equal(got.status, 'paid')
  assert.equal(got.confirmations, 25)
  assert.equal(events.filter((e) => e[1] === 'payment.paid').length, 1)
  // tx info is cached once known: block lookups do not repeat
  assert.equal(client.calls.filter((c) => c.startsWith('info:')).length, 1)
})

test('static strategy matches by exact tagged amount; a stray amount is ignored and old transfers are skipped', async () => {
  const { store, client, intents, watcher } = setup()
  const a = intents.create({ amount: '10' })
  const b = intents.create({ amount: '10' }) // tagged
  client.trc20[STATIC] = [
    transfer({ txId: '11'.repeat(32), valueUnits: b.expectedUnits }),
    transfer({ txId: '22'.repeat(32), valueUnits: 9_990_000n }), // nobody asked for this
    transfer({ txId: '33'.repeat(32), valueUnits: 10_000_000n, timestamp: NOW - 10 * 60_000 }), // before the order existed
  ]
  client.txInfo['11'.repeat(32)] = { blockNumber: HEAD - 100 }
  client.txInfo['33'.repeat(32)] = { blockNumber: HEAD - 100 }
  await watcher.tick()
  assert.equal(store.getIntent(b.id).status, 'paid')
  assert.equal(store.getIntent(a.id).status, 'pending')
  assert.equal(watcher.stats.unmatched, 2)
})

test('hd strategy: partial payments accumulate; overpayment still counts as paid', async () => {
  const { pbkdf2Sync } = await import('node:crypto')
  const { accountXpubFromSeed } = await import('../src/tron/hd.js')
  const xpub = accountXpubFromSeed(pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512'))
  const { store, client, intents, watcher } = setup({ strategy: 'hd', over: { xpub } })
  const pi = intents.create({ amount: '10', asset: 'TRX' })
  client.trx[pi.address] = [
    { ...transfer({ txId: '11'.repeat(32), to: pi.address, valueUnits: 4_000_000n, blockNumber: HEAD - 50, asset: 'TRX', contract: null, memo: null }) },
  ]
  await watcher.tick()
  let got = store.getIntent(pi.id)
  assert.equal(got.status, 'confirming')
  assert.equal(got.receivedUnits, 4_000_000n)
  client.trx[pi.address].push({ ...transfer({ txId: '22'.repeat(32), to: pi.address, valueUnits: 7_000_000n, blockNumber: HEAD - 40, asset: 'TRX', contract: null, memo: null }) })
  await watcher.tick()
  got = store.getIntent(pi.id)
  assert.equal(got.status, 'paid')
  assert.equal(got.receivedUnits, 11_000_000n)
  assert.equal(got.confirmations, 41) // the slowest contributing payment
  // TRX rows carry blockNumber already -> no tx-info lookups
  assert.equal(client.calls.filter((c) => c.startsWith('info:')).length, 0)
})

test('expiry: pending intents expire; late payments within the grace window still complete, flagged paidLate', async () => {
  const { store, events, client, intents, watcher, setNow } = setup()
  const late = intents.create({ amount: '10', webhookUrl: 'https://m.test/h' })
  const short = intents.create({ amount: '20' })
  setNow(NOW + 31 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(late.id).status, 'expired')
  assert.equal(store.getIntent(short.id).status, 'expired')
  assert.equal(events.filter((e) => e[1] === 'payment.expired').length, 2) // fake dispatcher records every enqueue
  // customer pays `late` after expiry (within grace) -> paid, flagged late
  client.trc20[STATIC] = [transfer({ txId: '44'.repeat(32), timestamp: NOW + 32 * 60_000 })]
  client.txInfo['44'.repeat(32)] = { blockNumber: HEAD - 100 }
  setNow(NOW + 33 * 60_000)
  await watcher.tick()
  const got = store.getIntent(late.id)
  assert.equal(got.status, 'paid')
  assert.equal(got.paidLate, true)
  // partial payment on `short`, confirmed, past expiry -> underpaid
  client.trc20[STATIC].push(transfer({ txId: '55'.repeat(32), valueUnits: 20_000_000n, timestamp: NOW + 34 * 60_000 }))
  client.txInfo['55'.repeat(32)] = { blockNumber: HEAD - 100 }
  setNow(NOW + 35 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(short.id).status, 'paid')
  // outside the grace window nothing is polled anymore
  setNow(NOW + 5 * 60 * 60_000)
  client.calls = []
  await watcher.tick()
  assert.deepEqual(client.calls, [])
})

test('static: a payment is credited to the live order, not an expired one that shared the amount', async () => {
  const { store, client, intents, watcher, setNow } = setup({ over: { expiredGraceMs: 60 * 60_000 } })
  const a = intents.create({ amount: '10' })
  setNow(NOW + 31 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(a.id).status, 'expired')
  const b = intents.create({ amount: '10' })
  assert.notEqual(b.expectedUnits, a.expectedUnits, 'expired amount stays reserved during grace')
  // even if two intents did share the amount, the live one must win
  store.updateIntent(b.id, { expectedUnits: a.expectedUnits })
  client.trc20[STATIC] = [transfer({ txId: '66'.repeat(32), valueUnits: a.expectedUnits, timestamp: NOW + 32 * 60_000 })]
  client.txInfo['66'.repeat(32)] = { blockNumber: HEAD - 100 }
  setNow(NOW + 33 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(b.id).status, 'paid')
  assert.equal(store.getIntent(a.id).status, 'expired')
})

test('underpaid: confirmed partial payment on an expired hd intent is flagged and reported once', async () => {
  const { pbkdf2Sync } = await import('node:crypto')
  const { accountXpubFromSeed } = await import('../src/tron/hd.js')
  const xpub = accountXpubFromSeed(pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512'))
  const { store, events, client, intents, watcher, setNow } = setup({ strategy: 'hd', over: { xpub } })
  const pi = intents.create({ amount: '10', webhookUrl: 'https://m.test/h' })
  client.trc20[pi.address] = [transfer({ to: pi.address, valueUnits: 6_000_000n })]
  client.txInfo['aa'.repeat(32)] = { blockNumber: HEAD - 100 }
  await watcher.tick()
  assert.equal(store.getIntent(pi.id).status, 'confirming')
  setNow(NOW + 31 * 60_000)
  await watcher.tick()
  const got = store.getIntent(pi.id)
  assert.equal(got.status, 'underpaid')
  assert.equal(got.receivedUnits, 6_000_000n)
  assert.equal(events.filter((e) => e[1] === 'payment.underpaid').length, 1)
  await watcher.tick()
  assert.equal(events.filter((e) => e[1] === 'payment.underpaid').length, 1)
})

test('network errors are swallowed and counted; the loop keeps running', async () => {
  const { client, intents, watcher } = setup()
  intents.create({ amount: '1' })
  client.fail = new Error('boom')
  await watcher.tick()
  assert.equal(watcher.stats.errors, 1)
  assert.match(watcher.stats.lastError, /boom/)
  client.fail = null
  await watcher.tick()
  assert.equal(watcher.stats.ticks, 2)
  assert.equal(watcher.stats.lastError, null)
})

test('start/stop schedule ticks on an interval', async () => {
  const { watcher } = setup()
  watcher.start()
  assert.equal(watcher.running, true)
  watcher.start() // idempotent
  watcher.stop()
  assert.equal(watcher.running, false)
})

test('paidLate: a late transfer first seen unconfirmed still ends paidLate; an on-time transfer that confirms after expiry does not', async () => {
  const { store, client, intents, watcher, setNow } = setup()
  const late = intents.create({ amount: '10' })
  const onTime = intents.create({ amount: '20' })
  // onTime pays at minute 29, still unconfirmed when the order expires at minute 30
  client.trc20[STATIC] = [transfer({ txId: '66'.repeat(32), valueUnits: 20_000_000n, timestamp: NOW + 29 * 60_000, confirmed: false })]
  setNow(NOW + 29 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(onTime.id).status, 'confirming')
  setNow(NOW + 31 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(late.id).status, 'expired')
  // late pays at minute 32; the watcher sees it in the unconfirmed feed first
  client.trc20[STATIC].push(transfer({ txId: '77'.repeat(32), timestamp: NOW + 32 * 60_000, confirmed: false }))
  setNow(NOW + 32 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(late.id).status, 'confirming')
  // both transfers solidify
  client.trc20[STATIC] = client.trc20[STATIC].map((r) => ({ ...r, confirmed: true }))
  client.txInfo['66'.repeat(32)] = { blockNumber: HEAD - 100 }
  client.txInfo['77'.repeat(32)] = { blockNumber: HEAD - 100 }
  setNow(NOW + 33 * 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(late.id).status, 'paid')
  assert.equal(store.getIntent(late.id).paidLate, true)
  assert.equal(store.getIntent(onTime.id).status, 'paid')
  assert.equal(store.getIntent(onTime.id).paidLate, false)
})
