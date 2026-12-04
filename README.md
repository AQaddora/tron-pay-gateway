# tron-pay-gateway

[![gateway CI](https://github.com/AQaddora/aqaddoura.com/actions/workflows/gateway-ci.yml/badge.svg)](https://github.com/AQaddora/aqaddoura.com/actions/workflows/gateway-ci.yml) [![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Self-hosted, open-source payment gateway for **TRON**. Accept **USDT (TRC-20)** and **TRX** on your own server, with no custodian, no KYC middleman and no fees beyond network costs.

- **Payment intents** — your backend asks for "25 USDT for order #1042" and gets back a checkout link.
- **A deposit address or unique amount per order** — either a fresh HD-derived address per order (funds land straight in your wallet, no private key on the server) or one merchant address with a unique amount tag per open order.
- **Chain watcher** — polls TronGrid (or your own node), detects incoming USDT/TRX transfers, tracks confirmations and moves orders through `pending → confirming → paid`.
- **Signed webhooks** with durable, exponential-backoff retries and a one-line verifier for your backend.
- **Hosted checkout page** — QR code, copy buttons, live confirmation progress, countdown, success/expired/underpaid states, merchant branding.
- **Merchant dashboard** — stats, 14-day chart, searchable payment list, detail drawer, webhook log with resend.
- **One dependency-light Node package** — Express + SQLite; runs standalone or mounted inside an existing Express app.
- **MIT licensed.** Tested with Node's built-in test runner, including a live replay against the Nile testnet.

| Checkout | Paid | Dashboard |
| --- | --- | --- |
| ![checkout](docs/images/checkout.png) | ![paid](docs/images/checkout-paid.png) | ![dashboard](docs/images/dashboard.png) |

> First live store: [aqaddoura.com/store](https://aqaddoura.com/store) runs on this gateway (see [`docs/INTEGRATION.md`](docs/INTEGRATION.md) for exactly how).

---

## Quick start (5 minutes, testnet)

```bash
git clone https://github.com/AQaddora/aqaddoura.com.git
cd aqaddoura.com/gateway
npm install
cp .env.example .env
```

Edit `.env`:

```ini
GATEWAY_API_KEY=$(openssl rand -hex 24)          # paste the value, not the command
GATEWAY_WEBHOOK_SECRET=$(openssl rand -hex 24)
GATEWAY_STRATEGY=static
GATEWAY_ADDRESS=T...                             # your TRON address
TRON_NETWORK=nile                                # testnet; switch to mainnet when ready
GATEWAY_BRAND_NAME=My Shop
```

```bash
npm start
# [gateway] listening on http://localhost:3100  (network: nile, strategy: static)
```

Create a payment:

```bash
curl -s -X POST http://localhost:3100/api/v1/payments \
  -H "Authorization: Bearer $GATEWAY_API_KEY" -H 'content-type: application/json' \
  -d '{"amount":"25","asset":"USDT","reference":"order-1042","description":"Consulting hour",
       "webhookUrl":"https://your-shop.example/hooks/tron","successUrl":"https://your-shop.example/thanks"}'
```

```json
{ "id": "pi_h7z3jpltorz9gssv", "status": "pending", "asset": "USDT", "amount": "25", "expectedAmount": "25",
  "address": "T…", "checkoutUrl": "http://localhost:3100/pay/pi_h7z3jpltorz9gssv", "expiresAt": "…", "...": "..." }
```

Send the customer to `checkoutUrl`. Get free Nile test USDT from the [Nile faucet](https://nileex.io/join/getJoinPage), pay, and watch the page flip to **Paid** after 19 blocks (~1 minute). Open `http://localhost:3100/dashboard` and paste your API key to see it there.

---

## How it works

```
 your backend ──POST /api/v1/payments──▶ gateway ──▶ SQLite (intents, payments, webhooks)
                                            │
 customer ──▶ /pay/:id (checkout page) ◀────┤  polls /api/v1/public/payments/:id every 4s
                                            │
 TronGrid ◀── watcher polls every 10s ──────┤  incoming TRC-20 / TRX transfers per open address
                                            │
 your backend ◀── signed webhook ───────────┘  payment.confirming / paid / underpaid / expired
```

### Address strategies

| | `hd` (recommended) | `static` |
| --- | --- | --- |
| What the customer sees | A fresh address per order | Your one address + an exact amount like `25.0042` |
| How orders are matched | By address | By exact amount (TRC-20 has no memo field) |
| Partial / over payment | Summed, over-payment is fine | Must pay the exact amount |
| Setup | Export the account **xpub** for `m/44'/195'/0'` from your wallet (`node bin/keys.js xpub`) | Paste your address |
| Watch out for | Wallet gap limits: fund from a wallet that scans ≥ 20 unused addresses, or sweep periodically | Many unrelated inbound transfers on the same address slow polling |
| Keys on the server | None (xpub only, cannot spend) | None |

With `hd`, index `0/i` is derived for order `i`. Verify with your wallet before going live: `node bin/keys.js check <xpub> 0 <first-receive-address>`.

### Confirmations

TRON finalises a block once ⅔ of the 27 super-representatives have built on it, roughly **19 blocks ≈ 57 s**. That is the default `GATEWAY_REQUIRED_CONFIRMATIONS`. The watcher reads both the confirmed and the unconfirmed feeds, so the checkout page shows "Transaction detected" within seconds and then counts confirmations up to the threshold.

### Order lifecycle

```
pending ──(transfer seen)──▶ confirming ──(≥ required confirmations, sum ≥ amount)──▶ paid
   │                             │
   │ (expiry, nothing seen)      │ (expired, confirmed sum < amount)
   ▼                             ▼
expired ──(paid within 24h grace)──▶ paid (paidLate: true)     underpaid
```

Every transition except `pending → confirming` is idempotent and fires exactly one webhook. Expired orders keep their address/amount reserved and stay watched for `GATEWAY_EXPIRED_GRACE_HOURS` (default 24) so a slow payer is still credited.

---

## Use it as a library

```js
import express from 'express'
import { createGateway } from 'tron-pay-gateway'

const gateway = createGateway({
  dbPath: './data/gateway.db',
  apiKey: process.env.GATEWAY_API_KEY,
  webhookSecret: process.env.GATEWAY_WEBHOOK_SECRET,
  strategy: 'hd',
  xpub: process.env.GATEWAY_XPUB,
  network: 'mainnet',
  tronApiKey: process.env.TRON_API_KEY,          // optional, raises TronGrid limits
  publicUrl: 'https://api.your-shop.example/pay', // where the router is mounted
  branding: { name: 'Your Shop', accent: '#c41e3a', logoUrl: 'https://…/logo.png' },
})

const app = express()
app.use('/pay', gateway.router)   // checkout: /pay/pay/:id, api: /pay/api/v1/…, dashboard: /pay/dashboard
app.listen(4000, () => gateway.start())

// In-process, no HTTP round-trip needed. "{id}" in reference/successUrl/cancelUrl
// becomes the new intent id, so the thank-you page knows which order it is.
const intent = gateway.intents.create({ amount: '25', asset: 'USDT', reference: 'order-1042', successUrl: 'https://your-shop.example/thanks?pi={id}' })
console.log(gateway.checkoutUrl(intent.id))

// Prefer env-driven config? optionsFromEnv() reads the same GATEWAY_* / TRON_* vars as bin/server.js:
// createGateway({ ...optionsFromEnv(process.env, { root: __dirname, mount: '/pay' }), branding: {...} })
```

Verify webhooks in your backend:

```js
import { verifySignature } from 'tron-pay-gateway/webhooks'

app.post('/hooks/tron', express.raw({ type: 'application/json' }), (req, res) => {
  const ok = verifySignature({ secret: process.env.GATEWAY_WEBHOOK_SECRET, header: req.get('x-tron-gateway-signature'), body: req.body.toString() })
  if (!ok) return res.status(400).end()
  const event = JSON.parse(req.body)
  if (event.type === 'payment.paid') fulfil(event.data.reference)
  res.status(200).end()
})
```

---

## Reference

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — design record: stack, payment flow, data model, security model, network switch, repo layout, decisions log
- [`docs/API.md`](docs/API.md) — every endpoint, request and response shape
- [`docs/WEBHOOKS.md`](docs/WEBHOOKS.md) — events, signature scheme, retry schedule, verification in Node/Python/PHP
- [`docs/DEPLOY.md`](docs/DEPLOY.md) — systemd + nginx, mainnet checklist, backups, TronGrid keys, running your own node
- [`docs/INTEGRATION.md`](docs/INTEGRATION.md) — how aqaddoura.com wires its store to the gateway
- [`.env.example`](.env.example) — all configuration, documented

## Development

Contributions welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md); security reports go through [`SECURITY.md`](SECURITY.md).

```bash
npm test                 # unit + HTTP tests (node:test, no network)
npm run test:live        # read-only replay against the Nile testnet (needs internet)
npm run test:coverage
npm run dev              # standalone server with --watch
```

```
src/
├── index.js        createGateway(): wires everything, exports helpers
├── http.js         Express router: merchant API, public API, checkout, dashboard
├── intents.js      validation, address/amount assignment, expiry
├── watcher.js      TronGrid polling, matching, confirmations, settlement
├── webhooks.js     signing, verification, durable retry dispatcher
├── store.js        SQLite schema + queries (better-sqlite3)
├── serialize.js    wire shapes (merchant + public views)
└── tron/
    ├── address.js  base58check ⇄ hex, validation
    ├── hd.js       xpub → per-order address (BIP32 + keccak)
    ├── amount.js   decimal strings ⇄ integer base units
    └── client.js   TronGrid HTTP client (TRC-20 + TRX feeds, head block, tx info)
public/             checkout.html, dashboard.html, gateway.css
bin/                server.js (standalone), keys.js (xpub helper)
test/               *.test.js + fixtures captured from Nile
```

## Security notes

- The server never holds a private key. `hd` needs only an xpub; `static` needs only an address.
- The merchant API key and webhook secret must be ≥ 16 characters; the gateway refuses to start otherwise. Compare-safe checks are used everywhere.
- Public endpoints expose only what the checkout page needs (no metadata, no webhook URL) and are rate-limited per IP.
- Set `GATEWAY_MAX_AMOUNT` to cap accidental "25000 instead of 25" intents.
- Webhook payloads are signed with a timestamp; verifiers reject anything older than 5 minutes by default.
- Run behind TLS. The dashboard stores the API key in `sessionStorage` for the tab only.

## Roadmap / not yet

- Address-pool strategy (pre-generated addresses without an xpub)
- Multiple merchants / API keys per instance
- TRC-20 tokens other than USDT (the client is generic; config is not yet)
- Refund helpers (require a signing key by design, so they will live in a separate, opt-in module)

## License

[MIT](LICENSE) © Ahmed Qaddoura
