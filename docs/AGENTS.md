# Integrate a store as an agent

This page is for an AI agent (or a developer in a hurry) that has to wire a shop to a running tron-pay-gateway **without ever touching the merchant's secrets**. Follow it top to bottom; every step is checkable.

If you can only fetch one more file, fetch [`llms-full.txt`](llms-full.txt) — it is every doc concatenated.

## 0. What you are integrating

- The gateway is already running somewhere, mounted at a **base URL** such as `https://api.aqaddoura.com/pay`. Everything below is relative to it.
- You get **one scoped API key** from the operator (format `gwk_…`, 44 chars). It can do what its scopes allow and nothing else — see [KEYS.md](KEYS.md). For a store you need `payments:create` and `payments:read`. Check the shape at boot (`API_KEY_RE` from the SDK) and refuse anything else: if you were handed the master key by mistake, say so instead of using it.
- You get **one webhook secret** (`GATEWAY_WEBHOOK_SECRET`) only if the store receives webhooks itself. Polling alone needs no secret.
- You never need, and must never ask for, the **master key**, the **xpub**, a **mnemonic** or any wallet credential. If someone offers them, decline and ask for a scoped key instead.

## 1. Where secrets may live

| Secret | Allowed homes | Never |
| --- | --- | --- |
| scoped API key | the store's server-side environment (`.env` outside the repo, a secret manager, a 0600 file your process reads at startup — the MCP server does this via `GATEWAY_API_KEY_FILE`; the SDK itself only takes `apiKey`) | source code, git, the browser, a chat transcript, a log line, a URL, an MCP config JSON that is committed |
| webhook secret | same as above, on the host that receives webhooks | anywhere a customer can reach |
| master key | the operator's machine / the gateway host only | any agent, any store, any CI |

Rules of thumb:

- Read keys from the environment at startup. Fail loudly if missing; never fall back to a literal.
- Print at most the first 12 characters (`gwk_abcd1234`) when you must identify a key; the API's key list shows exactly that prefix.
- Lost or leaked? Revoke and mint a new one (operator: `node bin/apikeys.js revoke <ak_id>`). Revocation is immediate.

## 2. Check the gateway first

```bash
curl -s https://api.example.com/pay/health
# {"ok":true,"network":"mainnet","strategy":"hd","requiredConfirmations":19,"watcher":{...}}
```

`network` must be the one you expect (`mainnet` for real money; `nile`/`shasta` are testnets). Every API response repeats `network`; a backend should assert it once at boot. `ok` is `true` whenever the process answers; chain-polling trouble shows up in `watcher.errors` / `watcher.lastError`, not in `ok`.

## 3. Pick an integration surface

| You are… | Use | Doc |
| --- | --- | --- |
| writing Node/TypeScript | `tron-pay-gateway/client` (`GatewayClient`); `baseUrl` is the mount URL you were given, with or without a trailing slash | [SDK.md](SDK.md) |
| an AI agent in Claude Code / Claude Desktop / Cursor | the MCP server `tron-pay-gateway-mcp` | [MCP.md](MCP.md) |
| anything else | four HTTP calls | [API.md](API.md) |

All three hit the same endpoints with the same scoped key.

## 4. The flow, end to end

```
store backend ──create intent──▶ gateway ──▶ checkoutUrl ──▶ customer pays on-chain
      ▲                                                            │
      └── webhook payment.paid (signed) + GET /payments/:id ◀─ watcher sees transfer
```

1. **Create** an intent per order: amount, asset, `reference` = your order id, `successUrl` with `{id}` so the thank-you page knows the intent, optional `webhookUrl`.
2. **Redirect** the customer to `checkoutUrl` (the hosted page handles QR, countdown, live status).
3. **Learn it is paid** by webhook (preferred) *and* by re-fetching `GET /api/v1/payments/:id` before fulfilling. The rule is one rule everywhere in these docs: **verify the signature, then re-fetch, then fulfil on `status === 'paid'` only.** The webhook tells you *when* to look; the API tells you *what is true*.
4. **Reconcile** with `GET /api/v1/payments?reference=<order id>` whenever you are unsure (lost response, restart, duplicate click). Creating is not idempotent and the gateway does not enforce unique references — the list is newest first, so `items[0]` is the latest attempt; look before you retry.

### Minimal Node store (SDK)

```js
import express from 'express'
import { randomUUID } from 'node:crypto'
import { GatewayClient, parseWebhook, GatewayError } from 'tron-pay-gateway/client'

const gw = new GatewayClient({ baseUrl: process.env.GATEWAY_URL, apiKey: process.env.GATEWAY_API_KEY })
const health = await gw.health()
if (health.network !== process.env.EXPECT_NETWORK) throw new Error(`gateway is on ${health.network}`)

const app = express()
const orders = new Map() // your DB

app.post('/checkout', express.json(), async (req, res) => {
  const orderId = randomUUID()
  const pi = await gw.payments.create({
    amount: '25', asset: 'USDT', reference: orderId, description: 'Hat',
    successUrl: `${process.env.SITE}/thanks?pi={id}`, webhookUrl: `${process.env.SITE}/hooks/tron`,
  })
  orders.set(orderId, { intentId: pi.id, paid: false })
  res.json({ checkoutUrl: pi.checkoutUrl })
})

// raw body: the signature covers the exact bytes
app.post('/hooks/tron', express.raw({ type: 'application/json' }), async (req, res) => {
  let event
  try {
    event = parseWebhook({ secret: process.env.GATEWAY_WEBHOOK_SECRET, header: req.get('x-tron-gateway-signature'), body: req.body.toString() })
  } catch (err) {
    if (err instanceof GatewayError && err.code === 'bad_signature') return res.sendStatus(400)
    throw err
  }
  if (event.type === 'payment.paid') {
    let fresh
    try {
      fresh = await gw.payments.get(event.data.id) // trust the API, not just the webhook body
    } catch {
      return res.sendStatus(503) // gateway unreachable right now: a non-2xx makes it retry this delivery
    }
    if (fresh.status === 'paid') markPaid(fresh.reference)
  }
  res.sendStatus(200) // 2xx = delivered; anything else is retried on the schedule for ~2 days
})
```

Dedupe on `x-tron-gateway-delivery` before doing work (the sample store does), and answer non-2xx only when you *want* a retry.

A complete runnable version with tests lives in [`examples/sample-store/`](https://github.com/AQaddora/tron-pay-gateway/tree/main/examples/sample-store).

## 5. Webhook verification, exactly

- Header `x-tron-gateway-signature: t=<unix ms>,v1=<hex>`; `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`.
- Verify over the **raw** request body. Do not `JSON.parse` then re-stringify.
- Reject if `|now − t| > 5 min`. Compare in constant time (`parseWebhook` / `verifySignature` do all this).
- `event.data` is the merchant `PaymentIntent` with `payments[]`, without `events[]` and without `checkoutUrl`. Rely on `data.id` (and `data.reference`) and re-fetch the rest.
- Dedupe on `x-tron-gateway-delivery` (stable per delivery) or `event.id`.
- Any non-2xx answer (400 included) is retried on the schedule for ~2 days; a 2xx ends the delivery. If you rotate the secret, old failed deliveries can be re-sent from the dashboard.
- Test your receiver without paying: sign a payload yourself with `signPayload(secret, body)` from the SDK and POST it (see [WEBHOOKS.md](WEBHOOKS.md#testing-your-receiver)).
- Only `payment.paid` fulfils. `payment.confirming` is UI. `payment.expired` may be followed by `payment.paid` with `paidLate: true` — handle a late payment as a payment.
- Answer within 10 s with 2xx; queue slow work.

Full details and Python/PHP verifiers: [WEBHOOKS.md](WEBHOOKS.md).

## 6. Statuses you will see

| status | meaning | your action |
| --- | --- | --- |
| `pending` | waiting for a transfer | show checkout |
| `confirming` | transfer seen, counting confirmations | show progress |
| `paid` | confirmed sum ≥ expected | **fulfil** |
| `expired` | no transfer by `expiresAt`; still watched 24 h | offer a new checkout; if it later turns `paid`, fulfil |
| `underpaid` | expired, everything confirmed, sum < expected (terminal) | contact the customer; the gateway cannot refund |

On the `static` strategy `expectedAmount` can differ from `amount`: when another open order already uses the same amount on the shared address, the new order gets a tag in the last four decimals (`25.0042`) so transfers can be told apart — the first order for an amount keeps it exact. Always show `expectedAmount`, never `amount`, to the customer. Over-payment is accepted and reported in `receivedAmount`.

## 7. What never to do

- Never embed the key in the front-end or in a URL. The public endpoint (`/api/v1/public/payments/:id`) exists for the browser and needs no key.
- Never mark an order paid from the webhook body alone: verify the signature *and* re-fetch the intent, every time.
- Never use the master key where a scoped key would do. If a tool asks for "the API key", give it a scoped one.
- Never create intents in a loop on retries without checking `list_payments`/`payments.list({ reference })` first — every create reserves an address or an amount.
- Never go live without `network === 'mainnet'` in `/health` and a `GATEWAY_MAX_AMOUNT` on the gateway.

## 8. Done-check

- [ ] `health.network` asserted at boot
- [ ] key loaded from env, nowhere else; no secret in git (`git grep gwk_` is empty)
- [ ] create → redirect to `checkoutUrl` works on the testnet
- [ ] webhook verified on raw body, deduped, answers 2xx
- [ ] fulfilment only on `paid`, confirmed by `GET /payments/:id`
- [ ] reconciliation by `reference` exists
