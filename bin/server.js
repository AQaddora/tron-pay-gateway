#!/usr/bin/env node
// Standalone server: reads configuration from the environment (or a .env file
// next to the package), mounts the gateway at `/` and starts the watcher.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createGateway } from '../src/index.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// Minimal .env loader (no dependency): KEY=value lines, # comments, optional quotes.
const envFile = process.env.GATEWAY_ENV_FILE || path.join(root, '.env')
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (!m || line.trim().startsWith('#')) continue
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2')
    if (process.env[m[1]] === undefined) process.env[m[1]] = value
  }
}

const env = process.env
const num = (v, d) => (v === undefined || v === '' ? d : Number(v))
const PORT = num(env.PORT, 3100)
const MOUNT = (env.GATEWAY_MOUNT_PATH || '/').replace(/\/$/, '') || '/'

let gateway
try {
  gateway = createGateway({
    dbPath: env.GATEWAY_DB_PATH || path.join(root, 'data', 'gateway.db'),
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
    maxAmount: env.GATEWAY_MAX_AMOUNT,
    pollIntervalMs: num(env.GATEWAY_POLL_INTERVAL_MS, 10_000),
    publicUrl: env.GATEWAY_PUBLIC_URL || `http://localhost:${PORT}${MOUNT === '/' ? '' : MOUNT}`,
    branding: {
      name: env.GATEWAY_BRAND_NAME || 'TRON Pay',
      logoUrl: env.GATEWAY_BRAND_LOGO_URL || undefined,
      accent: env.GATEWAY_BRAND_ACCENT || undefined,
      supportUrl: env.GATEWAY_SUPPORT_URL || undefined,
    },
  })
} catch (err) {
  console.error(`[gateway] configuration error: ${err.message}`)
  console.error('[gateway] see .env.example for the required variables')
  process.exit(1)
}

const app = express()
app.set('trust proxy', 1)
app.disable('x-powered-by')
app.use(MOUNT, gateway.router)
if (MOUNT !== '/') app.get('/', (_req, res) => res.redirect(`${MOUNT}/dashboard`))
else app.get('/', (_req, res) => res.redirect('/dashboard'))

const server = app.listen(PORT, () => {
  console.log(`[gateway] listening on http://localhost:${PORT}${MOUNT === '/' ? '' : MOUNT}  (network: ${gateway.client.network}, strategy: ${gateway.intents.config.strategy})`)
  console.log(`[gateway] dashboard: ${gateway.checkoutUrl('').replace(/\/pay\/$/, '/dashboard')}`)
  gateway.start()
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    console.log(`[gateway] ${sig} received, shutting down`)
    server.close()
    await gateway.stop()
    process.exit(0)
  })
}
