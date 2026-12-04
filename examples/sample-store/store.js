// The smallest honest store: a catalogue, a checkout that creates a payment
// intent through the SDK, a signed-webhook receiver, and an order endpoint
// that reads payment state live from the gateway. ~80 lines, one dependency
// (express) besides the gateway client. Run it with `node server.js`
// (see README.md) or import createStore() in a test.
import express from 'express'
import { randomUUID } from 'node:crypto'
import { GatewayClient, GatewayError, parseWebhook, API_KEY_RE } from 'tron-pay-gateway/client'

export const PRODUCTS = [
  { id: 'hat', name: 'Wool hat', priceUsdt: '25' },
  { id: 'pin', name: 'Enamel pin', priceUsdt: '4.5' },
]

/**
 * @param {object} o
 * @param {string} o.gatewayUrl      where the gateway is mounted, e.g. https://api.example.com/pay
 * @param {string} o.apiKey          a scoped key: payments:create + payments:read
 * @param {string} o.webhookSecret   GATEWAY_WEBHOOK_SECRET of that gateway
 * @param {string|(() => string)} o.siteOrigin  this store's public origin (success URL + webhook URL are built from it)
 * @param {string} [o.expectNetwork] refuse to serve if the gateway is on another network
 * @param {typeof fetch} [o.fetch]
 */
export async function createStore({ gatewayUrl, apiKey, webhookSecret, siteOrigin, expectNetwork, fetch: fetchImpl }) {
  if (!API_KEY_RE.test(apiKey || '')) throw new Error('apiKey must be a scoped key (gwk_…); a store never holds the master key')
  const origin = typeof siteOrigin === 'function' ? siteOrigin : () => siteOrigin
  const gw = new GatewayClient({ baseUrl: gatewayUrl, apiKey, fetch: fetchImpl })
  const health = await gw.health()
  if (expectNetwork && health.network !== expectNetwork) throw new Error(`gateway is on ${health.network}, expected ${expectNetwork}`)

  /** @type {Map<string, { orderId: string, productId: string, intentId: string, paidAt: string|null }>} keyed by orderId — your database */
  const orders = new Map()
  const seenDeliveries = new Set() // webhook idempotency

  const app = express()
  app.get('/products', (_req, res) => res.json({ network: health.network, products: PRODUCTS }))

  app.post('/checkout', express.json(), async (req, res, next) => {
    const product = PRODUCTS.find((p) => p.id === req.body?.productId)
    if (!product) return res.status(400).json({ error: 'unknown_product' })
    const orderId = randomUUID()
    try {
      const pi = await gw.payments.create({
        amount: product.priceUsdt,
        asset: 'USDT',
        reference: orderId,
        description: product.name,
        metadata: { productId: product.id },
        successUrl: `${origin()}/thanks?order=${orderId}`,
        cancelUrl: `${origin()}/`,
        webhookUrl: `${origin()}/hooks/tron`,
      })
      orders.set(orderId, { orderId, productId: product.id, intentId: pi.id, paidAt: null })
      res.status(201).json({ orderId, checkoutUrl: pi.checkoutUrl, amount: pi.expectedAmount, asset: pi.asset })
    } catch (err) {
      if (err instanceof GatewayError && err.status === 400) return res.status(400).json({ error: err.code, message: err.message })
      next(err)
    }
  })

  // Raw body: the signature covers the exact bytes the gateway sent.
  app.post('/hooks/tron', express.raw({ type: 'application/json' }), async (req, res, next) => {
    let event
    try {
      event = parseWebhook({ secret: webhookSecret, header: req.get('x-tron-gateway-signature'), body: req.body.toString('utf8') })
    } catch (err) {
      if (err instanceof GatewayError && err.code === 'bad_signature') return res.status(400).json({ error: 'bad_signature' })
      return next(err)
    }
    const deliveryId = req.get('x-tron-gateway-delivery') || event.id
    if (seenDeliveries.has(deliveryId)) return res.json({ ok: true, duplicate: true })
    seenDeliveries.add(deliveryId)
    if (seenDeliveries.size > 10_000) seenDeliveries.delete(seenDeliveries.values().next().value) // oldest first; a real store persists this
    try {
      if (event.type === 'payment.paid') {
        // Fulfil from the API's view of the intent, not from the webhook body alone.
        const fresh = await gw.payments.get(event.data.id)
        const order = orders.get(fresh.reference)
        if (fresh.status === 'paid' && order && !order.paidAt) order.paidAt = fresh.paidAt
      }
      res.json({ ok: true })
    } catch (err) {
      seenDeliveries.delete(deliveryId) // let the gateway retry
      next(err)
    }
  })

  // Receipt for the thank-you page: payment state is read live, never mirrored.
  app.get('/orders/:id', async (req, res, next) => {
    const order = orders.get(req.params.id)
    if (!order) return res.status(404).json({ error: 'not_found' })
    try {
      const pi = await gw.payments.get(order.intentId)
      res.json({ orderId: order.orderId, productId: order.productId, status: pi.status, paidAt: order.paidAt, confirmations: pi.confirmations, requiredConfirmations: pi.requiredConfirmations, checkoutUrl: pi.checkoutUrl })
    } catch (err) {
      next(err)
    }
  })

  // Reconciliation: the create response was lost, or someone asks "did order X ever get paid?"
  app.get('/orders/:id/reconcile', async (req, res, next) => {
    try {
      const { items } = await gw.payments.list({ reference: req.params.id })
      res.json({ orderId: req.params.id, intents: items.map((i) => ({ id: i.id, status: i.status, paidAt: i.paidAt })) })
    } catch (err) {
      next(err)
    }
  })

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error('[store]', err.message)
    res.status(502).json({ error: 'gateway_error' })
  })

  return { app, orders, gw }
}
