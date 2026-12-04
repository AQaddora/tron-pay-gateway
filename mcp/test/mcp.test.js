import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import express from 'express'
import { createGateway } from 'tron-pay-gateway'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { configFromEnv } from '../src/server.js'

const BIN = new URL('../bin/mcp.js', import.meta.url).pathname
const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
const MASTER = 'gw_master_key_1234567890'

class FakeClient {
  network = 'nile'
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

async function bootGateway() {
  const gateway = createGateway({ dbPath: ':memory:', apiKey: MASTER, webhookSecret: 's'.repeat(24), strategy: 'static', address: STATIC, client: new FakeClient(), publicUrl: 'https://pay.example.test/gw', log: () => {} })
  const app = express()
  app.use('/gw', gateway.router)
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  after(() => { server.close(); gateway.stop() })
  return { gateway, url: `http://127.0.0.1:${server.address().port}/gw` }
}

async function connect(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], env: { PATH: process.env.PATH, ...env }, stderr: 'pipe' })
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(transport)
  after(() => client.close())
  return client
}

const parsed = (result) => {
  assert.equal(result.isError ?? false, false, result.content?.[0]?.text)
  return result.structuredContent
}

test('tools are listed with annotations and instructions', async () => {
  const { url } = await bootGateway()
  const client = await connect({ GATEWAY_URL: url, GATEWAY_API_KEY: MASTER })
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), ['create_payment_intent', 'gateway_health', 'get_payment_intent', 'list_payments'])
  const create = tools.find((t) => t.name === 'create_payment_intent')
  assert.equal(create.annotations.readOnlyHint, false)
  assert.equal(create.inputSchema.properties.amount.type, 'string')
  assert.equal('webhookUrl' in create.inputSchema.properties, false, 'the model cannot choose where webhooks go')
  assert.equal(tools.find((t) => t.name === 'get_payment_intent').annotations.readOnlyHint, true)
  assert.match(client.getInstructions(), /fulfil only on paid/i)
})

test('create → get → list with a scoped key; operator-pinned webhook and default URLs', async () => {
  const { url, gateway } = await bootGateway()
  const key = gateway.keys.create({ name: 'agent', scopes: ['payments:create', 'payments:read'] }).key
  const client = await connect({ GATEWAY_URL: url, GATEWAY_API_KEY: key, GATEWAY_WEBHOOK_URL: 'https://shop.test/hooks/tron', GATEWAY_SUCCESS_URL: 'https://shop.test/thanks?pi={id}', GATEWAY_EXPECT_NETWORK: 'nile' })

  const health = parsed(await client.callTool({ name: 'gateway_health', arguments: {} }))
  assert.equal(health.network, 'nile')

  const created = parsed(await client.callTool({ name: 'create_payment_intent', arguments: { amount: '12.5', reference: 'order-77', description: 'Hat', metadata: { sku: 'hat-1' } } }))
  assert.match(created.id, /^pi_/)
  assert.equal(created.amount, '12.5')
  assert.equal(created.checkoutUrl, `https://pay.example.test/gw/pay/${created.id}`)
  assert.equal(created.status, 'pending')
  const stored = gateway.store.getIntent(created.id)
  assert.equal(stored.webhookUrl, 'https://shop.test/hooks/tron', 'webhook URL comes from the operator, not the model')
  assert.equal(stored.successUrl, `https://shop.test/thanks?pi=${created.id}`)
  assert.deepEqual(stored.metadata, { sku: 'hat-1' })

  const got = parsed(await client.callTool({ name: 'get_payment_intent', arguments: { id: created.id } }))
  assert.equal(got.id, created.id)
  assert.deepEqual(got.events, [])
  assert.deepEqual(got.payments, [])

  const listed = parsed(await client.callTool({ name: 'list_payments', arguments: { reference: 'order-77' } }))
  assert.equal(listed.total, 1)
  assert.equal(listed.items[0].id, created.id)
  assert.equal('metadata' in listed.items[0], false, 'summaries keep the payload small')
  const none = parsed(await client.callTool({ name: 'list_payments', arguments: { status: 'paid' } }))
  assert.equal(none.total, 0)
})

test('errors come back as isError with the gateway code; scopes are enforced server-side', async () => {
  const { url, gateway } = await bootGateway()
  const createOnly = gateway.keys.create({ name: 'create-only', scopes: ['payments:create'] }).key
  const client = await connect({ GATEWAY_URL: url, GATEWAY_API_KEY: createOnly })

  const bad = await client.callTool({ name: 'create_payment_intent', arguments: { amount: '0' } })
  assert.equal(bad.isError, true)
  assert.equal(bad.structuredContent.error.code, 'validation_error')
  assert.equal(bad.structuredContent.error.field, 'amount')

  const schema = await client.callTool({ name: 'create_payment_intent', arguments: { amount: 'twelve' } })
  assert.equal(schema.isError, true, 'input schema rejects non-decimal amounts before any request')

  const ok = parsed(await client.callTool({ name: 'create_payment_intent', arguments: { amount: '1' } }))
  const forbidden = await client.callTool({ name: 'get_payment_intent', arguments: { id: ok.id } })
  assert.equal(forbidden.isError, true)
  assert.equal(forbidden.structuredContent.error.code, 'insufficient_scope')
  assert.equal(forbidden.structuredContent.error.status, 403)

  const missing = await client.callTool({ name: 'get_payment_intent', arguments: { id: 'pi_0000000000000000' } })
  assert.equal(missing.isError, true)
})

// Async spawn: a blocking spawnSync would also freeze the in-process gateway the child talks to.
const run = (env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH, ...env } })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, stderr }) })
})

test('startup refuses bad configuration and the wrong network without echoing the key', async () => {
  let r = await run({})
  assert.equal(r.status, 1)
  assert.match(r.stderr, /GATEWAY_URL/)
  r = await run({ GATEWAY_URL: 'http://127.0.0.1:9' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /GATEWAY_API_KEY/)
  const { url } = await bootGateway()
  r = await run({ GATEWAY_URL: url, GATEWAY_API_KEY: 'gwk_secret_value_that_must_not_leak', GATEWAY_EXPECT_NETWORK: 'mainnet' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /gateway is on nile, GATEWAY_EXPECT_NETWORK is mainnet/)
  assert.equal(r.stderr.includes('gwk_secret_value_that_must_not_leak'), false)
  r = await run({ GATEWAY_URL: 'http://127.0.0.1:9', GATEWAY_API_KEY_FILE: '/nonexistent/key' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /GATEWAY_API_KEY_FILE could not be read/)
})

test('configFromEnv reads the key from a file and validates optional URLs', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const dir = mkdtempSync('/tmp/gw-mcp-')
  writeFileSync(`${dir}/key`, 'gwk_from_file\n')
  const c = configFromEnv({ GATEWAY_URL: 'https://g.test/pay', GATEWAY_API_KEY_FILE: `${dir}/key` })
  assert.equal(c.apiKey, 'gwk_from_file')
  assert.equal(c.webhookUrl, undefined)
  assert.throws(() => configFromEnv({ GATEWAY_URL: 'https://g.test', GATEWAY_API_KEY: 'k', GATEWAY_WEBHOOK_URL: 'ftp://x' }), /GATEWAY_WEBHOOK_URL/)
  assert.throws(() => configFromEnv({ GATEWAY_URL: 'g.test', GATEWAY_API_KEY: 'k' }), /GATEWAY_URL/)
})
