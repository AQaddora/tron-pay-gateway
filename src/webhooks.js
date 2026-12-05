// Signed webhooks with durable retries.
//
// Every event is stored in `webhook_deliveries` before the first attempt, so a
// crash never loses one. Signatures follow the familiar
// `t=<unix-ms>,v1=<hmac-sha256(secret, "<t>.<body>")>` format; merchants verify
// with `verifySignature()` (exported from `tron-pay-gateway/webhooks`).
import { createHmac, timingSafeEqual } from 'node:crypto'
import { newId } from './ids.js'
import { intentToJSON } from './serialize.js'

export const SIGNATURE_HEADER = 'x-tron-gateway-signature'
export const EVENT_HEADER = 'x-tron-gateway-event'
export const DELIVERY_HEADER = 'x-tron-gateway-delivery'

/** Retry gaps after a failed attempt: 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h (first attempt + 8 retries ≈ 2 days). */
export const BACKOFF_MS = [60e3, 300e3, 900e3, 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 24 * 3600e3]

export const EVENTS = ['payment.confirming', 'payment.paid', 'payment.underpaid', 'payment.expired']

/** A webhook URL as it may appear in a log line: origin and path only — merchants put tokens in the query string. */
export function redactUrl(url) {
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname}`
  } catch {
    return '[invalid url]'
  }
}

function hmac(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

/** Build the signature header value for a raw request body. */
export function signPayload(secret, body, timestamp = Date.now()) {
  return `t=${timestamp},v1=${hmac(secret, timestamp, body)}`
}

/**
 * Verify a webhook. `body` must be the raw request body string (not re-serialised JSON).
 * @returns {boolean}
 */
export function verifySignature({ secret, header, body, toleranceMs = 5 * 60_000, now = Date.now() } = {}) {
  if (typeof header !== 'string' || typeof body !== 'string' || !secret) return false
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=')))
  const t = Number(parts.t)
  const v1 = parts.v1
  if (!Number.isFinite(t) || typeof v1 !== 'string' || v1.length !== 64) return false
  if (Math.abs(now - t) > toleranceMs) return false
  const expected = Buffer.from(hmac(secret, t, body), 'hex')
  const given = Buffer.from(v1, 'hex')
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export class WebhookDispatcher {
  /**
   * @param {object} opts
   * @param {ReturnType<import('./store.js').openStore>} opts.store
   * @param {string} opts.secret            shared secret used to sign payloads
   * @param {typeof fetch} [opts.fetch]
   * @param {() => number} [opts.now]
   * @param {number} [opts.maxAttempts=9]  first attempt + one retry per BACKOFF_MS step
   * @param {number} [opts.timeoutMs=10000]
   * @param {import('./tron/client.js').TronClient} [opts.client] for explorer links in payloads
   * @param {(msg: string, meta?: object) => void} [opts.log]
   */
  constructor({ store, secret, fetch: fetchImpl, now, maxAttempts = BACKOFF_MS.length + 1, timeoutMs = 10_000, concurrency = 5, client, log }) {
    if (!secret) throw new Error('webhooks: a signing secret is required')
    this.store = store
    this.secret = secret
    this.fetch = fetchImpl || globalThis.fetch
    this.now = now || Date.now
    this.maxAttempts = maxAttempts
    this.timeoutMs = timeoutMs
    this.concurrency = concurrency
    this.client = client
    this.log = log || (() => {})
  }

  /** Persist an event for `intent`. Returns the delivery id, or null if the intent has no webhook URL. */
  enqueue(intent, event, { payments } = {}) {
    if (!intent.webhookUrl) return null
    if (!EVENTS.includes(event)) throw new Error(`unknown webhook event: ${event}`)
    const id = newId('wh')
    const now = this.now()
    const payload = JSON.stringify({
      id: newId('evt'),
      object: 'event',
      type: event,
      created: new Date(now).toISOString(),
      data: intentToJSON(intent, { client: this.client, payments: payments ?? this.store.paymentsForIntent(intent.id) }),
    })
    this.store.insertWebhook({ id, intentId: intent.id, event, url: intent.webhookUrl, payload, nextAttemptAt: now, createdAt: now })
    return id
  }

  /** Reset a delivered/failed delivery so it is sent again on the next tick. */
  redeliver(id) {
    const w = this.store.getWebhook(id)
    if (!w) throw new Error(`webhook not found: ${id}`)
    this.store.updateWebhook(id, { status: 'pending', attempts: 0, nextAttemptAt: this.now(), lastError: null })
    return this.store.getWebhook(id)
  }

  async #attempt(w) {
    const timestamp = this.now()
    try {
      const res = await this.fetch(w.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'tron-pay-gateway/0.1',
          [SIGNATURE_HEADER]: signPayload(this.secret, w.payload, timestamp),
          [EVENT_HEADER]: w.event,
          [DELIVERY_HEADER]: w.id,
        },
        body: w.payload,
        // A 3xx is a failure, never a hop: following it would let a redirect re-aim a signed delivery.
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      return { ok: res.ok, status: res.status, error: res.ok ? null : `HTTP ${res.status}` }
    } catch (err) {
      return { ok: false, status: null, error: err.message }
    }
  }

  /** Deliver every due webhook once. Returns counts; never throws. */
  async deliverDue() {
    const now = this.now()
    const summary = { delivered: 0, retried: 0, failed: 0 }
    const due = this.store.dueWebhooks(now)
    // Deliveries are independent rows; a slow merchant must not serialise the rest.
    const results = []
    for (let i = 0; i < due.length; i += this.concurrency) {
      const batch = due.slice(i, i + this.concurrency)
      results.push(...(await Promise.all(batch.map((w) => this.#attempt(w)))))
    }
    due.forEach((w, i) => {
      const result = results[i]
      const attempts = w.attempts + 1
      if (result.ok) {
        this.store.updateWebhook(w.id, { status: 'delivered', attempts, lastStatus: result.status, lastError: null, deliveredAt: this.now(), nextAttemptAt: null })
        summary.delivered++
        this.log('webhook delivered', { id: w.id, event: w.event, url: redactUrl(w.url) })
      } else if (attempts >= this.maxAttempts) {
        this.store.updateWebhook(w.id, { status: 'failed', attempts, lastStatus: result.status, lastError: result.error, nextAttemptAt: null })
        summary.failed++
        this.log('webhook failed permanently', { id: w.id, event: w.event, url: redactUrl(w.url), error: result.error })
      } else {
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)]
        this.store.updateWebhook(w.id, { attempts, lastStatus: result.status, lastError: result.error, nextAttemptAt: this.now() + delay })
        summary.retried++
      }
    })
    return summary
  }
}
