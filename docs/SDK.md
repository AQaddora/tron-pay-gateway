# JS/TS SDK — `tron-pay-gateway/client`

A zero-dependency client for the merchant API, with TypeScript declarations. Node ≥ 20 (uses global `fetch`). It is part of the `tron-pay-gateway` package: install the package (or depend on it by path, as the monorepo does) and import the `client` subpath.

```js
import { GatewayClient, GatewayError, parseWebhook } from 'tron-pay-gateway/client'

const gw = new GatewayClient({
  baseUrl: 'https://api.aqaddoura.com/pay',   // where the gateway is mounted (trailing slash optional)
  apiKey: process.env.GATEWAY_API_KEY,         // a scoped key; omit for public endpoints only
  timeoutMs: 15_000,                           // per request (default)
})
```

`baseUrl` is the gateway's mount URL — `http://localhost:3100` for a standalone server, `https://host/pay` when mounted under a prefix. The client only ever reads `apiKey`; loading it from a file or a secret manager is your process's job (one line: `apiKey: fs.readFileSync(process.env.GATEWAY_API_KEY_FILE, 'utf8').trim()`). `checkoutUrl` values in responses are built by the gateway from its own `GATEWAY_PUBLIC_URL`, not from your `baseUrl`.

## Methods

| call | HTTP | needs scope | returns |
| --- | --- | --- | --- |
| `gw.payments.create(input)` | `POST /api/v1/payments` | `payments:create` | `PaymentIntent` (with `checkoutUrl`) |
| `gw.payments.get(id)` | `GET /api/v1/payments/:id` | `payments:read` | `PaymentIntent` incl. `payments[]`, `events[]` |
| `gw.payments.list({ status?, reference?, limit?, offset? })` | `GET /api/v1/payments` | `payments:read` | `{ items, total, limit, offset }` |
| `gw.payments.events(id)` | `GET /api/v1/payments/:id/events` | `payments:read` | `IntentEvent[]` |
| `gw.payments.webhooks(id)` | `GET /api/v1/payments/:id/webhooks` | `webhooks:read` | `WebhookDelivery[]` |
| `gw.payments.waitFor(id, opts?)` | polls `get` | `payments:read` | the intent once its status is in `until` |
| `gw.webhooks.list({ limit? })` | `GET /api/v1/webhooks` | `webhooks:read` | `WebhookDelivery[]` |
| `gw.webhooks.redeliver(id)` | `POST /api/v1/webhooks/:id/redeliver` | `webhooks:redeliver` | `WebhookDelivery` |
| `gw.keys.create({ name, scopes })` | `POST /api/v1/keys` | master only | `CreatedApiKey` (plaintext `key`, once) |
| `gw.keys.list()` | `GET /api/v1/keys` | master only | `ApiKey[]` |
| `gw.keys.revoke(id)` | `DELETE /api/v1/keys/:id` | master only | `ApiKey` |
| `gw.stats()` | `GET /api/v1/stats` | `stats:read` | `Stats` |
| `gw.health()` | `GET /health` | none | `{ ok, network, strategy, requiredConfirmations, watcher }` |
| `gw.publicPayment(id)` | `GET /api/v1/public/payments/:id` | none | the checkout page's view |
| `gw.checkoutUrl(id)` | – | – | `<baseUrl>/pay/<id>` |
| `gw.request(method, path, { body?, auth? })` | anything | – | parsed JSON |

`create()` input is exactly the API body (see [API.md](API.md#post-apiv1payments--create)): `amount` (string or number), `asset`, `reference`, `description`, `metadata`, `webhookUrl`, `successUrl`, `cancelUrl`, `expiresInMinutes`. `"{id}"` inside `reference`, `successUrl` and `cancelUrl` is replaced with the new intent id by the gateway.

### `waitFor`

```js
const paid = await gw.payments.waitFor(pi.id, { until: ['paid', 'underpaid', 'expired'], intervalMs: 5_000, timeoutMs: 30 * 60_000, signal })
```

Defaults shown. Throws `GatewayError` with `code: 'timeout'` (the last intent is on `err.body`) or `'aborted'`. Remember that `expired` is not final — a late payment can still flip it to `paid`; webhooks are the reliable way to hear about that.

## Errors

Everything that goes wrong is a `GatewayError`:

```js
try {
  await gw.payments.create({ amount: '-1' })
} catch (err) {
  if (err instanceof GatewayError) console.log(err.status, err.code, err.field, err.message)
  // 400 'validation_error' 'amount' 'amount must be greater than zero'
}
```

| `code` | `status` | meaning |
| --- | --- | --- |
| `validation_error` | 400 | bad input; `field` names it |
| `bad_request` | 400 | malformed JSON |
| `unauthorized` | 401 | missing, wrong or revoked key |
| `insufficient_scope` | 403 | the key lacks the scope (or is not the master key) |
| `not_found` | 404 | unknown id |
| `payload_too_large` | 413 | request body over 64 kB (metadata is capped at 4 KB anyway) |
| `rate_limited` | 429 | public endpoint throttled |
| `internal_error` | 500 | gateway bug — report it |
| `missing_api_key` | `null` | you called an authenticated method on a client built without `apiKey` |
| `timeout` | `null` | request exceeded `timeoutMs`, or `waitFor` gave up |
| `network_error` | `null` | fetch failed (DNS, refused, TLS); `err.cause` has the original |
| `bad_response` | any | the server answered non-JSON (a proxy error page, for instance); `err.body` has the first 500 chars |

Branch on `code`, never on `message`.

## Webhooks

```js
import express from 'express'
import { parseWebhook, GatewayError } from 'tron-pay-gateway/client'

app.post('/hooks/tron', express.raw({ type: 'application/json' }), (req, res) => {
  let event
  try {
    event = parseWebhook({ secret: process.env.GATEWAY_WEBHOOK_SECRET, header: req.get('x-tron-gateway-signature'), body: req.body.toString() })
  } catch (err) {
    if (err instanceof GatewayError && err.code === 'bad_signature') return res.sendStatus(400)
    throw err
  }
  // event: { id, object: 'event', type: 'payment.paid' | …, created, data: PaymentIntent }
  res.sendStatus(200)
})
```

`parseWebhook` verifies the HMAC over the raw body, checks the 5-minute tolerance and parses in one step; it throws so a handler cannot forget the check. `event.data` is the merchant `PaymentIntent` with `payments[]` but without `events[]` or `checkoutUrl`.

Lower-level helpers, re-exported from the same module (also available from `tron-pay-gateway/webhooks`):

| helper | signature | use |
| --- | --- | --- |
| `verifySignature({ secret, header, body, toleranceMs?, now? })` | → `boolean` | when you prefer a boolean to an exception |
| `signPayload(secret, body, timestamp = Date.now())` | → `'t=<ms>,v1=<hex>'` | **test your receiver** without paying: sign a JSON body yourself and POST it with that value in `x-tron-gateway-signature` |
| `SIGNATURE_HEADER`, `EVENT_HEADER`, `DELIVERY_HEADER` | `'x-tron-gateway-signature'`, `'x-tron-gateway-event'`, `'x-tron-gateway-delivery'` | header names |

Scheme and retry schedule: [WEBHOOKS.md](WEBHOOKS.md).

## TypeScript

Types ship with the package (`src/client.d.ts`): `PaymentIntent`, `PublicPaymentIntent`, `Payment`, `IntentEvent`, `CreatePaymentInput`, `ListPaymentsParams`, `Page<T>`, `WebhookDelivery`, `WebhookEvent`, `ApiKey`, `CreatedApiKey`, `Stats`, `Health`, `Scope`, `IntentStatus`, `GatewayClientOptions`, `WaitForOptions`, `ErrorCode`.

```ts
import type { PaymentIntent, WebhookEvent } from 'tron-pay-gateway/client'
```

## Recipes

**Recover after a lost create response** — creating is not idempotent, so look before retrying:

```js
const { items } = await gw.payments.list({ reference: orderId }) // newest first; references are not unique
const pi = items[0] ?? await gw.payments.create({ amount, reference: orderId, … })
```

**Assert the network at boot**:

```js
const { network } = await gw.health()
if (network !== 'mainnet') throw new Error(`refusing to start against ${network}`)
```

**Mint a key for an agent** (master key, operator machine):

```js
const admin = new GatewayClient({ baseUrl, apiKey: process.env.GATEWAY_MASTER_KEY })
const { key } = await admin.keys.create({ name: 'claude agent', scopes: ['payments:create', 'payments:read'] })
// hand `key` over through a secret store; it is never shown again
```

Full worked example: [`examples/sample-store/`](https://github.com/AQaddora/tron-pay-gateway/tree/main/examples/sample-store).
