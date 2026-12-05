#!/usr/bin/env node
// Standalone server: reads configuration from the environment (or a .env file
// next to the package), mounts the gateway at `/` and starts the watcher.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createGateway, optionsFromEnv, trustProxyFromEnv } from '../src/index.js'
import { loadEnvFile } from '../src/env.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
loadEnvFile(process.env.GATEWAY_ENV_FILE || path.join(root, '.env'))

const PORT = Number(process.env.PORT || 3100)
const MOUNT = (process.env.GATEWAY_MOUNT_PATH || '/').replace(/\/$/, '') || '/'
const PREFIX = MOUNT === '/' ? '' : MOUNT

const app = express()
let gateway
try {
  gateway = createGateway(optionsFromEnv(process.env, { root, mount: MOUNT, port: PORT }))
  // How many reverse proxies to trust for the client IP (per-IP limits key on it). GATEWAY_TRUST_PROXY, default 1.
  app.set('trust proxy', trustProxyFromEnv(process.env.GATEWAY_TRUST_PROXY))
} catch (err) {
  console.error(`[gateway] configuration error: ${err.message}`)
  console.error('[gateway] see .env.example for the required variables')
  process.exit(1)
}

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
