// Payment-intent service: validation, deposit-address assignment and expiry.
//
// Two address strategies:
//   hd      — a fresh address per order derived from the merchant's account
//             xpub (m/44'/195'/0'/0/i). Any amount landing there belongs to the
//             order, so partial and over-payments are handled naturally.
//   static  — one merchant address for everything. TRC-20 transfers have no
//             memo field, so each open order is given a unique amount (the
//             requested amount plus a tiny tag in the last 4 decimals) and the
//             customer must pay exactly that.
import { isIP } from 'node:net'
import { newId, INTENT_STATUSES } from './ids.js'
import { toUnits, assertAsset } from './tron/amount.js'
import { isValidAddress } from './tron/address.js'
import { createAddressDeriver, isValidXpub } from './tron/hd.js'

export class ValidationError extends Error {
  constructor(message, field) {
    super(message)
    this.name = 'ValidationError'
    this.field = field
    this.status = 400
  }
}

export const STRATEGIES = ['hd', 'static']
export { INTENT_STATUSES }
/** Literal token merchants may embed in reference/successUrl/cancelUrl; replaced with the new intent id. */
export const ID_TOKEN = '{id}'
const MAX_TAG_UNITS = 9_999n // tag lives in the last four decimals: up to 0.009999
const MAX_METADATA_BYTES = 4096
const MAX_REFERENCE_LEN = 200
const MAX_DESCRIPTION_LEN = 500
const MAX_EXPIRY_MINUTES = 7 * 24 * 60

function isPrivateV4(ip) {
  const [a, b] = ip.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/** Loopback, private, link-local, unspecified or `localhost` — as a URL hostname (IPv6 in brackets, as the URL parser serialises it). */
export function isPrivateHost(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const version = isIP(host)
  if (version === 4) return isPrivateV4(host)
  if (version !== 6) return false
  if (host === '::1' || host === '::') return true
  if (host.startsWith('::ffff:')) {
    // IPv4-mapped: the URL parser writes the tail as two hex groups (::ffff:7f00:1); a dotted tail is accepted too.
    const tail = host.slice(7)
    if (isIP(tail) === 4) return isPrivateV4(tail)
    const [hi, lo] = tail.split(':').map((g) => parseInt(g, 16))
    return Number.isNaN(hi) || Number.isNaN(lo) || isPrivateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  }
  return /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
}

function validateUrl(value, field, { allowPrivate = true } = {}) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`, field)
  let url
  try {
    url = new URL(value)
  } catch {
    throw new ValidationError(`${field} is not a valid URL`, field)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ValidationError(`${field} must be http(s)`, field)
  if (!allowPrivate && isPrivateHost(url.hostname)) {
    throw new ValidationError(`${field} must not point at a private or loopback address (set allowPrivateWebhookUrls / GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS=true for local development)`, field)
  }
  return url.toString()
}

function validateText(value, field, max) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`, field)
  if (value.length > max) throw new ValidationError(`${field} is longer than ${max} characters`, field)
  return value
}

export function validateConfig(config = {}) {
  const strategy = config.strategy ?? 'static'
  if (!STRATEGIES.includes(strategy)) throw new Error(`intents: unknown strategy "${strategy}" (expected ${STRATEGIES.join('|')})`)
  if (strategy === 'hd' && !isValidXpub(config.xpub)) throw new Error('intents: hd strategy needs a valid account xpub (m/44\'/195\'/0\')')
  if (strategy === 'static' && !isValidAddress(config.address)) throw new Error('intents: static strategy needs a valid merchant TRON address')
  return {
    strategy,
    xpub: config.xpub ?? null,
    address: config.address ?? null,
    requiredConfirmations: Number.isInteger(config.requiredConfirmations) && config.requiredConfirmations > 0 ? config.requiredConfirmations : 19,
    expiryMinutes: Number.isFinite(config.expiryMinutes) && config.expiryMinutes > 0 ? config.expiryMinutes : 30,
    /** how long an expired intent keeps its address/amount reserved and stays watched for late payments */
    expiredGraceMs: Number.isFinite(config.expiredGraceMs) && config.expiredGraceMs >= 0 ? config.expiredGraceMs : 24 * 60 * 60_000,
    maxAmountUnits: config.maxAmount !== undefined && config.maxAmount !== null ? toUnits(String(config.maxAmount)) : null,
    /** the gateway POSTs to webhookUrl itself, so a key holder could aim it at the host's own network; off unless the operator says so */
    allowPrivateWebhookUrls: config.allowPrivateWebhookUrls === true,
  }
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./store.js').openStore>} deps.store
 * @param {{enqueue(intent, event): any}} [deps.webhooks]
 * @param {() => number} [deps.now]
 * @param {object} deps.config  see validateConfig()
 */
export function createIntentService({ store, webhooks, now = Date.now, config }) {
  const cfg = validateConfig(config)
  const deriveAddress = cfg.strategy === 'hd' ? createAddressDeriver(cfg.xpub) : null
  const fill = (value, id) => (typeof value === 'string' ? value.replaceAll(ID_TOKEN, id) : value)

  function pickExpectedUnits(amountUnits, asset, t) {
    if (cfg.strategy === 'hd') return amountUnits
    const inUse = store.expectedUnitsInUse(cfg.address, asset, { now: t, expiredGraceMs: cfg.expiredGraceMs })
    if (!inUse.has(amountUnits)) return amountUnits
    // Random small tags read better to customers than sequential ones and keep
    // concurrent orders from guessing each other's amounts.
    for (let attempt = 0; attempt < 20_000; attempt++) {
      const tag = 1n + BigInt(Math.floor(Math.random() * Number(MAX_TAG_UNITS)))
      const candidate = amountUnits + tag
      if (!inUse.has(candidate)) return candidate
    }
    throw new ValidationError('too many open orders for this amount; try again shortly', 'amount')
  }

  return {
    config: cfg,

    /** Create a payment intent. Throws ValidationError on bad input. */
    create(input = {}) {
      let amountUnits
      try {
        amountUnits = toUnits(input.amount)
      } catch (err) {
        throw new ValidationError(`amount: ${err.message}`, 'amount')
      }
      if (amountUnits <= 0n) throw new ValidationError('amount must be greater than zero', 'amount')
      if (cfg.maxAmountUnits !== null && amountUnits > cfg.maxAmountUnits) {
        throw new ValidationError('amount exceeds the configured maximum', 'amount')
      }
      let asset
      try {
        asset = assertAsset(input.asset ?? 'USDT')
      } catch (err) {
        throw new ValidationError(err.message, 'asset')
      }
      const metadata = input.metadata ?? {}
      if (typeof metadata !== 'object' || Array.isArray(metadata)) throw new ValidationError('metadata must be an object', 'metadata')
      if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) {
        throw new ValidationError(`metadata exceeds ${MAX_METADATA_BYTES} bytes`, 'metadata')
      }
      const expiresInMinutes = input.expiresInMinutes ?? cfg.expiryMinutes
      if (!Number.isFinite(expiresInMinutes) || expiresInMinutes < 1 || expiresInMinutes > MAX_EXPIRY_MINUTES) {
        throw new ValidationError(`expiresInMinutes must be between 1 and ${MAX_EXPIRY_MINUTES}`, 'expiresInMinutes')
      }

      // Validate everything before consuming an HD index or an amount tag. The
      // id is minted first so "{id}" tokens can be filled in (e.g. a success URL
      // that needs to know which order it belongs to).
      const id = newId('pi')
      const reference = validateText(fill(input.reference, id), 'reference', MAX_REFERENCE_LEN)
      const description = validateText(input.description, 'description', MAX_DESCRIPTION_LEN)
      const webhookUrl = validateUrl(input.webhookUrl, 'webhookUrl', { allowPrivate: cfg.allowPrivateWebhookUrls })
      const successUrl = validateUrl(fill(input.successUrl, id), 'successUrl')
      const cancelUrl = validateUrl(fill(input.cancelUrl, id), 'cancelUrl')

      const t = now()
      const expectedUnits = pickExpectedUnits(amountUnits, asset, t)
      let address = cfg.address
      let addressIndex = null
      if (cfg.strategy === 'hd') {
        addressIndex = store.nextAddressIndex()
        address = deriveAddress(addressIndex)
      }

      return store.insertIntent({
        id,
        status: 'pending',
        asset,
        amountUnits,
        expectedUnits,
        address,
        addressIndex,
        strategy: cfg.strategy,
        reference,
        description,
        metadata,
        webhookUrl,
        successUrl,
        cancelUrl,
        requiredConfirmations: cfg.requiredConfirmations,
        createdAt: t,
        expiresAt: t + Math.round(expiresInMinutes * 60_000),
      })
    },

    get: (id) => store.getIntent(id),

    /** Page through intents. Filters are validated here so HTTP and in-process callers fail the same way (Express hands arrays for repeated query keys, which SQLite cannot bind). */
    list({ status, reference, limit = 50, offset = 0 } = {}) {
      const lim = Math.min(Math.max(Number(limit) || 50, 1), 200)
      const off = Math.max(Number(offset) || 0, 0)
      const st = validateText(status, 'status', 20)
      if (st !== null && !INTENT_STATUSES.includes(st)) throw new ValidationError(`status must be one of ${INTENT_STATUSES.join(', ')}`, 'status')
      const ref = validateText(reference, 'reference', MAX_REFERENCE_LEN)
      return { items: store.listIntents({ status: st, reference: ref, limit: lim, offset: off }), total: store.countIntents({ status: st, reference: ref }), limit: lim, offset: off }
    },

    /** Mark pending intents past their expiry as expired. Returns how many flipped. */
    expireDue(t = now()) {
      let n = 0
      for (const intent of store.pendingExpiredBefore(t)) {
        const updated = store.updateIntent(intent.id, { status: 'expired' }, t)
        store.logEvent({ intentId: intent.id, type: 'payment.expired', at: t })
        webhooks?.enqueue(updated, 'payment.expired')
        n++
      }
      return n
    },
  }
}
