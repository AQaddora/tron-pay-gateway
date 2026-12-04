// Compile-only fixture: `npm run typecheck` fails when src/client.d.ts drifts from what a consumer writes.
import { GatewayClient, GatewayError, parseWebhook, API_KEY_RE, type PaymentIntent, type CreatedApiKey, type WebhookEvent } from '../../src/client.js'
import { verifySignature, signPayload } from '../../src/webhooks.js'

export async function consumer(baseUrl: string, apiKey: string, secret: string, rawBody: string, header: string | undefined) {
  if (!API_KEY_RE.test(apiKey)) throw new Error('scoped keys only')
  const gw = new GatewayClient({ baseUrl, apiKey, timeoutMs: 5_000 })
  const health = await gw.health()
  const network: 'mainnet' | 'nile' | 'shasta' = health.network
  const pi: PaymentIntent = await gw.payments.create({ amount: '25', asset: 'USDT', reference: 'o-{id}', successUrl: 'https://s.test/t?pi={id}' })
  const page = await gw.payments.list({ reference: pi.reference ?? undefined, status: 'pending', limit: 10 })
  const url: string = page.items[0]?.checkoutUrl ?? pi.checkoutUrl
  const events = await gw.payments.events(pi.id)
  const key: CreatedApiKey = await gw.keys.create({ name: 'a', scopes: ['payments:read'] })
  try {
    await gw.payments.waitFor(pi.id, { until: ['paid'], intervalMs: 1000, timeoutMs: 60_000 })
  } catch (e) {
    if (e instanceof GatewayError && e.code === 'timeout') return e.status
  }
  const ev: WebhookEvent = parseWebhook({ secret, header, body: rawBody })
  const ok: boolean = verifySignature({ secret, header, body: rawBody })
  const sig: string = signPayload(secret, rawBody)
  return [network, url, events.length, key.key, ev.data.id, ok, sig]
}
