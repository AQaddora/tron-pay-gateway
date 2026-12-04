// Public entry point. `createGateway()` wires the store, TronGrid client,
// intent service, watcher, webhook dispatcher and HTTP router together and
// returns them so a host app can mount the router and start the watcher.
import { openStore } from './store.js'
import { TronClient } from './tron/client.js'
import { createIntentService } from './intents.js'
import { createWatcher } from './watcher.js'
import { WebhookDispatcher } from './webhooks.js'
import { createRouter } from './http.js'

export { TronClient, NETWORKS } from './tron/client.js'
export { verifySignature, signPayload } from './webhooks.js'
export { ValidationError } from './intents.js'
export { toUnits, fromUnits } from './tron/amount.js'
export { isValidAddress } from './tron/address.js'
export { deriveAddress, accountXpubFromSeed } from './tron/hd.js'
export { rateLimit } from './http.js'

const MIN_SECRET_LEN = 16

/**
 * @param {object} o
 * @param {string} o.dbPath                 sqlite file (or ':memory:')
 * @param {string} o.apiKey                 merchant API key (>= 16 chars)
 * @param {string} o.webhookSecret          HMAC secret for webhook signatures (>= 16 chars)
 * @param {'hd'|'static'} [o.strategy='static']
 * @param {string} [o.xpub]                 account xpub for hd strategy
 * @param {string} [o.address]              merchant address for static strategy
 * @param {'mainnet'|'nile'|'shasta'} [o.network='mainnet']
 * @param {string} [o.tronApiKey]           TronGrid API key
 * @param {string} [o.tronBaseUrl]          custom node URL
 * @param {number} [o.requiredConfirmations=19]
 * @param {number} [o.expiryMinutes=30]
 * @param {number} [o.expiredGraceMs=86400000] how long expired intents stay watched / reserved
 * @param {string|number} [o.maxAmount]     refuse intents above this amount
 * @param {number} [o.pollIntervalMs=10000]
 * @param {string} [o.publicUrl]            absolute URL where the router is mounted (for checkoutUrl)
 * @param {{name?: string, logoUrl?: string, accent?: string, supportUrl?: string}} [o.branding]
 * @param {import('./tron/client.js').TronClient} [o.client]  injected client (tests)
 * @param {typeof fetch} [o.fetch]
 * @param {() => number} [o.now]
 * @param {(msg: string, meta?: object) => void} [o.log]
 */
export function createGateway(o = {}) {
  if (typeof o.apiKey !== 'string' || o.apiKey.length < MIN_SECRET_LEN) throw new Error(`gateway: apiKey must be at least ${MIN_SECRET_LEN} characters`)
  if (typeof o.webhookSecret !== 'string' || o.webhookSecret.length < MIN_SECRET_LEN) throw new Error(`gateway: webhookSecret must be at least ${MIN_SECRET_LEN} characters`)
  const log = o.log || ((msg, meta) => console.log(`[gateway] ${msg}`, meta ? JSON.stringify(meta) : ''))
  const now = o.now || Date.now

  const store = openStore(o.dbPath || 'data/gateway.db')
  const client = o.client || new TronClient({ network: o.network || 'mainnet', apiKey: o.tronApiKey, baseUrl: o.tronBaseUrl, fetch: o.fetch })
  const webhooks = new WebhookDispatcher({ store, secret: o.webhookSecret, fetch: o.fetch, now, client, log })
  const intents = createIntentService({
    store,
    webhooks,
    now,
    config: { strategy: o.strategy || 'static', xpub: o.xpub, address: o.address, requiredConfirmations: o.requiredConfirmations, expiryMinutes: o.expiryMinutes, expiredGraceMs: o.expiredGraceMs, maxAmount: o.maxAmount },
  })
  const watcher = createWatcher({ store, client, intents, webhooks, now, log, config: { pollIntervalMs: o.pollIntervalMs } })

  const publicUrl = (o.publicUrl || '').replace(/\/$/, '')
  const checkoutUrl = (id) => `${publicUrl}/pay/${id}`
  const branding = { name: 'TRON Pay', ...(o.branding || {}) }
  const router = createRouter({ store, client, intents, webhooks, watcher, apiKey: o.apiKey, branding, checkoutUrl, log })

  return {
    router,
    store,
    client,
    intents,
    watcher,
    webhooks,
    checkoutUrl,
    /** Begin polling the chain and delivering webhooks. */
    start() {
      watcher.start()
      log('watcher started', { network: client.network, strategy: intents.config.strategy, pollIntervalMs: watcher.config.pollIntervalMs })
      return this
    },
    async stop() {
      await watcher.stop()
      store.close()
    },
  }
}
