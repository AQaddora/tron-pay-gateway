# tron-pay-gateway — architecture and repo layout

Design record for the open-source TRON payment gateway. It states every decision the brief asked for (stack, payment flow, data model, security model, network switch, repo layout) and *why*, so the next contributor can tell a deliberate choice from an accident. The code in `src/` is the reference implementation of this document; where they disagree, fix one and say which.

Status: **v0.1 — decided and implemented.** Items marked *later* are decided but not built.

---

## 1. Goals and non-goals

**Goals**

1. A merchant can accept **USDT (TRC-20)** and **TRX** on their own server with no custodian, no KYC middleman and no fee beyond TRON network costs.
2. The server **never holds spending keys**. Nothing on the box can move funds.
3. One `npm install`, one SQLite file, one process. Runs standalone or mounted inside an existing Express app.
4. Every state change the merchant cares about is delivered as a **signed, retried webhook**, and is also readable by polling.
5. Testable without testnet funds (fixtures + a read-only replay of a real Nile transfer).

**Non-goals (for now)**

- Refunds, payouts, sweeping or anything that signs a transaction. Those need a key, so by design they live in a separate opt-in module (*later*).
- Multi-tenant SaaS (many merchants per instance). One instance = one merchant = one API key.
- Fiat pricing / exchange rates. The merchant quotes an asset amount; conversion is the merchant's job.
- Other chains or other TRC-20 tokens. The client is generic; only USDT is wired in config.

---

## 2. Stack

| Component | Decision | Why this, not that |
| --- | --- | --- |
| **API service** | Node ≥ 20, ES modules, Express 4, `better-sqlite3` (WAL). | The host site (`server/`) is already Express + SQLite on Node 20; a merchant can mount the router in-process with zero extra infrastructure. Postgres/Redis were rejected: a gateway for one merchant handles tens of orders a minute, not thousands, and a single file is the simplest thing to back up. |
| **TRON watcher** | Polling TronGrid HTTP (`/v1/accounts/:addr/transactions/trc20`, `/v1/accounts/:addr/transactions`, `wallet/getnowblock`, `wallet/gettransactioninfobyid`) every 10 s from the same process, pluggable `fetch`. | Blocks are 3 s and finality is ~57 s, so polling loses nothing against event streams. No WebSocket or full-node dependency; `TRON_BASE_URL` lets a merchant point at their own java-tron node. The watcher is a plain function with injected `now`, `client` and `store` so a tick is unit-testable. |
| **Checkout UI** | Server-rendered static HTML + vanilla JS (`public/checkout.html`), QR as SVG from the server, polls the public endpoint every 4 s. | No build step, no framework, cacheable, brandable through config. The customer page must work on any phone wallet browser; a React bundle buys nothing here. |
| **Merchant dashboard** | Same approach (`public/dashboard.html`), API key kept in `sessionStorage`. | Operational view only; it is not the system of record. |
| **SDK** | (a) the package itself as an in-process library (`createGateway`, `gateway.intents.create`), (b) `tron-pay-gateway/webhooks` for signature verification, (c) the plain HTTP API as the language-neutral contract, with verifier snippets for Node, Python and PHP in `docs/WEBHOOKS.md`. A thin typed HTTP client (`tron-pay-gateway/client`) is *later*; the API is small enough (4 calls) that `fetch` is the SDK. | Shipping clients in five languages before anyone asks is maintenance without users. The webhook verifier is the one piece every integrator must get right, so that ships first. |
| **Crypto libs** | `@scure/bip32`, `@scure/bip39`, `@noble/curves`, `@noble/hashes`. | Audited, dependency-free, pure JS. TronWeb was rejected: it pulls a large tree and a signing surface we do not want on the server. |
| **Tests** | `node:test` + `node --test`, fixtures captured from Nile, live replay behind `TRON_LIVE=1`. | Zero test dependencies; the live test proves the real API shape without needing funds. |

---

## 3. Payment flow

### 3.1 Intent

The merchant backend calls `POST /api/v1/payments` (or `gateway.intents.create()` in-process) with `amount`, `asset`, optional `reference`, `description`, `metadata`, `webhookUrl`, `successUrl`, `cancelUrl`, `expiresInMinutes`. The literal token `{id}` in `reference` / `successUrl` / `cancelUrl` is replaced with the new intent id so a thank-you page can find its order without the merchant storing anything first.

All validation happens **before** an HD index or an amount tag is consumed, so a rejected request never burns an address.

### 3.2 Address or memo per order

TRC-20 transfers have **no memo field**, so "memo per order" is not available on TRON. Two strategies, chosen once per instance:

| | `hd` (recommended) | `static` |
| --- | --- | --- |
| Identifier | fresh address `m/44'/195'/0'/0/i` from the merchant's **account xpub** | one address + a unique amount tag in the last four decimals (`25.0042`) |
| Matching | by address | by exact `expectedAmount` on the shared address |
| Partial / over-payment | summed per address; over-payment is fine | exact amount only (a different amount cannot be attributed) |
| Keys on server | none (xpub cannot spend) | none |
| Cost | wallet gap-limit awareness (fund from a wallet that scans ≥ 20 unused addresses, or sweep) | polling one busy address; tag collision space is 9 999 per amount |

Tags are random, not sequential, so concurrent customers cannot guess each other's amounts. An amount (or address) stays reserved while the intent is `pending`/`confirming` **and** for the expired-grace window (§3.4).

### 3.3 Confirmations

`confirmations = headBlock − txBlock + 1`. Default threshold **19** (TRON "solid": ⅔ of 27 super-representatives, ≈ 57 s), configurable per instance via `GATEWAY_REQUIRED_CONFIRMATIONS`. The watcher reads both the **confirmed and unconfirmed** feeds so the checkout shows "detected" within seconds, then counts up. The TRC-20 feed lacks block numbers, so the block is resolved once via `gettransactioninfobyid` and cached on the `payments` row; the TRX feed carries `blockNumber` directly.

### 3.4 Lifecycle, expiry, under- and over-payment

```
pending ──(transfer seen)──▶ confirming ──(confirmed sum ≥ expected)──▶ paid
   │                             │
   │ expiry, nothing seen        │ expired, all txs confirmed, 0 < sum < expected
   ▼                             ▼
expired ──(paid within grace)──▶ paid (paidLate: true)      underpaid
```

- **Expiry**: default 30 min (`GATEWAY_EXPIRY_MINUTES`), per-intent override up to 7 days. Expiry only flips `pending` intents; a `confirming` intent is never expired from under a customer whose transfer is already on chain.
- **Grace**: an expired intent keeps its address/amount reserved and stays watched for `GATEWAY_EXPIRED_GRACE_HOURS` (24). A late payer is credited (`paid`, `paidLate: true`) instead of losing funds to an unmatched address. When a live and an expired intent could both match, the live one wins.
- **Under-payment**: `underpaid` is a **terminal** state reached only when the intent has expired, every matched transfer is confirmed, and the confirmed sum is below `expectedAmount`. While time remains, a partial payment stays `confirming` so the customer can top up (hd); the public view exposes `receivedAmount` next to `amount` for that. The merchant decides what to do (refund manually, deliver anyway); the gateway reports, it does not judge.
- **Over-payment**: accepted silently; `receivedAmount` carries the real figure and the `payment.paid` payload lists every transfer, so the merchant can see and refund the surplus out of band. Never a reason to fail an order.
- **Idempotency**: every transition except `pending → confirming` is one-way and fires exactly one webhook; re-seeing a transfer upserts by `txId`.

### 3.5 Notifying the merchant

Events `payment.confirming`, `payment.paid`, `payment.underpaid`, `payment.expired`. The delivery row is **persisted before the first attempt**, then delivered with backoff 1 m → 5 m → 15 m → 1 h → 3 h → 6 h → 12 h → 24 h (8 attempts), redeliverable from the dashboard. Signature `t=<ms>,v1=HMAC-SHA256(secret, "<t>.<raw body>")`; verifiers reject |now − t| > 5 min and compare in constant time. Merchants should also treat `GET /api/v1/payments/:id` as the source of truth (poll-on-doubt) — the first live store does exactly that and never mirrors payment state.

---

## 4. Data model

Single SQLite file, WAL mode, foreign keys on, schema applied idempotently on open. Money is **integer base units** (`INTEGER`, surfaced as `BigInt`): 6 decimals for both USDT-TRC20 and TRX (sun). No floats anywhere on the money path.

| Table | Key | Purpose | Notable columns |
| --- | --- | --- | --- |
| `intents` | `id` (`pi_` + 16 base-36) | one checkout / order | `status`, `asset`, `amount_units` (asked), `expected_units` (asked + tag), `received_units` (confirmed sum), `address`, `address_index`, `strategy`, `reference`, `description`, `metadata` (JSON ≤ 4 KB), `webhook_url`, `success_url`, `cancel_url`, `confirmations`, `required_confirmations`, `paid_late`, `created_at`, `updated_at`, `expires_at`, `paid_at` |
| `payments` | `tx_id` | one on-chain transfer matched to an intent | `intent_id` (FK, cascade), `from_address`, `to_address`, `value_units`, `block_number`, `block_timestamp`, `confirmations`, `confirmed`, `seen_at` |
| `webhook_deliveries` | `id` (`wh_…`) | one event delivery with its retry state | `intent_id` (FK), `event`, `url`, `payload` (frozen JSON), `status` (`pending`/`delivered`/`failed`), `attempts`, `next_attempt_at`, `last_status`, `last_error`, `delivered_at` |
| `meta` | `key` | counters | `next_address_index` (HD cursor, bumped in a transaction) |

Indexes: `intents(status)`, `intents(created_at DESC)`, `intents(address, asset)`, `payments(intent_id)`, `webhook_deliveries(status, next_attempt_at)`, `webhook_deliveries(intent_id)`.

Rules:

- `intents` is the **only** system of record for payment state. The host store (`server/`) stores just `paid_at` as a convenience and reads the gateway live for receipts.
- Webhook payloads are frozen at enqueue time; a redelivery sends the identical body, re-signed with a fresh timestamp, under the same `x-tron-gateway-delivery` id.
- Two wire shapes (`serialize.js`): the merchant view (everything) and the **public view** for the checkout page (no `metadata`, no `webhookUrl`, no `addressIndex`).
- Migrations: additive `CREATE … IF NOT EXISTS` today; the first breaking change introduces a `meta.schema_version` and a migration step in `openStore()` (*later*).

---

## 5. Security model

### 5.1 Keys and hot wallets: there are none

The central decision is that **the gateway is receive-only**. There is no hot wallet, no private key, no mnemonic on the server.

- `hd`: the server holds the **account-level xpub** for `m/44'/195'/0'`. It can derive receive addresses, it cannot spend. An attacker with the database and the xpub can see every deposit address and link them to one wallet (privacy loss), but cannot move a single sun. `bin/keys.js xpub` prompts for the mnemonic **offline on the merchant's machine**, prints the xpub and exits; the mnemonic never touches the gateway host. Derivation is verified against the BIP39 reference vector in tests.
- `static`: the server holds a public address. Nothing to steal.
- Consequence: refunds, sweeps and payouts are out of scope for this process. If they are ever added they are a **separate module, separate process, separate host**, with its own threat model.

### 5.2 Secrets the gateway does hold

| Secret | Use | Rules |
| --- | --- | --- |
| `GATEWAY_API_KEY` | merchant API + dashboard auth (`Authorization: Bearer`) | ≥ 16 chars or refuse to start; constant-time compare; never logged; dashboard keeps it in `sessionStorage` only |
| `GATEWAY_WEBHOOK_SECRET` | HMAC for outbound webhooks | ≥ 16 chars; the merchant's backend holds the same value; rotate by deploying both sides together |
| `TRON_API_KEY` | TronGrid rate limits | optional; read-only; limits only |

All come from the environment (`.env` is git-ignored; `.env.example` holds placeholders only). The code never prints them.

### 5.3 Attack surface and controls

- **Public endpoints** (`/pay/:id`, `/pay/:id/qr.svg`, `/api/v1/public/payments/:id`) expose only what the checkout needs and are rate-limited per IP. Intent ids are 16 random base-36 chars from `crypto.randomBytes` (≈ 82 bits) so enumeration is impractical.
- **Merchant endpoints** sit behind the API key. The host site additionally rate-limits its own checkout creation per IP because each call in `hd` mode consumes an address index.
- **Money typos**: `GATEWAY_MAX_AMOUNT` caps intent size (the first store caps at 5 000).
- **Webhook SSRF**: `webhookUrl` must be `http(s)`; merchants supply it to their own gateway, so this is a self-harm surface, not a tenant-isolation one (single-merchant model). Multi-tenant mode would need an allowlist (*later*).
- **Replay on inbound webhooks**: timestamp tolerance + stable `x-tron-gateway-delivery` id for idempotency on the merchant side.
- **Chain data trust**: the gateway trusts the configured node. A merchant who does not trust TronGrid runs their own java-tron and sets `TRON_BASE_URL`. Confirmations, not "seen", gate `paid`.
- **Transport**: run behind TLS (nginx config in `docs/DEPLOY.md`). The dashboard is a static page that calls the API with the key; without TLS the key is on the wire.
- **Dependencies**: seven runtime deps, all pinned by lockfile; CI runs `npm audit --omit=dev` as a non-blocking signal (§7).

Responsible disclosure: see [`SECURITY.md`](SECURITY.md).

---

## 6. Network switch: mainnet vs Nile via config

One variable, `TRON_NETWORK = mainnet | nile | shasta`, selects a preset in `src/tron/client.js` (`NETWORKS`): TronGrid base URL, the USDT contract address for that chain and the explorer URL. Overrides: `TRON_BASE_URL` (own node) and the `usdtContract` option.

Rules that follow from it:

1. The network is **part of every API response and the health endpoint**, so a merchant backend can assert `network === 'mainnet'` before fulfilling. The checkout badge shows the network when it is not mainnet, so a customer cannot be shown a testnet address by accident without a visible label.
2. The SQLite file is per network: use a different `GATEWAY_DB_PATH` when flipping (mainnet checklist in `docs/DEPLOY.md`), because addresses, HD indexes and amount tags from one chain mean nothing on the other.
3. Default is `mainnet` in `.env.example` so a silent misconfiguration cannot leave a live store on testnet; the quick start explicitly sets `nile`.
4. Tests never need funds: `test/live.nile.test.js` creates an intent back-dated to one minute before a real historical Nile USDT transfer and ticks the watcher against `nile.trongrid.io` until it reads `paid`. The same trick works on a running instance by back-dating `created_at`.

USDT contracts: mainnet `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`, Nile `TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`, Shasta `TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs`.

---

## 7. Repo layout and the public repo

**Decision: the gateway lives in `gateway/` of the public `AQaddora/aqaddoura.com` monorepo, as a self-contained package that is split-ready.** The first live store (`server/` + `front/`) consumes it as `file:../gateway`, which keeps the integration honest: every change is exercised by a real merchant in the same PR. The package already carries everything a standalone repo needs (`package.json` with `repository.directory`, `LICENSE`, `README`, docs, tests, CI) so a `git subtree split -P gateway` into its own repository preserves history and needs no rewrite. That split happens when there is a second merchant or an npm publish, not before.

```
gateway/
├── ARCHITECTURE.md       this document
├── CONTRIBUTING.md       how to work on it (tests first, Nile replay, PR flow)
├── SECURITY.md           disclosure policy + threat model pointer
├── LICENSE               MIT
├── README.md             user-facing: quick start, strategies, lifecycle, library use
├── package.json          name tron-pay-gateway, exports ".", "./webhooks", "./tron"
├── .env.example          every setting, documented
├── bin/
│   ├── server.js         standalone server (reads env → createGateway → listen)
│   └── keys.js           offline helper: mnemonic → account xpub; check xpub against a wallet address
├── src/
│   ├── index.js          createGateway(), optionsFromEnv(), public re-exports
│   ├── http.js           Express router: merchant API, public API, checkout, dashboard, rate limit
│   ├── intents.js        validation, strategy, address/amount assignment, expiry
│   ├── watcher.js        poll → match → confirmations → settle → flush webhooks
│   ├── webhooks.js       sign / verify, durable dispatcher with backoff
│   ├── store.js          SQLite schema + all SQL
│   ├── serialize.js      merchant and public wire shapes
│   ├── ids.js            id minting and regexes
│   └── tron/
│       ├── client.js     TronGrid client, NETWORKS presets
│       ├── hd.js         xpub → address (BIP32 + keccak)
│       ├── address.js    base58check ⇄ hex
│       └── amount.js     decimal string ⇄ base units
├── public/               checkout.html, dashboard.html, gateway.css
├── docs/                 API.md, WEBHOOKS.md, DEPLOY.md, INTEGRATION.md, images/
└── test/                 one *.test.js per module + fixtures/ captured from Nile + live.nile.test.js

.github/workflows/gateway-ci.yml   (repo root — GitHub only reads workflows there)
```

**CI** (`.github/workflows/gateway-ci.yml`): on every push and pull request that touches `gateway/**` or `server/**`: `npm ci` + `npm test` for the gateway on Node 20 and 22, `npm pack --dry-run` to prove the package is publishable, the host-site integration tests in `server/`, and a non-blocking `npm audit`. The read-only Nile replay runs weekly and on demand, never on PRs, so a TronGrid hiccup cannot block a merge.

**Dependency direction**: `server/` → `gateway/`. Nothing in `gateway/` may import from `server/` or `front/`.

---

## 8. Decisions log

| # | Decision | Alternatives rejected |
| --- | --- | --- |
| D1 | Receive-only; no keys on the server | custodial hot wallet with sweeps (one breach = all funds) |
| D2 | xpub-derived address per order as the recommended strategy | address pool pre-generated offline (works, but needs refills; *later* as a third strategy) |
| D3 | Amount tag in last 4 decimals for `static` | memo (does not exist on TRC-20), one address with time-window matching (ambiguous) |
| D4 | Poll TronGrid, read confirmed + unconfirmed feeds | event subscription / own node required (heavier for a one-merchant deployment) |
| D5 | 19 confirmations default | 1 (fast, revertible), 27 (slower, no safer in practice) |
| D6 | Expired intents stay watched 24 h and are credited late | hard expiry (customer money lands on an address nobody watches) |
| D7 | `underpaid` only after expiry + all txs confirmed | immediate underpaid (kills a customer who is mid top-up) |
| D8 | Over-payment accepted, reported, never fails the order | reject / hold (gateway cannot return funds anyway) |
| D9 | Webhook rows persisted before first attempt; frozen payload; 8 attempts to 24 h | fire-and-forget, in-memory queue |
| D10 | SQLite, one file, integer base units | Postgres (ops weight), floats (never for money) |
| D11 | Stay in the monorepo, split-ready | separate repo now (loses the live-merchant feedback loop in each PR) |
| D12 | `TRON_NETWORK` preset + network echoed in every response | separate builds per network |
| D13 | Plain HTML checkout, no framework | React/Vite bundle |
| D14 | SDK = library + webhook verifier + HTTP; typed client later | clients in several languages up front |

---

## 9. Later (decided, not built)

- `tron-pay-gateway/client`: thin typed HTTP client for merchants who do not run Node in-process.
- Address-pool strategy; multiple API keys; other TRC-20 tokens via config.
- `meta.schema_version` and a migration runner at the first breaking schema change.
- Opt-in refund module in its own process (requires a signing key; separate threat model).
- `git subtree split -P gateway` into its own public repo + npm publish when a second merchant appears.
