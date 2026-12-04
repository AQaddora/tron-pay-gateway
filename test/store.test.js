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

test('events: logEvent appends an audit row per intent and round-trips BigInt data as strings', () => {
  const store = openStore(':memory:')
  store.insertIntent(base())
  store.logEvent({ intentId: 'pi_1', type: 'payment.seen', at: NOW + 1, data: { txId: 'aa', valueUnits: 5n } })
  store.logEvent({ intentId: 'pi_1', type: 'payment.paid', at: NOW + 2 })
  const events = store.eventsForIntent('pi_1')
  assert.deepEqual(events.map((e) => [e.type, e.at]), [['payment.seen', NOW + 1], ['payment.paid', NOW + 2]])
  assert.deepEqual(events[0].data, { txId: 'aa', valueUnits: '5' })
  assert.deepEqual(events[1].data, {})
  assert.equal(events[0].intentId, 'pi_1')
  assert.deepEqual(store.eventsForIntent('nope'), [])
})

test('payments: dropped flag round-trips, is updated on upsert and can be set directly', () => {
  const store = openStore(':memory:')
  store.insertIntent(base())
  const p = { txId: 'aa'.repeat(32), intentId: 'pi_1', asset: 'USDT', from: 'TFrom', to: 'TTo', valueUnits: 1n, blockNumber: null, timestamp: NOW, confirmations: 0, confirmed: false, seenAt: NOW }
  store.upsertPayment(p)
  assert.equal(store.paymentsForIntent('pi_1')[0].dropped, false)
  store.markPaymentDropped(p.txId, true)
  assert.equal(store.paymentsForIntent('pi_1')[0].dropped, true)
  // consecutive misses are counted; the tx showing up again resets them and revives it
  assert.equal(store.bumpPaymentMisses(p.txId), 1)
  assert.equal(store.bumpPaymentMisses(p.txId), 2)
  assert.equal(store.paymentsForIntent('pi_1')[0].misses, 2)
  store.upsertPayment({ ...p, blockNumber: 5, confirmations: 3 })
  const got = store.paymentsForIntent('pi_1')[0]
  assert.equal(got.dropped, false)
  assert.equal(got.misses, 0)
  assert.equal(got.blockNumber, 5)
  // lookup by tx id spans every intent, whatever its status
  store.insertIntent(base({ id: 'pi_2', status: 'paid' }))
  store.upsertPayment({ ...p, txId: 'bb'.repeat(32), intentId: 'pi_2' })
  const byTx = store.paymentsByTxIds(['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32)])
  assert.deepEqual([...byTx.keys()].sort(), ['aa'.repeat(32), 'bb'.repeat(32)])
  assert.equal(byTx.get('bb'.repeat(32)).intentId, 'pi_2')
  assert.equal(store.paymentsByTxIds([]).size, 0)
})

test('openStore migrates a database created before the dropped column and the events table existed', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const Database = (await import('better-sqlite3')).default
  const dir = mkdtempSync(join(tmpdir(), 'gw-migrate-'))
  const file = join(dir, 'old.db')
  const old = new Database(file)
  old.exec(`
    CREATE TABLE intents (id TEXT PRIMARY KEY, status TEXT NOT NULL, asset TEXT NOT NULL, amount_units INTEGER NOT NULL, expected_units INTEGER NOT NULL,
      received_units INTEGER NOT NULL DEFAULT 0, address TEXT NOT NULL, address_index INTEGER, strategy TEXT NOT NULL, reference TEXT, description TEXT,
      metadata TEXT NOT NULL DEFAULT '{}', webhook_url TEXT, success_url TEXT, cancel_url TEXT, confirmations INTEGER NOT NULL DEFAULT 0,
      required_confirmations INTEGER NOT NULL, paid_late INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, paid_at INTEGER);
    CREATE TABLE payments (tx_id TEXT PRIMARY KEY, intent_id TEXT NOT NULL REFERENCES intents(id) ON DELETE CASCADE, asset TEXT NOT NULL, from_address TEXT NOT NULL,
      to_address TEXT NOT NULL, value_units INTEGER NOT NULL, block_number INTEGER, block_timestamp INTEGER NOT NULL, confirmations INTEGER NOT NULL DEFAULT 0,
      confirmed INTEGER NOT NULL DEFAULT 0, seen_at INTEGER NOT NULL);
    INSERT INTO intents (id, status, asset, amount_units, expected_units, address, strategy, required_confirmations, created_at, updated_at, expires_at)
      VALUES ('pi_old', 'confirming', 'USDT', 1, 1, 'T1', 'static', 19, 1, 1, 2);
    INSERT INTO payments (tx_id, intent_id, asset, from_address, to_address, value_units, block_timestamp, seen_at) VALUES ('tx1', 'pi_old', 'USDT', 'a', 'b', 1, 1, 1);
  `)
  old.close()
  const store = openStore(file)
  try {
    assert.equal(store.paymentsForIntent('pi_old')[0].dropped, false)
    assert.equal(store.paymentsForIntent('pi_old')[0].misses, 0)
    store.logEvent({ intentId: 'pi_old', type: 'payment.confirming', at: 3 })
    assert.equal(store.eventsForIntent('pi_old').length, 1)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
