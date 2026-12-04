#!/usr/bin/env node
// Standalone server: reads configuration from the environment (or a .env file
// next to the package), mounts the gateway at `/` and starts the watcher.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createGateway, optionsFromEnv } from '../src/index.js'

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

const PORT = Number(process.env.PORT || 3100)
const MOUNT = (process.env.GATEWAY_MOUNT_PATH || '/').replace(/\/$/, '') || '/'
const PREFIX = MOUNT === '/' ? '' : MOUNT

let gateway
try {
  gateway = createGateway(optionsFromEnv(process.env, { root, mount: MOUNT, port: PORT }))
} catch (err) {
  console.error(`[gateway] configuration error: ${err.message}`)
  console.error('[gateway] see .env.example for the required variables')
  process.exit(1)
}

const app = express()
app.set('trust proxy', 1)
app.disable('x-powered-by')
app.use(MOUNT, gateway.router)
app.get('/', (_req, res) => res.redirect(`${PREFIX}/dashboard`))

const server = app.listen(PORT, () => {
  console.log(`[gateway] listening on http://localhost:${PORT}${PREFIX}  (network: ${gateway.client.network}, strategy: ${gateway.intents.config.strategy})`)
  console.log(`[gateway] dashboard: ${gateway.dashboardUrl}`)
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
