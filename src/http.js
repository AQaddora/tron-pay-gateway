// Express router: merchant API (key-protected), public checkout endpoints,
// and the static checkout + dashboard pages. Mount it anywhere — every link
// is built from req.baseUrl so `/`, `/pay` or `/gateway` all work.
import { Router, json, static as serveStatic } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import QRCode from 'qrcode'
import { ValidationError } from './intents.js'
import { intentToJSON, intentToPublicJSON } from './serialize.js'
import { fromUnits } from './tron/amount.js'

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')
const ID_RE = /^pi_[0-9a-z]{16}$/
const WH_ID_RE = /^wh_[0-9a-z]{16}$/

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code)
    this.status = status
    this.code = code
  }
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** Tiny fixed-window per-IP limiter for unauthenticated endpoints (also exported for host apps). */
export function rateLimit({ windowMs = 60_000, max = 120 } = {}) {
  const hits = new Map()
  return (req, res, next) => {
    const now = Date.now()
    const key = req.ip
    let entry = hits.get(key)
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs }
      hits.set(key, entry)
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k)
    }
    entry.count++
    if (entry.count > max) return next(new HttpError(429, 'rate_limited', 'too many requests'))
    next()
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export function createRouter({ store, client, intents, webhooks, watcher, apiKey, branding, checkoutUrl, log }) {
  const router = Router()
  const checkoutTemplate = readFileSync(path.join(PUBLIC_DIR, 'checkout.html'), 'utf8')
  const dashboardTemplate = readFileSync(path.join(PUBLIC_DIR, 'dashboard.html'), 'utf8')

  router.disable?.('x-powered-by')
  router.use((req, res, next) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'no-referrer')
    next()
  })

  const requireKey = (req, _res, next) => {
    const header = req.get('authorization') || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null
    const given = bearer || req.get('x-api-key')
    if (!given || !safeEqual(given, apiKey)) return next(new HttpError(401, 'unauthorized', 'missing or invalid API key'))
    next()
  }

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
  const withCheckout = (json) => ({ ...json, checkoutUrl: checkoutUrl(json.id) })

  // ── public ───────────────────────────────────────────────────────────
  router.get('/health', (_req, res) => {
    res.json({ ok: true, network: client.network, strategy: intents.config.strategy, requiredConfirmations: intents.config.requiredConfirmations, watcher: watcher.stats })
  })

  const publicLimiter = rateLimit({ max: 240 })
  router.get('/api/v1/public/payments/:id', publicLimiter, (req, res, next) => {
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('cache-control', 'no-store')
    if (!ID_RE.test(req.params.id)) return next(new HttpError(404, 'not_found', 'payment not found'))
    const intent = store.getIntent(req.params.id)
    if (!intent) return next(new HttpError(404, 'not_found', 'payment not found'))
    res.json(intentToPublicJSON(intent, { client, payments: store.paymentsForIntent(intent.id), branding }))
  })

  router.get('/pay/:id/qr.svg', publicLimiter, wrap(async (req, res, next) => {
    const intent = ID_RE.test(req.params.id) ? store.getIntent(req.params.id) : null
    if (!intent) return next(new HttpError(404, 'not_found', 'payment not found'))
    const svg = await QRCode.toString(intent.address, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0b0f', light: '#ffffff' } })
    res.setHeader('content-type', 'image/svg+xml')
    res.setHeader('cache-control', 'public, max-age=86400')
    res.send(svg)
  }))

  router.get('/pay/:id', publicLimiter, (req, res, next) => {
    const intent = ID_RE.test(req.params.id) ? store.getIntent(req.params.id) : null
    if (!intent) return next(new HttpError(404, 'not_found', 'payment not found'))
    const title = `${fromUnits(intent.expectedUnits)} ${intent.asset} · ${branding?.name || 'Pay with TRON'}`
    const html = checkoutTemplate
      .replaceAll('__BASE__', escapeHtml(req.baseUrl))
      .replaceAll('__INTENT_ID__', escapeHtml(intent.id))
      .replaceAll('__TITLE__', escapeHtml(title))
      .replaceAll('__ACCENT__', escapeHtml(branding?.accent || '#e63946'))
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.send(html)
  })

  router.get('/dashboard', (req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.send(dashboardTemplate.replaceAll('__BASE__', escapeHtml(req.baseUrl)).replaceAll('__BRAND__', escapeHtml(branding?.name || 'TRON Pay Gateway')))
  })
  router.use('/assets', serveStatic(PUBLIC_DIR, { index: false, maxAge: '1h' }))

  // ── merchant API ─────────────────────────────────────────────────────
  const api = Router()
  api.use(requireKey)
  api.use(json({ limit: '64kb' }))

  api.post('/payments', (req, res) => {
    const intent = intents.create(req.body || {})
    log('intent created', { id: intent.id, asset: intent.asset, amount: fromUnits(intent.expectedUnits), address: intent.address })
    res.status(201).json(withCheckout(intentToJSON(intent, { client })))
  })

  api.get('/payments', (req, res) => {
    const { items, total, limit, offset } = intents.list({ status: req.query.status, limit: req.query.limit, offset: req.query.offset })
    res.json({ items: items.map((i) => withCheckout(intentToJSON(i, { client }))), total, limit, offset })
  })

  api.get('/payments/:id', (req, res, next) => {
    const intent = ID_RE.test(req.params.id) ? store.getIntent(req.params.id) : null
    if (!intent) return next(new HttpError(404, 'not_found', 'payment not found'))
    res.json(withCheckout(intentToJSON(intent, { client, payments: store.paymentsForIntent(intent.id) })))
  })

  api.get('/payments/:id/webhooks', (req, res, next) => {
    const intent = ID_RE.test(req.params.id) ? store.getIntent(req.params.id) : null
    if (!intent) return next(new HttpError(404, 'not_found', 'payment not found'))
    res.json({ items: store.listWebhooks({ intentId: intent.id }) })
  })

  api.get('/webhooks', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)
    res.json({ items: store.listWebhooks({ limit }) })
  })

  api.post('/webhooks/:id/redeliver', (req, res, next) => {
    if (!WH_ID_RE.test(req.params.id) || !store.getWebhook(req.params.id)) return next(new HttpError(404, 'not_found', 'webhook not found'))
    res.json(webhooks.redeliver(req.params.id))
  })

  api.get('/stats', (_req, res) => {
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
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      return res.status(400).json({ error: { code: 'bad_request', message: 'malformed JSON body' } })
    }
    log('http error', { path: req.path, error: err?.message })
    res.status(500).json({ error: { code: 'internal_error', message: 'internal error' } })
  })

  return router
}
