#!/usr/bin/env node
// stdio entry point. Everything is configured by environment variables; see
// ../README.md or docs/MCP.md in the gateway. Logs go to stderr only — stdout
// is the MCP channel.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { configFromEnv, createServer, assertNetwork, VERSION } from '../src/server.js'

let config
try {
  config = configFromEnv(process.env)
} catch (err) {
  console.error(`[tron-pay-gateway-mcp] ${err.message}`)
  process.exit(1)
}

const { server, gw } = createServer(config)
try {
  const network = await assertNetwork(gw, config.expectNetwork)
  if (network) console.error(`[tron-pay-gateway-mcp] gateway network: ${network}`)
} catch (err) {
  console.error(`[tron-pay-gateway-mcp] ${err.message}`)
  process.exit(1)
}

await server.connect(new StdioServerTransport())
console.error(`[tron-pay-gateway-mcp] v${VERSION} serving ${config.url} over stdio`)
