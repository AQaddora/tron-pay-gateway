// Typed HTTP client for the merchant API — `import { GatewayClient } from 'tron-pay-gateway/client'`.
// Zero dependencies: global fetch, AbortSignal.timeout. Every failure is a
// GatewayError carrying the server's { status, code, message, field } so a
// backend (or an AI agent) can branch on `code` instead of parsing text.
import { verifySignature } from './webhooks.js'

export { verifySignature, signPayload, SIGNATURE_HEADER, EVENT_HEADER, DELIVERY_HEADER } from './webhooks.js'

export const VERSION = '0.2.0'
/** Statuses after which an intent no longer changes on its own (expired can still be paid late, see docs). */
export const SETTLED_STATUSES = ['paid', 'underpaid', 'expired']

export class GatewayError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number|null, code: string, field?: string|null, body?: unknown, cause?: unknown }} info
   */
  constructor(message, { status = null, code, field = null, body, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'GatewayError'
    this.status = status
    this.code = code
    this.field = field
    this.body = body
  }
}

/**
 * Verify and parse a webhook. `body` must be the raw request body string.
 * Throws GatewayError('bad_signature') instead of returning false so a
 * handler cannot forget to check the result.
 */
export function parseWebhook({ secret, header, body, toleranceMs, now }) {
  if (!verifySignature({ secret, header, body, ...(toleranceMs !== undefined ? { toleranceMs } : {}), ...(now !== undefined ? { now } : {}) })) {
    throw new GatewayError('webhook signature is missing, invalid or too old', { status: 400, code: 'bad_signature' })
  }
  return JSON.parse(body)
}

const query = (params = {}) => {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
  const s = q.toString()
  return s ? `?${s}` : ''
}

export class GatewayClient {
  /**
   * @param {object} o
   * @param {string} o.baseUrl   where the gateway router is mounted, e.g. https://api.aqaddoura.com/pay
   * @param {string} [o.apiKey]  master or scoped key; omit for public endpoints only
   * @param {number} [o.timeoutMs=15000]
   * @param {typeof fetch} [o.fetch]
   * @param {string} [o.userAgent]
   */
  constructor({ baseUrl, apiKey, timeoutMs = 15_000, fetch: fetchImpl, userAgent } = {}) {
    if (typeof baseUrl !== 'string' || !/^https?:\/\//.test(baseUrl)) throw new Error('GatewayClient: baseUrl must be an absolute http(s) URL')
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.apiKey = apiKey || null
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl || globalThis.fetch
    this.userAgent = userAgent || `tron-pay-gateway-client/${VERSION}`

    const api = (method, path, body, params) => this.request(method, `/api/v1${path}${query(params)}`, { body, auth: true })

    this.payments = {
      /** POST /api/v1/payments — "{id}" in reference/successUrl/cancelUrl becomes the new intent id. */
      create: (input) => api('POST', '/payments', input),
      get: (id) => api('GET', `/payments/${encodeURIComponent(id)}`),
      list: (params = {}) => api('GET', '/payments', undefined, params),
      events: async (id) => (await api('GET', `/payments/${encodeURIComponent(id)}/events`)).items,
      webhooks: async (id) => (await api('GET', `/payments/${encodeURIComponent(id)}/webhooks`)).items,
      /**
       * Poll GET /payments/:id until its status is one of `until` (default: paid, underpaid, expired).
       * Throws GatewayError('timeout') after `timeoutMs` (default 30 min). Honour `signal` to cancel.
       */
      waitFor: async (id, { until = SETTLED_STATUSES, intervalMs = 5_000, timeoutMs = 30 * 60_000, signal } = {}) => {
        const deadline = Date.now() + timeoutMs
        const aborted = () => new GatewayError('waitFor aborted', { code: 'aborted' })
        for (;;) {
          if (signal?.aborted) throw aborted()
          const intent = await this.payments.get(id)
          if (until.includes(intent.status)) return intent
          if (Date.now() + intervalMs > deadline) throw new GatewayError(`payment ${id} is still ${intent.status} after ${timeoutMs} ms`, { code: 'timeout', body: intent })
          await new Promise((resolve, reject) => {
            const onAbort = () => { clearTimeout(t); reject(aborted()) }
            const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, intervalMs)
            signal?.addEventListener('abort', onAbort, { once: true })
          })
        }
      },
    }
    this.webhooks = {
      list: async (params = {}) => (await api('GET', '/webhooks', undefined, params)).items,
      redeliver: (id) => api('POST', `/webhooks/${encodeURIComponent(id)}/redeliver`),
    }
    /** Master key only. `create()` returns the plaintext key exactly once. */
    this.keys = {
      create: (input) => api('POST', '/keys', input),
      list: async () => (await api('GET', '/keys')).items,
      revoke: (id) => api('DELETE', `/keys/${encodeURIComponent(id)}`),
    }
  }

  stats() { return this.request('GET', '/api/v1/stats', { auth: true }) }
  /** Public: { ok, network, strategy, requiredConfirmations, watcher } — assert `network` before going live. */
  health() { return this.request('GET', '/health') }
  /** Public view of one intent (what the checkout page sees). */
  publicPayment(id) { return this.request('GET', `/api/v1/public/payments/${encodeURIComponent(id)}`) }
  /** Hosted checkout URL for an intent id (the server also returns it as `checkoutUrl`). */
  checkoutUrl(id) { return `${this.baseUrl}/pay/${encodeURIComponent(id)}` }

  /** Low-level: JSON in, JSON out, GatewayError otherwise. `path` is relative to baseUrl. */
  async request(method, path, { body, auth = false } = {}) {
    if (auth && !this.apiKey) throw new GatewayError('this call needs an API key; construct GatewayClient with { apiKey }', { code: 'missing_api_key' })
    const headers = { accept: 'application/json', 'user-agent': this.userAgent }
    if (auth) headers.authorization = `Bearer ${this.apiKey}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    let res
    try {
      res = await this.fetch(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (err) {
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      throw new GatewayError(timeout ? `request timed out after ${this.timeoutMs} ms` : `request failed: ${err?.message || err}`, { code: timeout ? 'timeout' : 'network_error', cause: err })
    }
    const text = await res.text()
    let json
    try {
      json = text === '' ? null : JSON.parse(text)
    } catch {
      throw new GatewayError(`unexpected non-JSON response (HTTP ${res.status})`, { status: res.status, code: 'bad_response', body: text.slice(0, 500) })
    }
    if (!res.ok) {
      const e = json?.error || {}
      throw new GatewayError(e.message || `HTTP ${res.status}`, { status: res.status, code: e.code || 'http_error', field: e.field ?? null, body: json })
    }
    return json
  }
}
