// MCP server over the tron-pay-gateway merchant API. Four tools, one scoped
// key from the environment. The model never sees the key, never chooses the
// webhook URL (pinned by the operator) and can only do what the key's scopes
// allow — the gateway enforces that server-side, this process just forwards.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { GatewayClient, GatewayError, API_KEY_RE, INTENT_ID_RE, INTENT_STATUSES } from 'tron-pay-gateway/client'

export const VERSION = createRequire(import.meta.url)('../package.json').version

const absoluteUrl = (v) => /^https?:\/\//.test(v || '')

/** Read and validate configuration. Throws with a message safe to print (never echoes the key). */
export function configFromEnv(env = process.env) {
  const url = env.GATEWAY_URL
  if (!absoluteUrl(url)) throw new Error('GATEWAY_URL must be the absolute URL of the gateway mount, e.g. https://api.example.com/pay')
  let apiKey = env.GATEWAY_API_KEY
  if (!apiKey && env.GATEWAY_API_KEY_FILE) {
    try {
      apiKey = readFileSync(env.GATEWAY_API_KEY_FILE, 'utf8').trim()
    } catch (err) {
      throw new Error(`GATEWAY_API_KEY_FILE could not be read: ${err.message}`)
    }
  }
  if (!apiKey) throw new Error('set GATEWAY_API_KEY (a scoped key with payments:create and/or payments:read) or GATEWAY_API_KEY_FILE')
  // The master key has no fixed shape; a scoped one does. Refusing anything else keeps an operator
  // who pasted the gateway's own .env value from handing the model the master key.
  if (!API_KEY_RE.test(apiKey)) throw new Error('GATEWAY_API_KEY is not a scoped key (gwk_…). Never give this server the master key — mint one: node bin/apikeys.js create --name agent --scopes payments:create,payments:read')
  const webhookUrl = env.GATEWAY_WEBHOOK_URL || undefined
  if (webhookUrl && !absoluteUrl(webhookUrl)) throw new Error('GATEWAY_WEBHOOK_URL must be an absolute http(s) URL')
  return { url, apiKey, webhookUrl, expectNetwork: env.GATEWAY_EXPECT_NETWORK || undefined }
}

const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value })
const failure = (err) => {
  const e = err instanceof GatewayError ? err : new GatewayError(err?.message || String(err), { code: 'internal_error' })
  const detail = { error: { code: e.code, message: e.message, ...(e.status !== null ? { status: e.status } : {}), ...(e.field ? { field: e.field } : {}) } }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(detail, null, 2) }], structuredContent: detail }
}
const guarded = (fn) => async (args) => {
  try {
    return ok(await fn(args ?? {}))
  } catch (err) {
    return failure(err)
  }
}

/** Everything an agent acts on; merchant-internal fields (metadata, URLs, address bookkeeping) stay out of the model's context. */
// eslint-disable-next-line no-unused-vars
const summary = ({ object, metadata, webhookUrl, successUrl, cancelUrl, addressIndex, strategy, updatedAt, ...rest }) => rest

/**
 * @param {ReturnType<typeof configFromEnv>} config
 * @param {{ fetch?: typeof fetch }} [deps]
 */
export function createServer(config, { fetch: fetchImpl } = {}) {
  const gw = new GatewayClient({ baseUrl: config.url, apiKey: config.apiKey, fetch: fetchImpl, userAgent: `tron-pay-gateway-mcp/${VERSION}` })
  const server = new McpServer({ name: 'tron-pay-gateway', version: VERSION }, {
    instructions: [
      'Payment gateway for TRON (USDT TRC-20 and TRX). Create a payment intent to get a checkoutUrl for the customer, then poll get_payment_intent until status is "paid" before fulfilling.',
      'Statuses: pending → confirming → paid (fulfil only on paid). expired can still become paid later (paidLate: true); underpaid is terminal.',
      'Amounts are decimal strings in the asset (e.g. "25" USDT). Use `reference` for your own order id; "{id}" inside reference/successUrl/cancelUrl is replaced with the new intent id.',
      'Check gateway_health once per session: `network` must be "mainnet" before taking real money.',
      'The webhook URL is fixed by the operator of this server; you cannot change it.',
    ].join(' '),
  })

  server.registerTool('create_payment_intent', {
    title: 'Create payment intent',
    description: 'Create a payment intent (an order waiting for a USDT or TRX transfer) and get back its id, deposit address, expected amount and hosted checkoutUrl to show the customer. Not idempotent: if the call fails after the request was sent, use list_payments with the same reference before retrying.',
    inputSchema: {
      amount: z.string().regex(/^\d+(\.\d{1,6})?$/, 'decimal string with up to 6 decimals').describe('Amount in the asset as a decimal string, e.g. "25" or "9.99"'),
      asset: z.enum(['USDT', 'TRX']).optional().describe('USDT (default) or TRX'),
      reference: z.string().max(200).optional().describe('Your order id; "{id}" is replaced with the intent id. Use it to find the intent again with list_payments.'),
      description: z.string().max(500).optional().describe('Shown to the customer on the checkout page'),
      metadata: z.record(z.unknown()).optional().describe('Up to 4 KB of your own JSON, never shown to the customer'),
      successUrl: z.string().url().optional().describe('Where the checkout sends the customer after payment; "{id}" is replaced'),
      cancelUrl: z.string().url().optional().describe('Where the checkout sends the customer on cancel'),
      expiresInMinutes: z.number().int().min(1).max(10080).optional().describe('How long the checkout stays open (default: gateway setting, usually 30)'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, guarded(async (args) => summary(await gw.payments.create({ ...args, ...(config.webhookUrl ? { webhookUrl: config.webhookUrl } : {}) }))))

  server.registerTool('get_payment_intent', {
    title: 'Get payment intent',
    description: 'Fetch one payment intent by id with its current status, confirmations, matched on-chain transfers (payments[]) and audit trail (events[]). Poll this to learn when an order is paid.',
    inputSchema: { id: z.string().regex(INTENT_ID_RE, 'an intent id looks like pi_ followed by 16 characters').describe('Intent id, e.g. pi_3k9f0z1qvh8m2tpb') },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, guarded(async ({ id }) => summary(await gw.payments.get(id))))

  server.registerTool('list_payments', {
    title: 'List payments',
    description: 'List payment intents, newest first, optionally filtered by status and/or your exact reference. Use reference to recover an intent whose create response was lost.',
    inputSchema: {
      status: z.enum(INTENT_STATUSES).optional(),
      reference: z.string().max(200).optional().describe('Exact match on the reference you passed at creation'),
      limit: z.number().int().min(1).max(200).optional().describe('Page size, default 50'),
      offset: z.number().int().min(0).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, guarded(async (args) => {
    const page = await gw.payments.list(args)
    return { ...page, items: page.items.map(summary) }
  }))

  server.registerTool('gateway_health', {
    title: 'Gateway health',
    description: 'Public health of the gateway: ok, network (mainnet | nile | shasta), address strategy, required confirmations and watcher stats. Call it once to make sure you are on the network you expect.',
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, guarded(() => gw.health()))

  return { server, gw }
}
