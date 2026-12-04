#!/usr/bin/env node
// node server.js — reads GATEWAY_URL, GATEWAY_API_KEY (scoped), GATEWAY_WEBHOOK_SECRET, SITE_ORIGIN, PORT, EXPECT_NETWORK.
import { createStore } from './store.js'

const need = (name) => {
  if (!process.env[name]) {
    console.error(`missing ${name}`)
    process.exit(1)
  }
  return process.env[name]
}
const port = Number(process.env.PORT || 4100)
const { app } = await createStore({
  gatewayUrl: need('GATEWAY_URL'),
  apiKey: need('GATEWAY_API_KEY'),
  webhookSecret: need('GATEWAY_WEBHOOK_SECRET'),
  siteOrigin: (process.env.SITE_ORIGIN || `http://localhost:${port}`).replace(/\/$/, ''),
  expectNetwork: process.env.EXPECT_NETWORK,
})
app.listen(port, () => console.log(`[store] listening on http://localhost:${port}`))
