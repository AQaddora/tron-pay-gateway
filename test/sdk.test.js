import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createGateway, signPayload } from '../src/index.js'
import { GatewayClient, GatewayError, parseWebhook, verifySignature } from '../src/client.js'

const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const MASTER = 'gw_master_key_1234567890'
const SECRET = 'whsec_test_secret_0123456789'

class FakeClient {
  network = 'nile'
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

async function boot() {
  const gateway = createGateway({ dbPath: ':memory:', apiKey: MASTER, webhookSecret: SECRET, strategy: 'static', address: STATIC, client: new FakeClient(), publicUrl: 'https://pay.example.test/gw', log: () => {} })
  const app = express()
  app.use('/gw', gateway.router)
  app.get('/hang', () => {}) // never answers
  app.get('/html', (_req, res) => res.status(502).send('<html>bad gateway</html>'))
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  const origin = `http://127.0.0.1:${server.address().port}`
  after(() => { server.close(); gateway.stop() })
  return { gateway, origin, base: `${origin}/gw` }
}

test('client: create, get, list (with reference filter), events, stats, health, public view', async () => {
  const { base } = await boot()
  const gw = new GatewayClient({ baseUrl: base + '/', apiKey: MASTER }) // trailing slash tolerated

  const pi = await gw.payments.create({ amount: '25', asset: 'USDT', reference: 'order-{id}', description: 'Hour', metadata: { sku: 'h1' }, successUrl: 'https://shop.test/thanks?pi={id}' })
  assert.match(pi.id, /^pi_/)
  assert.equal(pi.object, 'payment_intent')
  assert.equal(pi.reference, `order-${pi.id}`)
  assert.equal(pi.checkoutUrl, `https://pay.example.test/gw/pay/${pi.id}`)
  assert.equal(pi.network, 'nile')

  const full = await gw.payments.get(pi.id)
  assert.equal(full.id, pi.id)
  assert.deepEqual(full.events, [])
  assert.deepEqual(await gw.payments.events(pi.id), [])

  await gw.payments.create({ amount: 1, reference: 'other' })
  const page = await gw.payments.list({ reference: `order-${pi.id}` })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].id, pi.id)
  const all = await gw.payments.list({ limit: 1 })
  assert.equal(all.total, 2)
  assert.equal(all.items.length, 1)
  assert.equal(all.limit, 1)

  const stats = await gw.stats()
  assert.equal(stats.total, 2)
  assert.equal(stats.network, 'nile')

  const health = await gw.health()
  assert.equal(health.ok, true)
  assert.equal(health.network, 'nile')

  const pub = await gw.publicPayment(pi.id)
  assert.equal(pub.id, pi.id)
  assert.equal('metadata' in pub, false)
})

test('client: errors are GatewayError with status, code and field', async () => {
  const { base } = await boot()
  const gw = new GatewayClient({ baseUrl: base, apiKey: MASTER })

  await assert.rejects(gw.payments.create({ amount: '-1' }), (err) => {
    assert.ok(err instanceof GatewayError)
    assert.equal(err.status, 400)
    assert.equal(err.code, 'validation_error')
    assert.equal(err.field, 'amount')
    assert.match(err.message, /amount/)
    return true
  })
  await assert.rejects(gw.payments.get('pi_0000000000000000'), (err) => err.status === 404 && err.code === 'not_found')
  await assert.rejects(gw.payments.get('not-an-id'), (err) => err.status === 404)

  const wrong = new GatewayClient({ baseUrl: base, apiKey: 'nope' })
  await assert.rejects(wrong.payments.list(), (err) => err.status === 401 && err.code === 'unauthorized')

  const anonymous = new GatewayClient({ baseUrl: base })
  assert.equal((await anonymous.health()).ok, true, 'public endpoints need no key')
  await assert.rejects(anonymous.payments.list(), (err) => err instanceof GatewayError && err.code === 'missing_api_key' && err.status === null)
})

test('client: scoped keys surface insufficient_scope; key management via the SDK', async () => {
  const { base } = await boot()
  const master = new GatewayClient({ baseUrl: base, apiKey: MASTER })
  const minted = await master.keys.create({ name: 'agent', scopes: ['payments:create', 'payments:read'] })
  assert.match(minted.key, /^gwk_/)
  assert.equal((await master.keys.list()).length, 1)

  const agent = new GatewayClient({ baseUrl: base, apiKey: minted.key })
  const pi = await agent.payments.create({ amount: '2' })
  assert.equal((await agent.payments.get(pi.id)).id, pi.id)
  await assert.rejects(agent.stats(), (err) => err.status === 403 && err.code === 'insufficient_scope')
  await assert.rejects(agent.keys.list(), (err) => err.status === 403)
  await assert.rejects(agent.webhooks.list(), (err) => err.status === 403)

  const revoked = await master.keys.revoke(minted.id)
  assert.notEqual(revoked.revokedAt, null)
  await assert.rejects(agent.payments.get(pi.id), (err) => err.status === 401)
})

test('client: webhook deliveries list/redeliver and the webhook helpers', async () => {
  const { base, gateway } = await boot()
  const gw = new GatewayClient({ baseUrl: base, apiKey: MASTER })
  const pi = await gw.payments.create({ amount: '1', webhookUrl: 'https://m.test/hook' })
  const whId = gateway.webhooks.enqueue(gateway.store.getIntent(pi.id), 'payment.expired')

  const forIntent = await gw.payments.webhooks(pi.id)
  assert.equal(forIntent[0].id, whId)
  assert.equal((await gw.webhooks.list({ limit: 10 }))[0].id, whId)
  assert.equal((await gw.webhooks.redeliver(whId)).status, 'pending')

  const body = gateway.store.getWebhook(whId).payload
  const header = signPayload(SECRET, body)
  assert.equal(verifySignature({ secret: SECRET, header, body }), true)
  const event = parseWebhook({ secret: SECRET, header, body })
  assert.equal(event.type, 'payment.expired')
  assert.equal(event.data.id, pi.id)
  assert.throws(() => parseWebhook({ secret: 'other-secret-0123456789', header, body }), (err) => err instanceof GatewayError && err.code === 'bad_signature')
  assert.throws(() => parseWebhook({ secret: SECRET, header, body: body + ' ' }), /signature/)
  assert.throws(() => parseWebhook({ secret: SECRET, header: undefined, body }), /signature/)
})

test('client: waitFor polls until a wanted status and gives up on timeout', async () => {
  const { base, gateway } = await boot()
  const gw = new GatewayClient({ baseUrl: base, apiKey: MASTER })
  const pi = await gw.payments.create({ amount: '1' })
  setTimeout(() => gateway.store.updateIntent(pi.id, { status: 'paid', receivedUnits: 1_000_000n, paidAt: Date.now() }), 30)
  const paid = await gw.payments.waitFor(pi.id, { intervalMs: 10, timeoutMs: 5_000 })
  assert.equal(paid.status, 'paid')

  const pi2 = await gw.payments.create({ amount: '1' })
  await assert.rejects(gw.payments.waitFor(pi2.id, { intervalMs: 5, timeoutMs: 30 }), (err) => err instanceof GatewayError && err.code === 'timeout')
  const confirming = await gw.payments.waitFor(pi2.id, { until: ['pending'], intervalMs: 5, timeoutMs: 100 })
  assert.equal(confirming.status, 'pending')
})

test('client: request timeout and non-JSON answers become GatewayError', async () => {
  const { origin } = await boot()
  const hanging = new GatewayClient({ baseUrl: origin, apiKey: MASTER, timeoutMs: 50 })
  // the probe hits <baseUrl>/health → /health does not exist here, so point a client at paths that misbehave instead:
  await assert.rejects(hanging.request('GET', '/hang'), (err) => err instanceof GatewayError && err.code === 'timeout')
  const html = new GatewayClient({ baseUrl: origin, apiKey: MASTER })
  await assert.rejects(html.request('GET', '/html'), (err) => err instanceof GatewayError && err.status === 502 && err.code === 'bad_response')
  const down = new GatewayClient({ baseUrl: 'http://127.0.0.1:9', apiKey: MASTER })
  await assert.rejects(down.health(), (err) => err instanceof GatewayError && err.code === 'network_error')
  assert.throws(() => new GatewayClient({}), /baseUrl/)
})

test('client: waitFor honours an AbortSignal and leaves no listeners behind', async () => {
  const { base } = await boot()
  const gw = new GatewayClient({ baseUrl: base, apiKey: MASTER })
  const pi = await gw.payments.create({ amount: '1' })
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(gw.payments.waitFor(pi.id, { signal: pre.signal, intervalMs: 5 }), (err) => err.code === 'aborted')

  const warnings = []
  const onWarning = (w) => warnings.push(w.name)
  process.on('warning', onWarning)
  const ac = new AbortController()
  const p = gw.payments.waitFor(pi.id, { signal: ac.signal, intervalMs: 2, timeoutMs: 5_000 })
  await new Promise((r) => setTimeout(r, 80)) // dozens of polls
  ac.abort()
  await assert.rejects(p, (err) => err.code === 'aborted')
  await new Promise((r) => setImmediate(r))
  process.off('warning', onWarning)
  assert.equal(warnings.includes('MaxListenersExceededWarning'), false)
})
