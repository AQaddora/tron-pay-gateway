# HTTP API

All paths are relative to where the router is mounted (`/` for the standalone server; e.g. `/pay` on aqaddoura.com's API host).

## Authentication

Merchant endpoints under `/api/v1/*` (except `/api/v1/public/*`) require the API key:

```
Authorization: Bearer <GATEWAY_API_KEY>
```
or `X-Api-Key: <GATEWAY_API_KEY>`. Missing/invalid → `401 { "error": { "code": "unauthorized" } }`.

## Errors

```json
{ "error": { "code": "validation_error", "message": "amount must be greater than zero", "field": "amount" } }
```
Codes: `validation_error` (400), `bad_request` (400), `unauthorized` (401), `not_found` (404), `rate_limited` (429), `internal_error` (500).

## Objects

### PaymentIntent

| field | type | notes |
| --- | --- | --- |
| `id` | `pi_…` | 16 base-36 chars |
| `status` | `pending` `confirming` `paid` `underpaid` `expired` | |
| `asset` | `USDT` \| `TRX` | |
| `network` | `mainnet` \| `nile` \| `shasta` | |
| `amount` | decimal string | what you asked for |
| `expectedAmount` | decimal string | what the customer must send (`static` adds a tag, e.g. `25.0042`) |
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

### `POST /api/v1/payments` — create

```json
{
  "amount": "25",                 // string or number, ≤ 6 decimals, > 0
  "asset": "USDT",                // USDT (default) | TRX
  "reference": "order-1042",      // optional, ≤ 200 chars
  "description": "Consulting",    // optional, ≤ 500 chars, shown on checkout
  "metadata": { "email": "…" },   // optional object, ≤ 4 KB, never shown to the customer
  "webhookUrl": "https://…",      // optional http(s)
  "successUrl": "https://…/thanks?pi={id}", // optional; "{id}" is replaced with the new intent id (also in cancelUrl and reference)
  "cancelUrl": "https://…",       // optional
  "expiresInMinutes": 30          // optional, 1 … 10080
}
```
→ `201 PaymentIntent`

Returns `201 PaymentIntent`. Validation runs before any address index or amount tag is consumed.

### `GET /api/v1/payments?status=&limit=50&offset=0` — list
→ `{ items: PaymentIntent[], total, limit, offset }` newest first.

### `GET /api/v1/payments/:id` — fetch (includes `payments[]` and `events[]`)

### `GET /api/v1/payments/:id/events` — audit trail for one intent
→ `{ items: Event[] }`

### `GET /api/v1/payments/:id/webhooks` — deliveries for one intent
→ `{ items: WebhookDelivery[] }` with `{ id, intentId, event, url, payload, status, attempts, nextAttemptAt, lastStatus, lastError, createdAt, deliveredAt }`

### `GET /api/v1/webhooks?limit=100` — recent deliveries across all intents

### `POST /api/v1/webhooks/:id/redeliver` — queue a delivery again (status → `pending`)

### `GET /api/v1/stats` — dashboard numbers
```json
{ "total": 4, "byStatus": { "pending": 3, "paid": 1 }, "paidVolume": { "USDT": "1", "TRX": "0" },
  "paid24h": { "count": 1, "USDT": "1", "TRX": "0" },
  "daily": [{ "date": "2026-12-04", "count": 1, "USDT": "1", "TRX": "0" }, "… 14 days"],
  "network": "nile", "strategy": "static", "watcher": { "ticks": 11, "errors": 0, "lastError": null, "lastTickAt": 1796412000000, "matched": 1, "unmatched": 0 } }
```

### Public (no key, CORS `*`, rate-limited)

- `GET /api/v1/public/payments/:id` — the subset the checkout page needs: `id status asset network amount receivedAmount address addressUrl description reference confirmations requiredConfirmations exactAmountRequired successUrl cancelUrl createdAt expiresAt paidAt payments[] branding`
- `GET /pay/:id` — hosted checkout page
- `GET /pay/:id/qr.svg` — QR of the deposit address
- `GET /dashboard` — merchant dashboard (asks for the API key client-side)
- `GET /health` — `{ ok, network, strategy, requiredConfirmations, watcher }`

## Polling vs webhooks

Use webhooks for fulfilment and `GET /api/v1/payments/:id` as the source of truth when a webhook arrives (or if you miss one). The checkout page itself only ever uses the public endpoint.
