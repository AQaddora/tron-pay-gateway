import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { openStore } from '../src/store.js'
import { createKeyService, SCOPES, API_KEY_RE, hashKey } from '../src/keys.js'
import { createGateway } from '../src/index.js'

const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const MASTER = 'gw_master_key_1234567890'
const NOW = 1_800_000_000_000

class FakeClient {
  network = 'nile'
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

test('key service: create returns the secret once, stores only a hash, authenticates and revokes', () => {
  const store = openStore(':memory:')
  let t = NOW
  const keys = createKeyService({ store, now: () => t })

  const created = keys.create({ name: 'store-bot', scopes: ['payments:create', 'payments:read'] })
  assert.match(created.id, /^ak_/)
  assert.match(created.key, API_KEY_RE)
  assert.equal(created.name, 'store-bot')
  assert.deepEqual(created.scopes, ['payments:create', 'payments:read'])
  assert.equal(created.prefix, created.key.slice(0, 12))
  assert.equal(created.createdAt, new Date(NOW).toISOString())
  assert.equal(created.revokedAt, null)

  // the secret never lands in the database
  const row = store.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(created.id)
  assert.equal(row.hash, hashKey(created.key))
  assert.equal(JSON.stringify(row).includes(created.key), false)

  t += 5_000
  const auth = keys.authenticate(created.key)
  assert.deepEqual(auth, { id: created.id, name: 'store-bot', scopes: ['payments:create', 'payments:read'] })
  assert.equal(keys.list()[0].lastUsedAt, new Date(NOW + 5_000).toISOString())
  assert.equal('key' in keys.list()[0], false)
  assert.equal('hash' in keys.list()[0], false)

  assert.equal(keys.authenticate('gwk_' + 'x'.repeat(40)), null)
  assert.equal(keys.authenticate(''), null)
  assert.equal(keys.authenticate(undefined), null)

  assert.equal(keys.revoke(created.id).revokedAt, new Date(NOW + 5_000).toISOString())
  assert.equal(keys.authenticate(created.key), null, 'revoked keys stop working immediately')
  assert.equal(keys.revoke(created.id).revokedAt, new Date(NOW + 5_000).toISOString(), 'revoking twice keeps the first timestamp')
  assert.equal(keys.revoke('ak_missing'), null)
})

test('key service: validates name and scopes', () => {
  const keys = createKeyService({ store: openStore(':memory:') })
  assert.throws(() => keys.create({ name: '', scopes: ['payments:read'] }), /name/)
  assert.throws(() => keys.create({ name: 'x'.repeat(101), scopes: ['payments:read'] }), /name/)
  assert.throws(() => keys.create({ name: 'ok', scopes: [] }), /scopes/)
  assert.throws(() => keys.create({ name: 'ok', scopes: 'payments:read' }), /scopes/)
  assert.throws(() => keys.create({ name: 'ok', scopes: ['payments:read', 'nope'] }), /unknown scope "nope"/)
  assert.throws(() => keys.create({ name: 'ok', scopes: ['keys:manage'] }), /unknown scope/, 'key management is master-only, not a grantable scope')
  const k = keys.create({ name: 'dup', scopes: ['payments:read', 'payments:read'] })
  assert.deepEqual(k.scopes, ['payments:read'], 'scopes are de-duplicated')
  assert.deepEqual(SCOPES, ['payments:create', 'payments:read', 'webhooks:read', 'webhooks:redeliver', 'stats:read'])
})

async function boot() {
  let t = NOW
  const gateway = createGateway({
    dbPath: ':memory:',
    apiKey: MASTER,
    webhookSecret: 'whsec_test_secret_0123456789',
    strategy: 'static',
    address: STATIC,
    client: new FakeClient(),
    publicUrl: 'https://pay.example.test',
    now: () => t,
    log: () => {},
  })
  const app = express()
  app.use('/', gateway.router)
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  const base = `http://127.0.0.1:${server.address().port}`
  const call = (key, path, init = {}) =>
    fetch(base + path, { ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json', ...(init.headers || {}) } })
  after(() => { server.close(); gateway.stop() })
  return { gateway, base, call, tick: (ms) => { t += ms } }
}

test('HTTP: the master key manages keys; scoped keys cannot', async () => {
  const { call } = await boot()
  const res = await call(MASTER, '/api/v1/keys', { method: 'POST', body: JSON.stringify({ name: 'agent', scopes: ['payments:create', 'payments:read'] }) })
  assert.equal(res.status, 201)
  const created = await res.json()
  assert.match(created.key, API_KEY_RE)

  const list = await (await call(MASTER, '/api/v1/keys')).json()
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].id, created.id)
  assert.equal('key' in list.items[0], false, 'the secret is only ever returned at creation')

  // a scoped key must not mint or list keys, whatever its scopes
  assert.equal((await call(created.key, '/api/v1/keys')).status, 403)
  assert.equal((await call(created.key, '/api/v1/keys', { method: 'POST', body: JSON.stringify({ name: 'x', scopes: ['payments:read'] }) })).status, 403)
  assert.equal((await call(created.key, `/api/v1/keys/${created.id}`, { method: 'DELETE' })).status, 403)

  const bad = await call(MASTER, '/api/v1/keys', { method: 'POST', body: JSON.stringify({ name: 'x', scopes: ['nope'] }) })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'validation_error')
  assert.equal((await call(MASTER, '/api/v1/keys/ak_missing', { method: 'DELETE' })).status, 404)
})

test('HTTP: scopes gate each endpoint; revocation is immediate', async () => {
  const { call, gateway } = await boot()
  const mk = async (scopes) => (await (await call(MASTER, '/api/v1/keys', { method: 'POST', body: JSON.stringify({ name: scopes.join('+'), scopes }) })).json()).key
  const creator = await mk(['payments:create'])
  const reader = await mk(['payments:read'])
  const hooks = await mk(['webhooks:read', 'webhooks:redeliver'])
  const stats = await mk(['stats:read'])

  const create = await call(creator, '/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '5', reference: 'ref-1', webhookUrl: 'https://m.test/h' }) })
  assert.equal(create.status, 201)
  const pi = await create.json()
  assert.equal((await call(reader, '/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '5' }) })).status, 403)

  for (const [key, path, want] of [
    [creator, `/api/v1/payments/${pi.id}`, 403],
    [creator, '/api/v1/payments', 403],
    [reader, `/api/v1/payments/${pi.id}`, 200],
    [reader, '/api/v1/payments', 200],
    [reader, `/api/v1/payments/${pi.id}/events`, 200],
    [reader, `/api/v1/payments/${pi.id}/webhooks`, 403],
    [hooks, `/api/v1/payments/${pi.id}/webhooks`, 200],
    [hooks, '/api/v1/webhooks', 200],
    [reader, '/api/v1/webhooks', 403],
    [stats, '/api/v1/stats', 200],
    [reader, '/api/v1/stats', 403],
    [MASTER, '/api/v1/stats', 200],
  ]) {
    const res = await call(key, path)
    assert.equal(res.status, want, `${path} with ${key === MASTER ? 'master' : key.slice(0, 12)}`)
    if (want === 403) {
      const body = await res.json()
      assert.equal(body.error.code, 'insufficient_scope')
      assert.match(body.error.message, /requires scope/)
    }
  }

  const whId = gateway.webhooks.enqueue(gateway.store.getIntent(pi.id), 'payment.expired')
  assert.equal((await call(reader, `/api/v1/webhooks/${whId}/redeliver`, { method: 'POST' })).status, 403)
  assert.equal((await call(hooks, `/api/v1/webhooks/${whId}/redeliver`, { method: 'POST' })).status, 200)

  const id = (await (await call(MASTER, '/api/v1/keys')).json()).items.find((k) => k.name === 'payments:read').id
  const del = await call(MASTER, `/api/v1/keys/${id}`, { method: 'DELETE' })
  assert.equal(del.status, 200)
  assert.notEqual((await del.json()).revokedAt, null)
  const after1 = await call(reader, '/api/v1/payments')
  assert.equal(after1.status, 401)
  assert.equal((await after1.json()).error.code, 'unauthorized')
  assert.equal((await call(null, '/api/v1/payments')).status, 401)
  assert.equal((await call('gwk_' + 'a'.repeat(40), '/api/v1/payments')).status, 401)
})

test('HTTP: list filters by reference', async () => {
  const { call } = await boot()
  for (const reference of ['order-1', 'order-2', 'order-1']) {
    assert.equal((await call(MASTER, '/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '1', reference }) })).status, 201)
  }
  const one = await (await call(MASTER, '/api/v1/payments?reference=order-1')).json()
  assert.equal(one.total, 2)
  assert.ok(one.items.every((i) => i.reference === 'order-1'))
  const two = await (await call(MASTER, '/api/v1/payments?reference=order-2&status=pending')).json()
  assert.equal(two.total, 1)
  const none = await (await call(MASTER, '/api/v1/payments?reference=nope')).json()
  assert.equal(none.total, 0)
  assert.equal((await call(MASTER, `/api/v1/payments?reference=${'x'.repeat(201)}`)).status, 400)
})

test('HTTP: list rejects unknown or repeated status values with 400 instead of 500; oversized bodies are 413', async () => {
  const { call } = await boot()
  for (const q of ['status=bogus', 'status=paid&status=expired', 'status[a]=b', 'reference=a&reference=b']) {
    const res = await call(MASTER, `/api/v1/payments?${q}`)
    assert.equal(res.status, 400, q)
    assert.equal((await res.json()).error.code, 'validation_error', q)
  }
  assert.equal((await call(MASTER, '/api/v1/payments?status=paid')).status, 200)
  const big = await call(MASTER, '/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '1', metadata: { pad: 'x'.repeat(70_000) } }) })
  assert.equal(big.status, 413)
  assert.equal((await big.json()).error.code, 'payload_too_large')
})
