# tron-pay-gateway — architecture and repo layout

Design record for the open-source TRON payment gateway: the decisions and the reasons behind them. The user-facing *what* lives in [`README.md`](README.md), [`docs/API.md`](docs/API.md), [`docs/WEBHOOKS.md`](docs/WEBHOOKS.md) and [`docs/DEPLOY.md`](docs/DEPLOY.md); this file does not repeat them. The code in `src/` is the reference implementation; where code and this document disagree, fix one and say which.

Status: **v0.1 — decided and implemented.** Items marked *later* are decided but not built.

## 1. Goals and non-goals

**Goals**

1. A merchant accepts **USDT (TRC-20)** and **TRX** on their own server: no custodian, no KYC middleman, no fee beyond network costs.
2. The server **never holds spending keys**. Nothing on the box can move funds.
3. One `npm install`, one SQLite file, one process. Standalone or mounted inside an existing Express app.
4. Every state change is delivered as a **signed, retried webhook** and is also readable by polling.
5. Testable without testnet funds.

**Non-goals (v0.1)**: refunds, payouts, sweeping or anything that signs a transaction (needs a key, so it is a separate opt-in module, *later*); multi-tenant SaaS (one instance = one merchant = one API key); fiat pricing; other chains or other TRC-20 tokens.

## 2. Stack

| Component | Decision | Why this, not that |
| --- | --- | --- |
| **API service** | Node ≥ 20, ES modules, Express 4, `better-sqlite3` (WAL). | The first merchant (`server/`) is already Express + SQLite on Node 20 and mounts the router in-process with zero extra infrastructure. Postgres/Redis rejected: one merchant handles tens of orders a minute, and one file is the simplest thing to back up. |
| **TRON watcher** | Poll TronGrid HTTP every 10 s from the same process; injectable `fetch`, `now`, `client`, `store`. | Blocks are 3 s and finality ≈ 57 s, so polling loses nothing against event streams. No WebSocket or full node required; `TRON_BASE_URL` points at a merchant's own java-tron. A tick is a plain function, so it is unit-testable. |
| **Checkout UI** | Static HTML + vanilla JS, QR as SVG from the server, polls the public endpoint every 4 s. | Must work in any phone-wallet browser; no build step, cacheable, brandable through config. A React bundle buys nothing here. |
| **Merchant dashboard** | Same approach; API key kept in `sessionStorage`. | Operational view, not the system of record. |
| **SDK** | (a) the package as an in-process library (`createGateway`, `gateway.intents.create`), (b) `tron-pay-gateway/webhooks` for signature verification, (c) the plain HTTP API as the language-neutral contract, with verifier snippets for Node, Python and PHP. A thin typed HTTP client `tron-pay-gateway/client` is *later*. | The merchant API is seven small endpoints; `fetch` is enough. Clients in five languages before anyone asks is maintenance without users. The webhook verifier is the one piece every integrator must get right, so it ships first. |
| **Crypto** | `@scure/bip32`, `@scure/bip39`, `@noble/curves`, `@noble/hashes`. | Audited, dependency-free, pure JS. TronWeb rejected: large tree and a signing surface we do not want on the server. |
| **Tests** | `node:test`, fixtures captured from Nile, live replay behind `TRON_LIVE=1`. | Zero test dependencies; the replay proves the real API shape without funds. |

## 3. Payment flow — the decisions

Shapes and endpoints: `docs/API.md`. Lifecycle diagram and strategy table: README.

- **Intent first, address second.** Every input is validated before an HD index or an amount tag is consumed, so a rejected request never burns an address. The `{id}` token lets a merchant embed the intent id in `reference`/`successUrl`/`cancelUrl` without storing anything first.
- **No memo on TRC-20**, so "memo per order" is impossible on TRON. Two strategies, fixed per instance: `hd` (fresh address `m/44'/195'/0'/0/i` from the merchant's account xpub; partial and over-payments sum naturally) and `static` (one address, a **random** tag in the last four decimals; exact amount only). Tags are random, not sequential, so concurrent customers cannot guess each other's amounts. An address/amount stays reserved while the order is open **and** through the grace window.
- **Confirmations** = head block − tx block + 1; default **19** (TRON "solid", ⅔ of 27 super-representatives). Both the confirmed and unconfirmed feeds are read so "detected" shows within seconds. The TRC-20 feed lacks block numbers; the block is read via `gettransactioninfobyid` on every tick until the payment is final (a fork can still move it), then cached on the payment row.
- **Reorgs and failed transfers.** Nothing before solidity is trusted. A counted transfer that is not yet final and disappears from both feeds is re-read from the node: failed → `dropped` at once; unknown to the node on three consecutive polls (TronGrid is load-balanced, one backend may lag) → `dropped` (kept for the audit trail, never summed; revived automatically if it reappears). A transfer whose receipt says it failed is dropped even while a feed still lists it. When every counted transfer of a `confirming` order is dropped the order **reverts** to `pending` (or to `expired` if past expiry, without a second `payment.expired` webhook). `paid` is never undone: by the time 19 confirmations exist the block is solid and TRON does not reorg solid blocks.
- **Memo.** TRX transfers carry a memo (`raw_data.data`); a memo equal to an intent id credits that intent ahead of the amount match, so a TRX customer on a `static` address can pay in parts. TRC-20 has no memo, hence D3.
- **Expiry** (default 30 min, per-intent ≤ 7 d) only flips `pending`. A `confirming` order is never expired from under a customer whose transfer is on chain.
- **Grace**: an expired order stays watched and reserved for 24 h. A late payer is credited — `paid` with `paidLate: true`, where *late* means a contributing transfer landed after `expiresAt` — instead of losing funds to an address nobody watches. When a live and an expired order could both match, the live one wins; if no live order matches, the expired one still does.
- **Under-payment** is terminal and deliberately slow: `underpaid` only after expiry, with every matched transfer confirmed and the confirmed sum below the expected amount. While time remains a partial payment stays `confirming` so the customer can top up (hd); the public view exposes `receivedAmount` for that. The merchant decides what to do; the gateway reports, it does not judge.
- **Over-payment** is accepted and reported (`receivedAmount`, every transfer in the `payment.paid` payload). It never fails an order: the gateway cannot return funds.
- **States**: `paid` and `underpaid` are terminal; `expired` is not (during grace it can still become `confirming`, `paid` or `underpaid`). Each transition fires exactly one webhook; re-seeing a transfer upserts by `txId`.
- **Webhooks are durable**: the delivery row is persisted before the first attempt, the payload is frozen so a redelivery is the same body re-signed with a fresh timestamp, and the first attempt is followed by eight retries up to 24 h apart (≈ 2 days). Merchants should still treat `GET /api/v1/payments/:id` as the source of truth (poll on doubt); the first live store does so and only stamps `paid_at` from the webhook.

## 4. Data model — the rules

Schema: `src/store.js`. One SQLite file, WAL, foreign keys on, created idempotently on open.

- **Money is integer base units** (`INTEGER` → `BigInt`, 6 decimals for both USDT-TRC20 and TRX/sun). No floats on the money path; decimal strings only at the API edge.
- `intents` is the **only system of record** for payment state. It carries three amounts: `amount_units` (asked), `expected_units` (asked + tag), `received_units` (confirmed sum). Hosts mirror at most a `paid_at` convenience column.
- `payments` is one row per on-chain transfer (`tx_id` primary key, upserted as confirmations grow; `dropped` flags a reorged/failed one, `misses` counts consecutive polls without it). Once a transfer is credited to an order it stays with it. `intent_events` is the append-only audit trail (`payment.seen/revived/dropped/reverted` plus every status transition, with amounts as decimal strings); `webhook_deliveries` holds the frozen payload and retry state; `meta` holds the HD cursor `next_address_index`, bumped in a transaction.
- Two wire shapes (`src/serialize.js`): the merchant view and the **public view** for the checkout page, which omits `metadata`, `webhookUrl` and `addressIndex`.
- Migrations are additive: `CREATE … IF NOT EXISTS` plus an `ADDED_COLUMNS` list applied with `ALTER TABLE` when a column is missing (`openStore()`); the first breaking change introduces `meta.schema_version` (*later*).

## 5. Security model

### 5.1 Keys and hot wallets: there are none

The gateway is **receive-only**. No hot wallet, no private key, no mnemonic in the gateway process.

- `hd`: the server holds the **account-level xpub** for `m/44'/195'/0'`. It derives receive addresses; it cannot spend. An attacker holding the database and the xpub can link every deposit address to one wallet (privacy loss) but cannot move a single sun. `bin/keys.js xpub` turns a mnemonic into that xpub and is meant to run **on an offline machine**, not on the gateway host — the gateway itself never reads a mnemonic. Derivation is checked in tests against the TronLink/Ledger address for the BIP39 test mnemonic.
- `static`: the server holds a public address. Nothing to steal.
- Consequence: refunds, sweeps and payouts stay out of this process. If ever added, they are a **separate module, separate process, separate host**, with their own threat model.

### 5.2 Secrets the gateway does hold

| Secret | Use | Rules |
| --- | --- | --- |
| `GATEWAY_API_KEY` | master key: merchant API + dashboard + minting scoped keys (`Authorization: Bearer` or `x-api-key`) | ≥ 16 chars or refuse to start (warned below 32); compared over SHA-256 digests in constant time, so neither content nor length leaks; never logged; dashboard keeps it in `sessionStorage`; stays on the gateway host and the operator's machine |
| scoped keys (`gwk_…`, table `api_keys`) | what stores, CI jobs and agents hold: a subset of the merchant API per key (D18) | ≈ 206 bits random; only the SHA-256 is stored, plaintext shown once; scopes checked on every endpoint; revocation immediate; `keys:manage` is not grantable; `lastUsedAt` for hygiene (`docs/KEYS.md`) |
| `GATEWAY_WEBHOOK_SECRET` | HMAC for outbound webhooks | ≥ 16 chars; the merchant backend holds the same value; rotate both sides together |
| `TRON_API_KEY` | TronGrid rate limits | optional, read-only |

All come from the environment; `.env` is git-ignored and `.env.example` holds placeholders only.

### 5.3 Attack surface and controls

- Public endpoints expose only what the checkout needs and are rate-limited per IP. Intent ids are 16 random base-36 chars from `crypto.randomBytes` (≈ 82 bits), so enumeration is impractical.
- Merchant endpoints sit behind the API key; thirty wrong keys from one IP in 15 minutes lock that IP out until the window ends. The host site also rate-limits its own checkout creation per IP because each call in `hd` mode consumes an address index.
- The checkout and dashboard pages ship a per-request nonce CSP (`default-src 'none'`); the dashboard also refuses to be framed or cached, since it holds the pasted key in `sessionStorage`.
- `GATEWAY_MAX_AMOUNT` caps typo-sized intents (the first store caps at 5 000).
- `webhookUrl` must be `http(s)` and, on mainnet, must not resolve literally to a loopback, private or link-local address (`GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS` overrides); deliveries never follow redirects; logs show the endpoint without its query string. A stolen `payments:create` key therefore cannot aim signed POSTs at the host's own network. Public hostnames that resolve to private addresses are not checked (no DNS at validation time); a multi-tenant mode would need a per-key allowlist (*later*).
- Inbound replay on the merchant side: timestamp tolerance (5 min) plus the stable `x-tron-gateway-delivery` id for idempotency.
- Chain data is trusted from the configured node; a merchant who distrusts TronGrid runs java-tron and sets `TRON_BASE_URL`. Confirmations, not "seen", gate `paid`.
- TLS in front (nginx in `docs/DEPLOY.md`); without it the API key is on the wire. `GATEWAY_TRUST_PROXY` must match the proxy chain or `X-Forwarded-For` can be spoofed past the per-IP limits. Seven runtime dependencies, pinned by lockfile; CI pins actions to commit SHAs, runs gitleaks over the full history and `npm audit` on every push.

Disclosure policy: [`SECURITY.md`](SECURITY.md). Release review with every finding: [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md).

## 6. Network switch: mainnet vs Nile via config

One variable, `TRON_NETWORK = mainnet | nile | shasta`, selects a preset in `src/tron/client.js` (`NETWORKS`): TronGrid base URL, USDT contract, explorer. `TRON_BASE_URL` overrides the node. Rules that follow:

1. The network is echoed in intent, list, stats and health responses, so a merchant backend can assert `network === 'mainnet'` before fulfilling. The checkout badge names the network whenever it is not mainnet, so a testnet address can never be shown unlabelled.
2. One database per network (`GATEWAY_DB_PATH`, on the mainnet checklist): addresses, HD cursor and amount tags from one chain mean nothing on the other.
3. `.env.example` defaults to `mainnet` so a silent misconfiguration cannot leave a live store on testnet; the quick start explicitly sets `nile`.
4. Tests never need funds: `test/live.nile.test.js` creates an intent back-dated to one minute before a real historical Nile USDT transfer, moves the clock forward and ticks the watcher once; it must read `paid`. The same trick works on a running instance by back-dating `created_at`.

## 7. Repo layout and the public repo

**Decision: one source tree, two repositories.** Development happens in `gateway/` of the `AQaddora/aqaddoura.com` monorepo, next to the first merchant (`server/` consumes the package as `file:../gateway`), so every change is exercised by a real store in the same pull request. That monorepo is **private** (it holds the whole site), so the public home is **<https://github.com/AQaddora/tron-pay-gateway>**: a `git subtree split` of `gateway/`, pushed from the monorepo after each merge to `main`:

```bash
git subtree push --prefix gateway git@github.com:AQaddora/tron-pay-gateway.git main
```

Everything a standalone repository needs ships inside `gateway/` (`package.json`, MIT `LICENSE`, README, this file, `CONTRIBUTING.md`, `SECURITY.md`, docs, tests, and its own `.github/workflows/ci.yml`, which is inert in the monorepo and live at the root of the public repo). Issues and pull requests on the public repo are welcome; the maintainer ports them into the monorepo and the next subtree push closes the loop. When a second merchant or an npm publish appears, development moves to the public repo and the monorepo consumes a published version instead (*later*).

**License boundary**: `gateway/`, and therefore the public repo, is MIT. The rest of the monorepo stays "all rights reserved" as stated in its root README.

```
gateway/
├── ARCHITECTURE.md · CONTRIBUTING.md · SECURITY.md · LICENSE · README.md · .env.example · package.json
├── bin/        server.js (standalone), keys.js (offline mnemonic → xpub, xpub check)
├── src/        index.js (createGateway, optionsFromEnv), http.js, intents.js, watcher.js, webhooks.js,
│               store.js, serialize.js, ids.js, tron/{client,hd,address,amount,index}.js
├── public/     checkout.html, dashboard.html, gateway.css
├── docs/       API.md, WEBHOOKS.md, DEPLOY.md, INTEGRATION.md, images/
├── test/       *.test.js mirroring src/ (http, intents, watcher, webhooks, store, client, hd, address, amount),
│               fixtures/ captured from Nile, live.nile.test.js
└── .github/workflows/ci.yml      CI of the public repo (tests on Node 20 + 22, npm pack, weekly Nile replay)
.github/workflows/gateway-ci.yml  CI of the monorepo (same, plus the first merchant's integration tests in server/)
```

**CI**: both workflows run the gateway tests on Node 20 and 22 plus `npm pack --dry-run` on pull requests and pushes to `main`; the monorepo one also runs the first merchant's integration tests in `server/` (they consume the package by path and catch API breaks). The read-only Nile replay runs weekly and on demand, never on pull requests, so a TronGrid hiccup cannot block a merge.

**Dependency direction**: `server/` → `gateway/`. Nothing in `gateway/` imports from `server/` or `front/`.

## 8. Decisions index

| # | Decision | Rejected | Section |
| --- | --- | --- | --- |
| D1 | Receive-only; no keys on the server | custodial hot wallet with sweeps | §5.1 |
| D2 | xpub-derived address per order (recommended) | pre-generated address pool (*later* as a third strategy) | §3 |
| D3 | Random amount tag in the last 4 decimals for `static` | memo (does not exist on TRC-20); time-window matching | §3 |
| D4 | Poll TronGrid, confirmed + unconfirmed feeds | event subscription / own node required | §2 |
| D5 | 19 confirmations default | 1 (revertible), 27 (slower, no safer) | §3 |
| D6 | Expired orders watched 24 h, credited late | hard expiry | §3 |
| D7 | `underpaid` only after expiry + all txs confirmed | immediate underpaid | §3 |
| D8 | Over-payment accepted and reported | reject / hold | §3 |
| D9 | Durable webhooks, frozen payload, first attempt + 8 retries | fire-and-forget | §3 |
| D10 | SQLite, one file, integer base units | Postgres; floats | §4 |
| D11 | Develop in the private monorepo next to the first merchant; publish as a subtree split to the public repo | develop in the public repo now (loses the live-merchant loop per PR); make the whole monorepo public | §7 |
| D12 | `TRON_NETWORK` preset, network echoed in responses | separate builds per network | §6 |
| D13 | Plain HTML checkout | React/Vite bundle | §2 |
| D14 | SDK = library + webhook verifier + HTTP; typed client *later* | clients in several languages up front | §2 |
| D15 | Pre-solidity transfers are re-read and dropped on reorg/failure; `paid` is final | trust the unconfirmed feed; un-pay orders | §3 |
| D16 | TRX memo = intent id matches ahead of amount | ignore memo | §3 |
| D17 | Append-only `intent_events` audit trail, exposed on the merchant API | logs only | §4 |
| D18 | Scoped API keys minted from the master key, hashed at rest, key management master-only; minted both by CLI (operator on the host, nothing on the wire) and by API (tooling that already holds the master key); consumers refuse non-`gwk_` keys | one key for everything; keys with `keys:manage`; a single minting path | §5.2 |
| D19 | Typed HTTP client `tron-pay-gateway/client` + stdio MCP server in `mcp/` (separate package, own deps); webhook target pinned by the operator | clients in several languages; MCP inside the core package; model-chosen webhook URLs | §2 |
| D20 | The gateway serves its own docs: `/llms.txt`, `/docs/*.md`, `/docs/llms-full.txt`, rendered from one list (`src/docs.js`) | docs only on GitHub (the monorepo is private) | §2 |

## 9. Later (decided, not built)

Address-pool strategy; per-key limits (max amount, allowed webhook hosts) on scoped keys; other TRC-20 tokens via config; `meta.schema_version` + migration runner; opt-in refund module in its own process; move day-to-day development to the public repo + npm publish of `tron-pay-gateway` and `tron-pay-gateway-mcp` when a second merchant appears.

Built since the first draft: typed HTTP client (D19), multiple API keys as scoped keys (D18), self-served docs + `llms.txt` (D20).
