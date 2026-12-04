// End-to-end watcher run through the real TronClient against responses
// recorded from TronGrid Nile (test/fixtures/*.json). No network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openStore } from '../src/store.js'
import { TronClient } from '../src/tron/client.js'
import { createIntentService } from '../src/intents.js'
import { createWatcher } from '../src/watcher.js'

const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const ADDR = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const TX = 'fff794d570637c87eb797ea7f19c1014f7590e95f372340b86ff9fda5ec3e259'
const TX_TS = 1796411844000 // block 73288512; nowblock fixture is 73288538 -> 27 confirmations

function recordedFetch({ unconfirmed = fx('trc20-unconfirmed-empty'), confirmed = fx('trc20'), txinfo = fx('txinfo') } = {}) {
  const calls = []
  const fn = async (url, init = {}) => {
    const u = String(url)
    calls.push(u)
    let body
    if (u.includes('/wallet/getnowblock')) body = fx('nowblock')
    else if (u.includes('/wallet/gettransactioninfobyid')) body = JSON.parse(init.body).value === TX ? txinfo : fx('txinfo-unknown')
    else if (u.includes('/page2')) body = { data: [], success: true, meta: {} }
    else if (u.includes('only_unconfirmed=true')) body = unconfirmed
    else if (u.includes('only_confirmed=true')) body = confirmed
    else return new Response('not found', { status: 404 })
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  fn.calls = calls
  return fn
}

function setup(fetch) {
  const store = openStore(':memory:')
  const client = new TronClient({ network: 'nile', fetch })
  const webhookEvents = []
  const webhooks = { enqueue: (_i, e) => webhookEvents.push(e), deliverDue: async () => ({}) }
  let now = TX_TS - 60_000
  const intents = createIntentService({ store, webhooks, now: () => now, config: { strategy: 'static', address: ADDR, requiredConfirmations: 19, expiryMinutes: 30, expiredGraceMs: 0 } })
  const logged = []
  const watcher = createWatcher({ store, client, intents, webhooks, now: () => now, log: (m, meta) => logged.push([m, meta]), config: { timestampSkewMs: 0 } })
  return { store, client, intents, watcher, webhookEvents, logged, setNow: (t) => { now = t } }
}

test('recorded Nile USDT transfer moves a 1 USDT intent to paid, with the event logged', async () => {
  const fetch = recordedFetch()
  const { store, intents, watcher, webhookEvents, logged, setNow } = setup(fetch)
  const pi = intents.create({ amount: '1', asset: 'USDT', reference: 'fixture-replay' })
  setNow(TX_TS + 5 * 60_000)
  await watcher.tick()
  assert.equal(watcher.stats.lastError, null)
  const got = store.getIntent(pi.id)
  assert.equal(got.status, 'paid')
  assert.equal(got.receivedUnits, 1_000_000n)
  assert.equal(got.confirmations, 27)
  assert.equal(got.paidLate, false)
  const payments = store.paymentsForIntent(pi.id)
  assert.equal(payments.length, 1)
  assert.equal(payments[0].txId, TX)
  assert.equal(payments[0].blockNumber, 73288512)
  assert.equal(payments[0].confirmed, true)
  // the older 1 USDT transfer in the fixture predates the order and is ignored
  assert.equal(watcher.stats.unmatched, 1)
  assert.deepEqual(webhookEvents, ['payment.paid'])
  assert.deepEqual(store.eventsForIntent(pi.id).map((e) => e.type), ['payment.seen', 'payment.paid'])
  assert.ok(logged.some(([m, meta]) => m === 'intent paid' && meta.id === pi.id && meta.received === '1000000'))
  // both feeds, head and the tx receipt were consulted exactly once
  assert.equal(fetch.calls.filter((u) => u.includes('getnowblock')).length, 1)
  assert.equal(fetch.calls.filter((u) => u.includes('gettransactioninfobyid')).length, 1)
  assert.equal(fetch.calls.filter((u) => u.includes('only_unconfirmed=true')).length, 1)
})

test('recorded Nile transfer seen in the unconfirmed feed, then missing with an unknown receipt, is dropped', async () => {
  const unconfirmedRow = { ...fx('trc20'), data: [fx('trc20').data[0]], meta: {} }
  let phase = 'unconfirmed'
  const fetch = recordedFetch()
  const routed = async (url, init) => {
    const u = String(url)
    if (phase === 'unconfirmed' && u.includes('only_unconfirmed=true')) return new Response(JSON.stringify(unconfirmedRow), { status: 200 })
    if (phase === 'unconfirmed' && u.includes('only_confirmed=true')) return new Response(JSON.stringify(fx('trc20-unconfirmed-empty')), { status: 200 })
    if (phase === 'gone' && u.includes('only_confirmed=true')) return new Response(JSON.stringify(fx('trc20-unconfirmed-empty')), { status: 200 })
    if (phase === 'gone' && u.includes('gettransactioninfobyid')) return new Response(JSON.stringify(fx('txinfo-unknown')), { status: 200 })
    return fetch(url, init)
  }
  const { store, intents, watcher, setNow } = setup(routed)
  const pi = intents.create({ amount: '1', asset: 'USDT' })
  setNow(TX_TS + 60_000)
  await watcher.tick()
  assert.equal(store.getIntent(pi.id).status, 'confirming')
  phase = 'gone'
  setNow(TX_TS + 120_000)
  await watcher.tick()
  assert.equal(store.getIntent(pi.id).status, 'confirming', 'one miss is tolerated')
  await watcher.tick()
  await watcher.tick()
  assert.equal(watcher.stats.lastError, null)
  assert.equal(store.getIntent(pi.id).status, 'pending')
  assert.equal(store.paymentsForIntent(pi.id)[0].dropped, true)
})
