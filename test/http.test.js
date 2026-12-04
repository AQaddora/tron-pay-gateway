import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createGateway } from '../src/index.js'

const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const API_KEY = 'gw_test_key_1234567890'

class FakeClient {
  network = 'nile'
  usdtContract = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
  txUrl(id) { return `https://nile.tronscan.org/#/transaction/${id}` }
  addressUrl(a) { return `https://nile.tronscan.org/#/address/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

async function boot(over = {}) {
  const gateway = createGateway({
    dbPath: ':memory:',
    apiKey: API_KEY,
    webhookSecret: 'whsec_test_secret_0123456789',
    strategy: 'static',
    address: STATIC,
    client: new FakeClient(),
    publicUrl: 'https://pay.example.test/gw',
    branding: { name: 'Demo Shop', accent: '#c41e3a' },
    log: () => {},
    ...over,
  })
  const app = express()
  app.use('/gw', gateway.router)
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  const base = `http://127.0.0.1:${server.address().port}/gw`
  const api = (path, init = {}) =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json', ...(init.headers || {}) } })
  after(() => { server.close(); gateway.stop() })
  return { gateway, base, api }
}

test('health is public and reports network + watcher stats', async () => {
  const { base } = await boot()
  const res = await fetch(`${base}/health`)
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.ok, true)
  assert.equal(json.network, 'nile')
  assert.equal(json.strategy, 'static')
  assert.equal(typeof json.watcher.ticks, 'number')
})

test('merchant API requires a valid key', async () => {
  const { base } = await boot()
  assert.equal((await fetch(`${base}/api/v1/payments`)).status, 401)
  assert.equal((await fetch(`${base}/api/v1/payments`, { headers: { authorization: 'Bearer nope' } })).status, 401)
  assert.equal((await fetch(`${base}/api/v1/payments`, { headers: { 'x-api-key': API_KEY } })).status, 200)
})

test('create -> fetch -> list -> public view -> qr -> checkout page', async () => {
  const { base, api } = await boot()
  const create = await api('/api/v1/payments', {
    method: 'POST',
    body: JSON.stringify({ amount: '25', asset: 'USDT', reference: 'order-7', description: 'Consulting hour', metadata: { email: 'a@b.c' }, webhookUrl: 'https://merchant.test/hook', successUrl: 'https://merchant.test/thanks' }),
  })
  assert.equal(create.status, 201)
  const pi = await create.json()
  assert.match(pi.id, /^pi_/)
  assert.equal(pi.object, 'payment_intent')
  assert.equal(pi.amount, '25')
  assert.equal(pi.address, STATIC)
  assert.equal(pi.network, 'nile')
  assert.equal(pi.checkoutUrl, `https://pay.example.test/gw/pay/${pi.id}`)
  assert.deepEqual(pi.payments, [])

  const get = await api(`/api/v1/payments/${pi.id}`)
  assert.equal(get.status, 200)
  const full = await get.json()
  assert.equal(full.reference, 'order-7')
  assert.deepEqual(full.events, [], 'audit trail is exposed to the merchant')
  assert.equal((await api(`/api/v1/payments/${pi.id}/events`)).status, 200)
  assert.deepEqual(await (await api(`/api/v1/payments/${pi.id}/events`)).json(), { items: [] })
  assert.equal((await api('/api/v1/payments/pi_missing')).status, 404)

  const list = await (await api('/api/v1/payments?status=pending&limit=10')).json()
  assert.equal(list.total, 1)
  assert.equal(list.items[0].id, pi.id)

  const pub = await fetch(`${base}/api/v1/public/payments/${pi.id}`)
  assert.equal(pub.status, 200)
  assert.equal(pub.headers.get('access-control-allow-origin'), '*')
  const pj = await pub.json()
  assert.equal(pj.amount, '25')
  assert.equal(pj.exactAmountRequired, true)
  assert.equal(pj.branding.name, 'Demo Shop')
  assert.equal(pj.successUrl, 'https://merchant.test/thanks')
  assert.equal('webhookUrl' in pj, false)
  assert.equal('metadata' in pj, false)
  assert.equal((await fetch(`${base}/api/v1/public/payments/pi_missing`)).status, 404)

  const qr = await fetch(`${base}/pay/${pi.id}/qr.svg`)
  assert.equal(qr.status, 200)
  assert.match(qr.headers.get('content-type'), /image\/svg\+xml/)
  assert.match(await qr.text(), /<svg/)

  const page = await fetch(`${base}/pay/${pi.id}`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const html = await page.text()
  assert.match(html, /<title>/)
  assert.match(html, new RegExp(pi.id))
  assert.equal((await fetch(`${base}/pay/pi_missing`)).status, 404)
})

test('validation errors are 400 with a field', async () => {
  const { api } = await boot()
  const res = await api('/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '-3' }) })
  assert.equal(res.status, 400)
  const json = await res.json()
  assert.equal(json.error.code, 'validation_error')
  assert.equal(json.error.field, 'amount')
  const bad = await api('/api/v1/payments', { method: 'POST', body: '{not json' })
  assert.equal(bad.status, 400)
})

test('webhook deliveries can be listed and redelivered; stats endpoint renders amounts as strings', async () => {
  const { gateway, api } = await boot()
  const pi = await (await api('/api/v1/payments', { method: 'POST', body: JSON.stringify({ amount: '1', webhookUrl: 'https://merchant.test/hook' }) })).json()
  const intent = gateway.store.getIntent(pi.id)
  gateway.store.updateIntent(pi.id, { status: 'paid', receivedUnits: 1_000_000n, paidAt: Date.now() })
  const whId = gateway.webhooks.enqueue(gateway.store.getIntent(pi.id), 'payment.paid')
  gateway.store.updateWebhook(whId, { status: 'failed', attempts: 8, nextAttemptAt: null })

  const list = await (await api(`/api/v1/payments/${pi.id}/webhooks`)).json()
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].status, 'failed')
  assert.equal(list.items[0].event, 'payment.paid')
  assert.equal(JSON.parse(list.items[0].payload).data.id, intent.id)

  const re = await api(`/api/v1/webhooks/${whId}/redeliver`, { method: 'POST' })
  assert.equal(re.status, 200)
  assert.equal((await re.json()).status, 'pending')
  assert.equal((await api('/api/v1/webhooks/wh_nope/redeliver', { method: 'POST' })).status, 404)

  const all = await (await api('/api/v1/webhooks?limit=5')).json()
  assert.equal(all.items.length, 1)

  const stats = await (await api('/api/v1/stats')).json()
  assert.equal(stats.total, 1)
  assert.equal(stats.byStatus.paid, 1)
  assert.equal(stats.paidVolume.USDT, '1')
  assert.equal(stats.paid24h.count, 1)
  assert.equal(stats.network, 'nile')
  assert.equal(stats.daily.length, 14)
  assert.equal(stats.daily.at(-1).USDT, '1')
})

test('dashboard shell and assets are served; unknown routes 404 as JSON under /api', async () => {
  const { base } = await boot()
  const dash = await fetch(`${base}/dashboard`)
  assert.equal(dash.status, 200)
  assert.match(await dash.text(), /dashboard/i)
  const css = await fetch(`${base}/assets/gateway.css`)
  assert.equal(css.status, 200)
  const missing = await fetch(`${base}/api/v1/nothing`, { headers: { authorization: `Bearer ${API_KEY}` } })
  assert.equal(missing.status, 404)
  assert.equal((await missing.json()).error.code, 'not_found')
})

test('optionsFromEnv maps the documented variables and infers hd from an xpub', async () => {
  const { optionsFromEnv } = await import('../src/index.js')
  const o = optionsFromEnv({ GATEWAY_API_KEY: 'k'.repeat(20), GATEWAY_WEBHOOK_SECRET: 's'.repeat(20), GATEWAY_XPUB: 'xpub6abc', TRON_NETWORK: 'nile', GATEWAY_EXPIRED_GRACE_HOURS: '2', GATEWAY_BRAND_NAME: 'Shop' }, { root: '/srv', mount: '/pay', port: 4000 })
  assert.equal(o.strategy, 'hd')
  assert.equal(o.dbPath, '/srv/data/gateway.db')
  assert.equal(o.network, 'nile')
  assert.equal(o.expiredGraceMs, 2 * 3_600_000)
  assert.equal(o.publicUrl, 'http://localhost:4000/pay')
  assert.equal(o.branding.name, 'Shop')
  assert.equal(o.requiredConfirmations, 19)
  assert.equal(optionsFromEnv({}, { mount: '/' }).publicUrl, 'http://localhost:3100')
})

test('createGateway refuses to start without secrets', () => {
  assert.throws(() => createGateway({ dbPath: ':memory:', webhookSecret: 'x', strategy: 'static', address: STATIC, client: new FakeClient() }), /apiKey/)
  assert.throws(() => createGateway({ dbPath: ':memory:', apiKey: 'x'.repeat(20), strategy: 'static', address: STATIC, client: new FakeClient() }), /webhookSecret/)
  assert.throws(() => createGateway({ dbPath: ':memory:', apiKey: 'short', webhookSecret: 'x'.repeat(20), strategy: 'static', address: STATIC, client: new FakeClient() }), /apiKey/)
})

test('watcher never spins: a missing or invalid poll interval falls back to the 10 s default', async () => {
  const { gateway } = await boot() // boot() passes no pollIntervalMs, like the README example
  assert.equal(gateway.watcher.config.pollIntervalMs, 10_000)
  const { optionsFromEnv } = await import('../src/index.js')
  const bad = createGateway({ dbPath: ':memory:', apiKey: API_KEY, webhookSecret: 'whsec_test_secret_0123456789', strategy: 'static', address: STATIC, client: new FakeClient(), log: () => {}, pollIntervalMs: optionsFromEnv({ GATEWAY_POLL_INTERVAL_MS: 'abc' }).pollIntervalMs })
  assert.equal(bad.watcher.config.pollIntervalMs, 10_000)
  await bad.stop()
})
