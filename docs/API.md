# HTTP API

All paths are relative to where the router is mounted (`/` for the standalone server; e.g. `/pay` on aqaddoura.com's API host).

## Authentication

Merchant endpoints under `/api/v1/*` (except `/api/v1/public/*`) require an API key:

```
Authorization: Bearer <key>
```
or `X-Api-Key: <key>`. Missing/invalid/revoked → `401 { "error": { "code": "unauthorized" } }`. Thirty wrong (non-empty) keys from one IP within 15 minutes lock that IP out of `/api/v1/*` for the rest of the window: every request from it, even with the right key, gets `429 { "error": { "code": "rate_limited" } }` until it ends — so do not share an egress IP with something that guesses keys.

Two kinds of key work here:

- the **master key** (`GATEWAY_API_KEY` from the environment) — everything, including key management;
- a **scoped key** (`gwk_…`, minted from the master key) — only the endpoints its scopes cover; anything else → `403 { "error": { "code": "insufficient_scope", "message": "this endpoint requires scope payments:read" } }`. Each endpoint below names its scope; the scope → endpoint table, minting, storage and rotation live in [KEYS.md](KEYS.md).

A typed client for all of this: [SDK.md](SDK.md).

## Errors

```json
{ "error": { "code": "validation_error", "message": "amount must be greater than zero", "field": "amount" } }
```
Codes: `validation_error` (400), `bad_request` (400), `unauthorized` (401), `insufficient_scope` (403), `not_found` (404), `payload_too_large` (413), `rate_limited` (429), `internal_error` (500).

## Objects

### PaymentIntent

| field | type | notes |
| --- | --- | --- |
| `id` | `pi_…` | 16 base-36 chars |
| `status` | `pending` `confirming` `paid` `underpaid` `expired` | |
| `asset` | `USDT` \| `TRX` | |
| `network` | `mainnet` \| `nile` \| `shasta` | |
| `amount` | decimal string | what you asked for |
| `expectedAmount` | decimal string | what the customer must send — show this, not `amount`. Equal to `amount` unless the `static` strategy had to tag it (`25.0042`) because another open order on the shared address already uses that amount |
| `receivedAmount` | decimal string | confirmed sum so far |
| `address` | base58 | deposit address |
| `addressIndex` | int \| null | HD index (`hd` strategy) |
| `strategy` | `hd` \| `static` | |
| `reference`, `description` | string \| null | yours |
| `metadata` | object | yours, ≤ 4 KB |
| `webhookUrl`, `successUrl`, `cancelUrl` | url \| null | |
| `confirmations`, `requiredConfirmations` | int | progress of the slowest contributing tx |
| `paidLate` | bool | paid after expiry within the 24 h grace |
| `createdAt`, `updatedAt`, `expiresAt`, `paidAt` | ISO 8601 | |
| `payments[]` | Payment | on-chain transfers matched to this intent |
| `events[]` | Event | audit trail (only on `GET /api/v1/payments/:id`) |
| `checkoutUrl` | url | hosted checkout |

### Payment

`{ txId, from, amount, blockNumber, confirmations, confirmed, dropped, timestamp, explorerUrl }`

`dropped: true` marks a transfer that was seen but then vanished from the chain (reorg before solidity: absent from the feeds and unknown to the node for three consecutive polls) or whose receipt says it failed. Dropped transfers never count towards `receivedAmount`; if one comes back it is revived automatically.

### Event

`{ type, at, data }` — append-only, oldest first. Types: `payment.seen` (a transfer was matched: `txId from amount blockNumber confirmations`), `payment.dropped` (`txId amount reason`), `payment.revived`, `payment.confirming`, `payment.paid` (`received expected late txIds`), `payment.underpaid`, `payment.expired`, `payment.reverted` (every counted transfer was dropped; `to` is `pending` or `expired`).

### Matching

A transfer is credited to an order on the same address and asset that was open when it landed:

1. **memo** — a TRX transfer whose memo (the `data` field) is an intent id goes to that intent, whatever the amount. TRC-20 transfers have no memo.
2. **exact amount** (`static` strategy) — the tagged `expectedAmount` identifies the order.
3. **address** (`hd` strategy) — the address is unique to the order, so any amount counts; partial payments add up and over-payments are accepted.

Live orders win over expired ones in the grace window. Once a transfer is credited it stays with that order.

## Endpoints

### `POST /api/v1/payments` — create (scope `payments:create`)

```json
{
  "amount": "25",                 // string or number, ≤ 6 decimals, > 0
  "asset": "USDT",                // USDT (default) | TRX
  "reference": "order-1042",      // optional, ≤ 200 chars
  "description": "Consulting",    // optional, ≤ 500 chars, shown on checkout
  "metadata": { "email": "…" },   // optional object, ≤ 4 KB, never shown to the customer
  "webhookUrl": "https://…",      // optional http(s); host restrictions in WEBHOOKS.md
  "successUrl": "https://…/thanks?pi={id}", // optional; "{id}" is replaced with the new intent id (also in cancelUrl and reference)
  "cancelUrl": "https://…",       // optional
  "expiresInMinutes": 30          // optional, 1 … 10080
}
```
→ `201 PaymentIntent`

Returns `201 PaymentIntent`. Validation runs before any address index or amount tag is consumed.

### `GET /api/v1/payments?status=&reference=&limit=50&offset=0` — list (scope `payments:read`)
→ `{ items: PaymentIntent[], total, limit, offset }` newest first. `reference` is an exact match on the value you passed at creation (after `{id}` substitution) — the way to find your order again when a create response was lost. `limit` 1 … 200.

### `GET /api/v1/payments/:id` — fetch (scope `payments:read`; includes `payments[]` and `events[]`)

### `GET /api/v1/payments/:id/events` — audit trail for one intent (scope `payments:read`)
→ `{ items: Event[] }`

### `GET /api/v1/payments/:id/webhooks` — deliveries for one intent (scope `webhooks:read`)
→ `{ items: WebhookDelivery[] }` with `{ id, intentId, event, url, payload, status, attempts, nextAttemptAt, lastStatus, lastError, createdAt, deliveredAt }`

### `GET /api/v1/webhooks?limit=100` — recent deliveries across all intents (scope `webhooks:read`)

### `POST /api/v1/webhooks/:id/redeliver` — queue a delivery again (scope `webhooks:redeliver`; status → `pending`)

### Keys (master key only)

#### `POST /api/v1/keys` — mint a scoped key
```json
{ "name": "shop backend", "scopes": ["payments:create", "payments:read"] }
```
→ `201 { id: "ak_…", name, prefix: "gwk_abcd1234", scopes, createdAt, lastUsedAt: null, revokedAt: null, key: "gwk_…" }` — `key` is the plaintext and is **never returned again**.

#### `GET /api/v1/keys` — list
→ `{ items: ApiKey[] }` (no secrets; `prefix` identifies a key).

#### `DELETE /api/v1/keys/:id` — revoke
→ the key with `revokedAt` set. Immediate; requests with that key get `401` from then on.

### `GET /api/v1/stats` — dashboard numbers (scope `stats:read`)
```json
{ "total": 4, "byStatus": { "pending": 3, "paid": 1 }, "paidVolume": { "USDT": "1", "TRX": "0" },
  "paid24h": { "count": 1, "USDT": "1", "TRX": "0" },
  "daily": [{ "date": "2026-12-04", "count": 1, "USDT": "1", "TRX": "0" }, "… 14 days"],
  "network": "nile", "strategy": "static", "watcher": { "ticks": 11, "errors": 0, "lastError": null, "lastTickAt": 1796412000000, "matched": 1, "unmatched": 0 } }
```

### Public (no key, CORS `*`, rate-limited)

- `GET /api/v1/public/payments/:id` — the subset the checkout page needs: `id status asset network amount receivedAmount address addressUrl description reference confirmations requiredConfirmations exactAmountRequired successUrl cancelUrl createdAt expiresAt paidAt payments[] branding`
- `GET /pay/:id` — hosted checkout page (per-request nonce CSP; embeddable by the merchant)
- `GET /pay/:id/qr.svg` — QR of the deposit address
- `GET /dashboard` — merchant dashboard (asks for the API key client-side; CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, never cached)
- `GET /health` — `{ ok, network, strategy, requiredConfirmations, watcher }`; `ok` is `true` whenever the process answers, `watcher: { ticks, errors, lastError, lastTickAt, matched, unmatched, dropped }` tells you whether chain polling is healthy

### Documentation (no key)

- `GET /llms.txt` — index of this documentation for agents ([llmstxt.org](https://llmstxt.org)); every link is absolute under the gateway's public URL
- `GET /docs/llms-full.txt` — all docs in one file
- `GET /docs/<name>.md` — `AGENTS.md`, `API.md`, `SDK.md`, `MCP.md`, `KEYS.md`, `WEBHOOKS.md`, `DEPLOY.md`, `INTEGRATION.md` as `text/markdown` (README, ARCHITECTURE and SECURITY are linked to the public repository)

## Polling vs webhooks

Use webhooks for fulfilment and `GET /api/v1/payments/:id` as the source of truth when a webhook arrives (or if you miss one). The checkout page itself only ever uses the public endpoint.
