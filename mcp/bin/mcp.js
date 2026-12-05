#!/usr/bin/env node
// stdio entry point. Everything is configured by environment variables; see
// ../README.md or docs/MCP.md in the gateway. Logs go to stderr only — stdout
// is the MCP channel.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { configFromEnv, createServer, VERSION } from '../src/server.js'

const die = (msg) => {
  console.error(`[tron-pay-gateway-mcp] ${msg}`)
  process.exit(1)
}

let config
try {
  config = configFromEnv(process.env)
} catch (err) {
  die(err.message)
}

const { server, gw } = createServer(config)
if (config.expectNetwork) {
  // Refuse to serve a gateway on the wrong chain, before the model gets a single tool call in.
  const health = await gw.health().catch((err) => die(`gateway unreachable: ${err.message}`))
  if (health.network !== config.expectNetwork) die(`gateway is on ${health.network}, GATEWAY_EXPECT_NETWORK is ${config.expectNetwork}`)
  console.error(`[tron-pay-gateway-mcp] gateway network: ${health.network}`)
}

await server.connect(new StdioServerTransport())
console.error(`[tron-pay-gateway-mcp] v${VERSION} serving ${config.url} over stdio`)
