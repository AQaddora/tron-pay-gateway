import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'

const NOW = 1_800_000_000_000
const base = (over = {}) => ({
  id: 'pi_1',
  status: 'pending',
  asset: 'USDT',
  amountUnits: 10_000_000n,
  expectedUnits: 10_000_000n,
  address: 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda',
  addressIndex: 0,
  strategy: 'hd',
  reference: 'order-1',
  description: 'Test order',
  metadata: { sku: 'x' },
  webhookUrl: 'https://merchant.test/hook',
  successUrl: null,
  cancelUrl: null,
  requiredConfirmations: 19,
  createdAt: NOW,
  expiresAt: NOW + 30 * 60_000,
  ...over,
})

test('intents: insert / get / update round-trip with BigInt amounts and JSON metadata', () => {
  const store = openStore(':memory:')
  store.insertIntent(base())
  const got = store.getIntent('pi_1')
  assert.equal(got.amountUnits, 10_000_000n)
  assert.equal(typeof got.amountUnits, 'bigint')
  assert.deepEqual(got.metadata, { sku: 'x' })
  assert.equal(got.status, 'pending')
  assert.equal(got.receivedUnits, 0n)
  assert.equal(got.confirmations, 0)
  assert.equal(got.paidAt, null)

  store.updateIntent('pi_1', { status: 'paid', receivedUnits: 10_000_000n, paidAt: NOW + 5, confirmations: 20 }, NOW + 5)
  const paid = store.getIntent('pi_1')
  assert.equal(paid.status, 'paid')
  assert.equal(paid.receivedUnits, 10_000_000n)
  assert.equal(paid.updatedAt, NOW + 5)
  assert.equal(store.getIntent('nope'), null)
  assert.throws(() => store.updateIntent('pi_1', { bogus: 1 }), /unknown field/)
})

test('intents: list with status filter, newest first, paging, and count', () => {
  const store = openStore(':memory:')
  for (let i = 0; i < 5; i++) store.insertIntent(base({ id: `pi_${i}`, createdAt: NOW + i, status: i % 2 ? 'paid' : 'pending' }))
  assert.deepEqual(store.listIntents({ limit: 2 }).map((r) => r.id), ['pi_4', 'pi_3'])
  assert.deepEqual(store.listIntents({ limit: 2, offset: 2 }).map((r) => r.id), ['pi_2', 'pi_1'])
  assert.deepEqual(store.listIntents({ status: 'paid' }).map((r) => r.id), ['pi_3', 'pi_1'])
  assert.equal(store.countIntents({ status: 'pending' }), 3)
  assert.equal(store.countIntents(), 5)
})

test('intents: activeIntents returns pending/confirming plus recently expired ones within the grace window', () => {
  const store = openStore(':memory:')
  store.insertIntent(base({ id: 'a', status: 'pending' }))
  store.insertIntent(base({ id: 'b', status: 'confirming' }))
  store.insertIntent(base({ id: 'c', status: 'paid' }))
  store.insertIntent(base({ id: 'd', status: 'expired', expiresAt: NOW - 1000 }))
  store.insertIntent(base({ id: 'e', status: 'expired', expiresAt: NOW - 10_000_000 }))
  const ids = store.activeIntents({ now: NOW, expiredGraceMs: 1_000_000 }).map((r) => r.id).sort()
  assert.deepEqual(ids, ['a', 'b', 'd'])
})

test('intents: expectedUnitsInUse lists the amounts of open intents per address+asset', () => {
  const store = openStore(':memory:')
  store.insertIntent(base({ id: 'a', expectedUnits: 10_000_100n }))
  store.insertIntent(base({ id: 'b', expectedUnits: 10_000_200n, status: 'confirming' }))
  store.insertIntent(base({ id: 'c', expectedUnits: 10_000_300n, status: 'paid' }))
  store.insertIntent(base({ id: 'd', expectedUnits: 10_000_400n, asset: 'TRX' }))
  store.insertIntent(base({ id: 'e', expectedUnits: 10_000_500n, status: 'expired', expiresAt: NOW - 1000 }))
  store.insertIntent(base({ id: 'f', expectedUnits: 10_000_600n, status: 'expired', expiresAt: NOW - 10_000_000 }))
  const set = store.expectedUnitsInUse('TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda', 'USDT', { now: NOW, expiredGraceMs: 1_000_000 })
  assert.deepEqual([...set].sort(), [10_000_100n, 10_000_200n, 10_000_500n])
  assert.deepEqual([...store.expectedUnitsInUse('TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda', 'USDT', { now: NOW })].sort(), [10_000_100n, 10_000_200n])
})

test('nextAddressIndex increments atomically and persists', () => {
  const store = openStore(':memory:')
  assert.equal(store.nextAddressIndex(), 0)
  assert.equal(store.nextAddressIndex(), 1)
  assert.equal(store.nextAddressIndex(), 2)
})

test('intents: pendingExpiredBefore returns only pending rows past expiry, oldest first', () => {
  const store = openStore(':memory:')
  store.insertIntent(base({ id: 'a', expiresAt: NOW - 5 }))
  store.insertIntent(base({ id: 'b', expiresAt: NOW - 10 }))
  store.insertIntent(base({ id: 'c', expiresAt: NOW + 10 }))
  store.insertIntent(base({ id: 'd', expiresAt: NOW - 10, status: 'confirming' }))
  assert.deepEqual(store.pendingExpiredBefore(NOW).map((r) => r.id), ['b', 'a'])
})

test('payments: paymentsForIntents batches many intents into one map', () => {
  const store = openStore(':memory:')
  store.insertIntent(base({ id: 'a' }))
  store.insertIntent(base({ id: 'b' }))
  const p = { txId: 'aa'.repeat(32), intentId: 'a', asset: 'USDT', from: 'TFrom', to: 'TTo', valueUnits: 5n, blockNumber: null, timestamp: NOW, confirmations: 0, confirmed: false, seenAt: NOW }
  store.upsertPayment(p)
  store.upsertPayment({ ...p, txId: 'bb'.repeat(32), intentId: 'a', timestamp: NOW + 1 })
  const map = store.paymentsForIntents(['a', 'b'])
  assert.deepEqual(map.get('a').map((x) => x.txId.slice(0, 2)), ['aa', 'bb'])
  assert.deepEqual(map.get('b'), [])
  assert.equal(store.paymentsForIntents([]).size, 0)
})

test('payments: upsert is idempotent per tx and lists by intent', () => {
  const store = openStore(':memory:')
  store.insertIntent(base())
  const p = { txId: 'aa'.repeat(32), intentId: 'pi_1', asset: 'USDT', from: 'TFrom', to: 'TTo', valueUnits: 5n, blockNumber: null, timestamp: NOW, confirmations: 0, confirmed: false, seenAt: NOW }
  store.upsertPayment(p)
  store.upsertPayment({ ...p, blockNumber: 100, confirmations: 3, confirmed: true })
  const rows = store.paymentsForIntent('pi_1')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].blockNumber, 100)
  assert.equal(rows[0].confirmed, true)
  assert.equal(rows[0].valueUnits, 5n)
})

test('webhooks: enqueue / due / update / list', () => {
  const store = openStore(':memory:')
  store.insertIntent(base())
  store.insertWebhook({ id: 'wh_1', intentId: 'pi_1', event: 'payment.paid', url: 'https://m.test/h', payload: '{"a":1}', nextAttemptAt: NOW, createdAt: NOW })
  store.insertWebhook({ id: 'wh_2', intentId: 'pi_1', event: 'payment.paid', url: 'https://m.test/h', payload: '{}', nextAttemptAt: NOW + 60_000, createdAt: NOW })
  assert.deepEqual(store.dueWebhooks(NOW).map((w) => w.id), ['wh_1'])
  store.updateWebhook('wh_1', { status: 'delivered', attempts: 1, lastStatus: 200, deliveredAt: NOW + 1, nextAttemptAt: null })
  assert.deepEqual(store.dueWebhooks(NOW + 60_000).map((w) => w.id), ['wh_2'])
  const list = store.listWebhooks({ intentId: 'pi_1' })
  assert.equal(list.length, 2)
  assert.equal(list.find((w) => w.id === 'wh_1').status, 'delivered')
  assert.equal(store.getWebhook('wh_2').payload, '{}')
})

test('stats aggregates counts and paid volume per asset', () => {
  const store = openStore(':memory:')
  store.insertIntent(base({ id: 'a', status: 'paid', receivedUnits: 10_000_000n, paidAt: NOW - 1000 }))
  store.insertIntent(base({ id: 'b', status: 'paid', asset: 'TRX', receivedUnits: 3_000_000n, paidAt: NOW - 2 * 86_400_000 }))
  store.insertIntent(base({ id: 'c', status: 'pending' }))
  store.insertIntent(base({ id: 'd', status: 'expired' }))
  const s = store.stats(NOW)
  assert.equal(s.total, 4)
  assert.equal(s.byStatus.paid, 2)
  assert.equal(s.byStatus.pending, 1)
  assert.equal(s.paidVolume.USDT, 10_000_000n)
  assert.equal(s.paidVolume.TRX, 3_000_000n)
  assert.equal(s.paid24h.count, 1)
  assert.equal(s.paid24h.USDT, 10_000_000n)
  assert.equal(s.daily.length, 14)
  assert.equal(s.daily[13].date, new Date(NOW).toISOString().slice(0, 10))
  assert.equal(s.daily[13].count, 1)
  assert.equal(s.daily[13].USDT, 10_000_000n)
  assert.equal(s.daily[11].count, 1)
  assert.equal(s.daily[11].TRX, 3_000_000n)
})

test('openStore on disk creates the file and reopens with data intact', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync('/tmp/gw-store-')
  const file = join(dir, 'nested', 'g.db')
  const s1 = openStore(file)
  s1.insertIntent(base())
  s1.close()
  const s2 = openStore(file)
  assert.equal(s2.getIntent('pi_1').reference, 'order-1')
  s2.close()
  rmSync(dir, { recursive: true, force: true })
})
