import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createGateway, signPayload } from '../src/index.js'
import { createStore, PRODUCTS } from '../examples/sample-store/store.js'

const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const SECRET = 'whsec_sample_store_0123456789'
class FakeClient {
  network = 'nile'
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })

async function boot() {
  const gateway = createGateway({ dbPath: ':memory:', apiKey: 'm'.repeat(24), webhookSecret: SECRET, strategy: 'static', address: STATIC, client: new FakeClient(), publicUrl: 'https://pay.example.test', log: () => {} })
  const gwApp = express()
  gwApp.use('/', gateway.router)
  const gwServer = await listen(gwApp)
  const gatewayUrl = `http://127.0.0.1:${gwServer.address().port}`
  const key = gateway.keys.create({ name: 'sample-store', scopes: ['payments:create', 'payments:read'] }).key

  const storeServer = await listen(express())
  const siteOrigin = `http://127.0.0.1:${storeServer.address().port}`
  storeServer.close()
  const store = await createStore({ gatewayUrl, apiKey: key, webhookSecret: SECRET, siteOrigin, expectNetwork: 'nile' })
  const site = await new Promise((resolve) => { const s = store.app.listen(new URL(siteOrigin).port, () => resolve(s)) })
  after(() => { gwServer.close(); site.close(); gateway.stop() })
  return { gateway, store, siteOrigin, gatewayUrl }
}

test('sample store: checkout creates an intent with a scoped key; receipt reads status live', async () => {
  const { gateway, siteOrigin } = await boot()
  assert.equal((await (await fetch(`${siteOrigin}/products`)).json()).products.length, PRODUCTS.length)

  const res = await fetch(`${siteOrigin}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'hat' }) })
  assert.equal(res.status, 201)
  const { orderId, checkoutUrl, amount } = await res.json()
  assert.match(checkoutUrl, /^https:\/\/pay\.example\.test\/pay\/pi_/)
  assert.equal(amount, '25')
  const intent = gateway.store.listIntents({ reference: orderId })[0]
  assert.equal(intent.webhookUrl, `${siteOrigin}/hooks/tron`)
  assert.equal(intent.successUrl, `${siteOrigin}/thanks?order=${orderId}`)
  assert.deepEqual(intent.metadata, { productId: 'hat' })

  const receipt = await (await fetch(`${siteOrigin}/orders/${orderId}`)).json()
  assert.equal(receipt.status, 'pending')
  assert.equal(receipt.paidAt, null)
  assert.equal((await fetch(`${siteOrigin}/orders/nope`)).status, 404)
  assert.equal((await fetch(`${siteOrigin}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"productId":"x"}' })).status, 400)

  const rec = await (await fetch(`${siteOrigin}/orders/${orderId}/reconcile`)).json()
  assert.equal(rec.intents.length, 1)
  assert.equal(rec.intents[0].id, intent.id)
})

test('sample store: webhook is verified on raw bytes, deduped, and fulfils only from the API view', async () => {
  const { gateway, store, siteOrigin } = await boot()
  const { orderId } = await (await fetch(`${siteOrigin}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'pin' }) })).json()
  const intentId = store.orders.get(orderId).intentId

  // A forged "paid" event: right shape, wrong secret → rejected, order untouched.
  const forged = JSON.stringify({ id: 'evt_x', object: 'event', type: 'payment.paid', created: new Date().toISOString(), data: { id: intentId, reference: orderId, status: 'paid' } })
  const bad = await fetch(`${siteOrigin}/hooks/tron`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tron-gateway-signature': signPayload('attacker-secret-0123456789', forged), 'x-tron-gateway-delivery': 'wh_forged' }, body: forged })
  assert.equal(bad.status, 400)
  assert.equal(store.orders.get(orderId).paidAt, null)

  // A correctly signed "paid" event while the gateway still says pending → verified, but not fulfilled.
  const premature = await fetch(`${siteOrigin}/hooks/tron`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tron-gateway-signature': signPayload(SECRET, forged), 'x-tron-gateway-delivery': 'wh_premature' }, body: forged })
  assert.equal(premature.status, 200)
  assert.equal(store.orders.get(orderId).paidAt, null, 'the webhook body alone never fulfils')

  // The real thing: the gateway marks it paid and delivers its own signed webhook.
  const paidAt = Date.now()
  gateway.store.updateIntent(intentId, { status: 'paid', receivedUnits: 4_500_000n, paidAt })
  const whId = gateway.webhooks.enqueue(gateway.store.getIntent(intentId), 'payment.paid')
  const summary = await gateway.webhooks.deliverDue()
  assert.equal(summary.delivered, 1)
  assert.equal(store.orders.get(orderId).paidAt, new Date(paidAt).toISOString())

  // Redelivery of the same delivery id is a no-op.
  const w = gateway.store.getWebhook(whId)
  const dup = await fetch(`${siteOrigin}/hooks/tron`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tron-gateway-signature': signPayload(SECRET, w.payload), 'x-tron-gateway-delivery': whId }, body: w.payload })
  assert.deepEqual(await dup.json(), { ok: true, duplicate: true })

  const receipt = await (await fetch(`${siteOrigin}/orders/${orderId}`)).json()
  assert.equal(receipt.status, 'paid')
})

test('sample store: refuses to start on the wrong network', async () => {
  const { gatewayUrl } = await boot()
  await assert.rejects(createStore({ gatewayUrl, apiKey: 'x', webhookSecret: SECRET, siteOrigin: 'http://s.test', expectNetwork: 'mainnet' }), /gateway is on nile/)
})
