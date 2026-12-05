// Express router: merchant API (key-protected), public checkout endpoints,
// and the static checkout + dashboard pages. Mount it anywhere — every link
// is built from req.baseUrl so `/`, `/pay` or `/gateway` all work.
import { Router, json, static as serveStatic } from 'express'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import QRCode from 'qrcode'
import { ValidationError } from './intents.js'
import { intentToJSON, intentToPublicJSON, eventToJSON } from './serialize.js'
import { fromUnits } from './tron/amount.js'
import { INTENT_ID_RE, WEBHOOK_ID_RE } from './ids.js'
import { KEY_ID_RE } from './keys.js'
import { DOCS, PACKAGE_ROOT, isServed, renderLlmsTxt, renderLlmsFull } from './docs.js'

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const QR_CACHE_MAX = 500

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code)
    this.status = status
    this.code = code
  }
}

/** Constant-time string compare that leaks neither the content nor the length of either side. */
function safeEqual(a, b) {
  const digest = (s) => createHash('sha256').update(String(s)).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/** Fixed-window counter per key (an IP): `hit` counts and tells whether the limit is passed, `blocked` only looks. */
function windowCounter({ windowMs, max, now = Date.now }) {
  const hits = new Map()
  const entry = (key) => {
    const t = now()
    let e = hits.get(key)
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + windowMs }
      hits.set(key, e)
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k)
    }
    return e
  }
  return {
    hit: (key) => ++entry(key).count > max,
    blocked: (key) => {
      const e = hits.get(key)
      return Boolean(e) && e.resetAt > now() && e.count >= max
    },
  }
}

/** Tiny fixed-window per-IP limiter for unauthenticated endpoints (also exported for host apps). */
export function rateLimit({ windowMs = 60_000, max = 120, now } = {}) {
  const counter = windowCounter({ windowMs, max, now })
  return (req, _res, next) => next(counter.hit(req.ip) ? new HttpError(429, 'rate_limited', 'too many requests') : undefined)
}

// Wrong keys are counted per IP; past the limit the IP is locked out of the merchant API
// for the rest of the window. 206-bit scoped keys cannot be guessed anyway; this is for
// short or leaked-prefix master keys and for keeping a scanner from hammering the database.
const AUTH_FAILURE_WINDOW_MS = 15 * 60_000
const AUTH_FAILURE_MAX = 30

// Pages: every inline <script> gets a per-request nonce, so an injected script would need
// to guess it; styles stay inline (the pages have no stylesheet build step); images may
// come from the gateway (QR) or any https URL (the merchant's logo).
const csp = (nonce) => `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; base-uri 'none'; form-action 'none'`

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function createRouter({ store, client, intents, webhooks, watcher, keys, apiKey, branding, checkoutUrl, publicUrl, log, now = Date.now }) {
  const router = Router()
  const checkoutTemplate = readFileSync(path.join(PUBLIC_DIR, 'checkout.html'), 'utf8')
  const dashboardTemplate = readFileSync(path.join(PUBLIC_DIR, 'dashboard.html'), 'utf8')

  router.use((req, res, next) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    next()
  })

  // The master key (GATEWAY_API_KEY) may do everything; a minted key carries
  // its scopes (src/keys.js). req.auth tells the handlers which one called.
  const authFailures = windowCounter({ windowMs: AUTH_FAILURE_WINDOW_MS, max: AUTH_FAILURE_MAX, now })
  const requireKey = (req, _res, next) => {
    if (authFailures.blocked(req.ip)) return next(new HttpError(429, 'rate_limited', 'too many failed authentication attempts; try again later'))
    const header = req.get('authorization') || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null
    const given = bearer || req.get('x-api-key')
    if (given && safeEqual(given, apiKey)) {
      req.auth = { master: true, keyId: null, scopes: null }
      return next()
    }
    const scoped = given ? keys.authenticate(given) : null
    if (!scoped) {
      if (given) authFailures.hit(req.ip) // a missing key is a client without credentials, not a guess
      return next(new HttpError(401, 'unauthorized', 'missing or invalid API key'))
    }
    req.auth = { master: false, keyId: scoped.id, scopes: scoped.scopes }
    next()
  }
  const requireScope = (scope) => (req, _res, next) => {
    if (req.auth.master || req.auth.scopes.includes(scope)) return next()
    next(new HttpError(403, 'insufficient_scope', `this endpoint requires scope ${scope}`))
  }
  const requireMaster = (req, _res, next) => {
    if (req.auth.master) return next()
    next(new HttpError(403, 'insufficient_scope', 'this endpoint requires the master API key'))
  }

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
  const withCheckout = (json) => ({ ...json, checkoutUrl: checkoutUrl(json.id) })
  /** Resolves req.params.id into req.intent or 404s. */
  const loadIntent = (req, _res, next) => {
    req.intent = INTENT_ID_RE.test(req.params.id) ? store.getIntent(req.params.id) : null
    next(req.intent ? undefined : new HttpError(404, 'not_found', 'payment not found'))
  }
  /** Render a page template: nonce every inline script, escape every placeholder, send the CSP. */
  const sendPage = (res, template, placeholders, { noFrame = false } = {}) => {
    const nonce = randomBytes(16).toString('base64')
    let html = template.replaceAll('<script>', `<script nonce="${nonce}">`)
    for (const [token, value] of Object.entries(placeholders)) html = html.replaceAll(token, escapeHtml(value))
    let policy = csp(nonce)
    if (noFrame) {
      policy += "; frame-ancestors 'none'"
      res.setHeader('x-frame-options', 'DENY')
    }
    res.setHeader('content-security-policy', policy)
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.send(html)
  }
  // QR depends only on the address; with the static strategy that is one SVG for every order.
  const qrCache = new Map()
  const qrFor = async (address) => {
    let svg = qrCache.get(address)
    if (!svg) {
      svg = await QRCode.toString(address, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0b0f', light: '#ffffff' } })
      if (qrCache.size >= QR_CACHE_MAX) qrCache.delete(qrCache.keys().next().value)
      qrCache.set(address, svg)
    }
    return svg
  }

  // ── public ───────────────────────────────────────────────────────────
  router.get('/health', (_req, res) => {
    res.json({ ok: true, network: client.network, strategy: intents.config.strategy, requiredConfirmations: intents.config.requiredConfirmations, watcher: watcher.stats })
  })

  const publicLimiter = rateLimit({ max: 240 })
  router.get('/api/v1/public/payments/:id', publicLimiter, loadIntent, (req, res) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('cache-control', 'no-store')
    res.json(intentToPublicJSON(req.intent, { client, payments: store.paymentsForIntent(req.intent.id), branding }))
  })

  router.get('/pay/:id/qr.svg', publicLimiter, loadIntent, wrap(async (req, res) => {
    res.setHeader('content-type', 'image/svg+xml')
    res.setHeader('cache-control', 'public, max-age=86400')
    res.send(await qrFor(req.intent.address))
  }))

  router.get('/pay/:id', publicLimiter, loadIntent, (req, res) => {
    const { intent } = req
    const title = `${fromUnits(intent.expectedUnits)} ${intent.asset} · ${branding?.name || 'Pay with TRON'}`
    // No frame-ancestors: a merchant may embed the checkout in their own page.
    sendPage(res, checkoutTemplate, { __BASE__: req.baseUrl, __INTENT_ID__: intent.id, __TITLE__: title, __ACCENT__: branding?.accent || '#e63946' })
  })

  // The dashboard holds the API key in the browser: never framed, never cached.
  router.get('/dashboard', (req, res) => {
    sendPage(res, dashboardTemplate, { __BASE__: req.baseUrl, __BRAND__: branding?.name || 'TRON Pay Gateway' }, { noFrame: true })
  })
  router.use('/assets', serveStatic(PUBLIC_DIR, { index: false, maxAge: '1h' }))

  // ── docs for humans and agents ───────────────────────────────────────
  // llms.txt links are absolute under the mount's public URL, so an agent
  // that knows only the gateway's address can fetch every doc from it.
  const sendText = (res, type, body, cache = 'public, max-age=300') => {
    res.setHeader('content-type', `${type}; charset=utf-8`)
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('cache-control', cache)
    res.send(body)
  }
  // Without a configured publicUrl the base comes from the request's Host header, so never let a shared cache keep that copy.
  router.get('/llms.txt', (req, res) => sendText(res, 'text/plain', renderLlmsTxt(publicUrl || `${req.protocol}://${req.get('host')}${req.baseUrl}`, { layout: 'served' }), 'no-store'))
  router.get('/docs/llms-full.txt', (_req, res) => sendText(res, 'text/plain', renderLlmsFull()))
  const docFiles = new Map(DOCS.filter((d) => isServed(d.file)).map((d) => [path.basename(d.file), d.file]))
  router.get('/docs/:name', (req, res, next) => {
    const file = docFiles.get(req.params.name)
    if (!file) return next()
    sendText(res, 'text/markdown', readFileSync(path.join(PACKAGE_ROOT, file), 'utf8'))
  })
  router.use('/docs/images', serveStatic(path.join(PACKAGE_ROOT, 'docs', 'images'), { index: false, maxAge: '1d' }))

  // ── merchant API ─────────────────────────────────────────────────────
  const api = Router()
  api.use(requireKey)
  api.use(json({ limit: '64kb' }))

  api.post('/payments', requireScope('payments:create'), (req, res) => {
    const intent = intents.create(req.body || {})
    log('intent created', { id: intent.id, asset: intent.asset, amount: fromUnits(intent.expectedUnits), address: intent.address, key: req.auth.keyId })
    res.status(201).json(withCheckout(intentToJSON(intent, { client })))
  })

  api.get('/payments', requireScope('payments:read'), (req, res) => {
    const { items, total, limit, offset } = intents.list({ status: req.query.status, reference: req.query.reference, limit: req.query.limit, offset: req.query.offset })
    res.json({ items: items.map((i) => withCheckout(intentToJSON(i, { client }))), total, limit, offset })
  })

  api.get('/payments/:id', requireScope('payments:read'), loadIntent, (req, res) => {
    res.json(withCheckout(intentToJSON(req.intent, { client, payments: store.paymentsForIntent(req.intent.id), events: store.eventsForIntent(req.intent.id) })))
  })

  api.get('/payments/:id/events', requireScope('payments:read'), loadIntent, (req, res) => {
    res.json({ items: store.eventsForIntent(req.intent.id).map(eventToJSON) })
  })

  api.get('/payments/:id/webhooks', requireScope('webhooks:read'), loadIntent, (req, res) => {
    res.json({ items: store.listWebhooks({ intentId: req.intent.id }) })
  })

  api.get('/webhooks', requireScope('webhooks:read'), (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)
    res.json({ items: store.listWebhooks({ limit }) })
  })

  api.post('/webhooks/:id/redeliver', requireScope('webhooks:redeliver'), (req, res, next) => {
    if (!WEBHOOK_ID_RE.test(req.params.id) || !store.getWebhook(req.params.id)) return next(new HttpError(404, 'not_found', 'webhook not found'))
    res.json(webhooks.redeliver(req.params.id))
  })

  // Key management is master-only: a minted key can never widen its own reach.
  api.post('/keys', requireMaster, (req, res) => {
    const created = keys.create(req.body || {})
    log('api key created', { id: created.id, name: created.name, scopes: created.scopes })
    res.status(201).json(created)
  })
  api.get('/keys', requireMaster, (_req, res) => res.json({ items: keys.list() }))
  api.delete('/keys/:id', requireMaster, (req, res, next) => {
    const revoked = KEY_ID_RE.test(req.params.id) ? keys.revoke(req.params.id) : null
    if (!revoked) return next(new HttpError(404, 'not_found', 'key not found'))
    log('api key revoked', { id: revoked.id, name: revoked.name })
    res.json(revoked)
  })

  api.get('/stats', requireScope('stats:read'), (_req, res) => {
    const s = store.stats()
    res.json({
      ...s,
      paidVolume: Object.fromEntries(Object.entries(s.paidVolume).map(([k, v]) => [k, fromUnits(v)])),
      paid24h: { count: s.paid24h.count, USDT: fromUnits(s.paid24h.USDT), TRX: fromUnits(s.paid24h.TRX) },
      daily: s.daily.map((d) => ({ date: d.date, count: d.count, USDT: fromUnits(d.USDT), TRX: fromUnits(d.TRX) })),
      network: client.network,
      strategy: intents.config.strategy,
      watcher: watcher.stats,
    })
  })

  api.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'no such endpoint')))
  router.use('/api/v1', api)

  // ── errors ───────────────────────────────────────────────────────────
  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, _next) => {
    if (err instanceof ValidationError) {
      return res.status(400).json({ error: { code: 'validation_error', message: err.message, field: err.field } })
    }
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } })
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'payload_too_large', message: 'request body exceeds 64 kB' } })
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'bad_request', message: 'malformed JSON body' } })
    }
    log('http error', { path: req.path, error: err?.message })
    res.status(500).json({ error: { code: 'internal_error', message: 'internal error' } })
  })

  return router
}
