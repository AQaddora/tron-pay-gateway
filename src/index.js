// Public entry point. `createGateway()` wires the store, TronGrid client,
// intent service, watcher, webhook dispatcher and HTTP router together and
// returns them so a host app can mount the router and start the watcher.
import { openStore } from './store.js'
import { TronClient } from './tron/client.js'
import { createIntentService } from './intents.js'
import { createWatcher } from './watcher.js'
import { WebhookDispatcher } from './webhooks.js'
import { createRouter } from './http.js'
import { createKeyService } from './keys.js'

export { TronClient, NETWORKS } from './tron/client.js'
export { verifySignature, signPayload } from './webhooks.js'
export { ValidationError, ID_TOKEN } from './intents.js'
export { toUnits, fromUnits } from './tron/amount.js'
export { isValidAddress } from './tron/address.js'
export { deriveAddress, accountXpubFromSeed } from './tron/hd.js'
export { rateLimit } from './http.js'
export { INTENT_ID_RE, WEBHOOK_ID_RE, API_KEY_RE, INTENT_STATUSES } from './ids.js'
export { SCOPES } from './keys.js'
export { intentToJSON, intentToPublicJSON, eventToJSON } from './serialize.js'

const MIN_SECRET_LEN = 16
/** `openssl rand -hex 24` gives 48; anything under this is accepted but called out at startup. */
const RECOMMENDED_SECRET_LEN = 32

/** Express `trust proxy` value from GATEWAY_TRUST_PROXY: a hop count, `false`, or one of Express's named presets. Default: one proxy (docs/DEPLOY.md). Used by bin/server.js. */
export function trustProxyFromEnv(value) {
  if (value === undefined || value === '') return 1
  if (value === 'false') return false
  return /^\d+$/.test(value) ? Number(value) : value
}

/**
 * Map the documented GATEWAY_* / TRON_* environment variables (see .env.example)
 * to createGateway() options. Shared by the standalone server and host apps.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ root?: string, mount?: string, port?: number|string }} [o]
 *   root  directory for the default sqlite file (<root>/data/gateway.db)
 *   mount path prefix the router is mounted under ('' or '/pay')
 */
export function optionsFromEnv(env = process.env, { root = process.cwd(), mount = '', port = env.PORT || 3100 } = {}) {
  const num = (v, d) => (v === undefined || v === '' ? d : Number(v))
  const flag = (name) => {
    const v = env[name]
    if (v === undefined || v === '') return undefined
    if (['true', '1', 'yes'].includes(v)) return true
    if (['false', '0', 'no'].includes(v)) return false
    throw new Error(`gateway: ${name} must be true or false, got "${v}"`)
  }
  const prefix = mount === '/' ? '' : mount
  return {
    dbPath: env.GATEWAY_DB_PATH || `${root}/data/gateway.db`,
    apiKey: env.GATEWAY_API_KEY,
    webhookSecret: env.GATEWAY_WEBHOOK_SECRET,
    strategy: env.GATEWAY_STRATEGY || (env.GATEWAY_XPUB ? 'hd' : 'static'),
    xpub: env.GATEWAY_XPUB,
    address: env.GATEWAY_ADDRESS,
    network: env.TRON_NETWORK || 'mainnet',
    tronApiKey: env.TRON_API_KEY,
    tronBaseUrl: env.TRON_BASE_URL,
    requiredConfirmations: num(env.GATEWAY_REQUIRED_CONFIRMATIONS, 19),
    expiryMinutes: num(env.GATEWAY_EXPIRY_MINUTES, 30),
    expiredGraceMs: num(env.GATEWAY_EXPIRED_GRACE_HOURS, 24) * 3_600_000,
    maxAmount: env.GATEWAY_MAX_AMOUNT || undefined,
    pollIntervalMs: num(env.GATEWAY_POLL_INTERVAL_MS, 10_000),
    allowPrivateWebhookUrls: flag('GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS'),
    publicUrl: env.GATEWAY_PUBLIC_URL || `http://localhost:${port}${prefix}`,
    branding: {
      name: env.GATEWAY_BRAND_NAME || 'TRON Pay',
      logoUrl: env.GATEWAY_BRAND_LOGO_URL || undefined,
      accent: env.GATEWAY_BRAND_ACCENT || undefined,
      supportUrl: env.GATEWAY_SUPPORT_URL || undefined,
    },
  }
}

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
 * @param {boolean} [o.allowPrivateWebhookUrls] accept webhookUrl on loopback/private/link-local hosts; default: only off mainnet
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
  for (const [name, value] of [['apiKey', o.apiKey], ['webhookSecret', o.webhookSecret]]) {
    if (value.length < RECOMMENDED_SECRET_LEN) log(`warning: ${name} is shorter than ${RECOMMENDED_SECRET_LEN} characters; generate one with: openssl rand -hex 24`)
  }

  const store = openStore(o.dbPath || 'data/gateway.db')
  const client = o.client || new TronClient({ network: o.network || 'mainnet', apiKey: o.tronApiKey, baseUrl: o.tronBaseUrl, fetch: o.fetch })
  const webhooks = new WebhookDispatcher({ store, secret: o.webhookSecret, fetch: o.fetch, now, client, log })
  const intents = createIntentService({
    store,
    webhooks,
    now,
    config: {
      strategy: o.strategy || 'static',
      xpub: o.xpub,
      address: o.address,
      requiredConfirmations: o.requiredConfirmations,
      expiryMinutes: o.expiryMinutes,
      expiredGraceMs: o.expiredGraceMs,
      maxAmount: o.maxAmount,
      // Real money: a stolen scoped key must not turn the gateway into a scanner of the host's network. Testnets keep local development working.
      allowPrivateWebhookUrls: o.allowPrivateWebhookUrls ?? client.network !== 'mainnet',
    },
  })
  const watcher = createWatcher({ store, client, intents, webhooks, now, log, config: { pollIntervalMs: o.pollIntervalMs } })
  const keys = createKeyService({ store, now })

  const publicUrl = (o.publicUrl || '').replace(/\/$/, '')
  const checkoutUrl = (id) => `${publicUrl}/pay/${id}`
  const branding = { name: 'TRON Pay', ...(o.branding || {}) }
  const router = createRouter({ store, client, intents, webhooks, watcher, keys, apiKey: o.apiKey, branding, checkoutUrl, publicUrl, log, now })

  return {
    router,
    store,
    client,
    intents,
    watcher,
    webhooks,
    keys,
    publicUrl,
    dashboardUrl: `${publicUrl}/dashboard`,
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
