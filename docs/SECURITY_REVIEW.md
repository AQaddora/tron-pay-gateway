# Security review — v0.1.0 release

Review of `tron-pay-gateway` before its first public release, done 2026-12-05 against the `gateway/` tree as of the SDK/MCP/scoped-keys work (monorepo commit `d1e40e5` and its parents). Every finding below is either fixed in v0.1.0 or listed under *accepted* with the reason. The disclosure process is in [`SECURITY.md`](../SECURITY.md); the design it checks against is [`ARCHITECTURE.md` §5](../ARCHITECTURE.md#5-security-model).

## Scope and method

Read in full: `src/` (HTTP router, intents, store, watcher, webhooks, keys, TronGrid client, HD derivation), `bin/` (server, apikeys, keys), `public/` (checkout, dashboard), `mcp/`, `examples/sample-store/`, the first merchant's integration (`server/lib/gateway.js`, `server/routes/store.js`), all docs, both CI workflows. Then:

- `npm test` in `gateway/`, `gateway/mcp/` and `server/` (all green before and after the changes);
- `npm audit` on all three lockfiles;
- a pattern scan of the **whole git history** for private keys, API keys and tokens (Anthropic, Google, GitHub, AWS, Slack, PEM blocks, JWTs): nothing found; the only `.env*` files ever committed are `.env.example` templates with placeholders;
- `npm pack --dry-run` of the package: no `.env`, database, fixture or test leaves the box (`npm run check:pack`, also run by CI).

Brief areas, one line each:

| area | state |
| --- | --- |
| Hot wallet / spending keys | **None.** `hd` holds an account xpub (`isValidXpub` rejects anything with a private part); `static` holds an address. Nothing in the process can sign. `bin/keys.js` is the only code that ever sees a mnemonic — it now reads it without echo and is meant for an offline machine. |
| Key storage | Master key: environment only, compared over SHA-256 digests in constant time, never persisted or logged. Scoped keys: 206-bit random, SHA-256 at rest, plaintext shown once, revocation immediate, 12-char prefix for display. |
| Webhook signing | HMAC-SHA256 over `"<t>.<raw body>"`, `t=…,v1=…` header, constant-time compare in `verifySignature`; secret ≥ 16 chars (warned below 32). |
| Replay protection | Inbound to merchants: 5-minute timestamp tolerance plus a stable `x-tron-gateway-delivery` id (and `event.id`) for idempotency; the sample store and the docs dedupe on it. Chain side: a tx id is credited once (`payments.tx_id` primary key) and never re-matched. |
| Rate limits | Public endpoints 240/min/IP; wrong API keys 30/15 min/IP then lockout (new); `GATEWAY_MAX_AMOUNT` caps intents; the exported `rateLimit()` lets a host app throttle its own checkout creation (the first merchant does). |
| Secrets in repo and logs | None in history. Logs carry ids, addresses, amounts and (new) webhook endpoints without their query string; errors are messages only. `.gitignore` covers `.env` and `data/*.db*`. |
| Dependency pinning | Seven runtime dependencies, `package-lock.json` v3, `npm ci` everywhere; GitHub Actions pinned to commit SHAs (new); Dependabot for npm and actions (new). `npm audit`: gateway clean; one advisory in `mcp/` (see A-3). |
| Secret scanning in CI | gitleaks on every push and pull request (the pushed commits) and over the whole history weekly and on demand, plus `npm audit --omit=dev --audit-level=high`, in both the monorepo workflow and the public repository's `ci.yml` (new). |
| Injection | Every SQL statement is parameterised; dynamic SQL is built only from whitelisted column maps and `?` marks. Pages escape every value they render; placeholders are HTML-escaped on the server. |
| Identifiers | Intent / webhook / key ids are 16 base-36 chars from `crypto.randomBytes` (≈ 82 bits); the public endpoint is keyed by them. |

## Findings

Severity: **M** medium, **L** low, **I** informational. Status: *fixed* in v0.1.0 or *accepted* (see the next section).

| id | sev | finding | status |
| --- | --- | --- | --- |
| F-1 | M | The master-key comparison returned early on a length mismatch, leaking the key's length to a timing observer. | fixed — both sides are hashed before `timingSafeEqual` (`src/http.js`) |
| F-2 | M | Nothing slowed down wrong API keys: the merchant API could be hammered with guesses or scanned at database speed. | fixed — wrong (non-empty) keys counted per IP; 30 in 15 minutes lock the IP out of `/api/v1/*` with `429 rate_limited` until the window ends. The lock covers the right key from that IP too, so a merchant sharing an egress IP with an attacker (or with `GATEWAY_TRUST_PROXY` set wrong) can be kept out for up to 15 minutes — accepted over a weaker lock |
| F-3 | M | `webhookUrl` accepted any `http(s)` host, so whoever holds a `payments:create` key could make the gateway POST to loopback, link-local or RFC 1918 addresses on the host's network (blind SSRF, e.g. cloud metadata endpoints). | fixed — on mainnet, loopback / private / link-local / unspecified / `localhost` (trailing dot included) / IPv4-mapped targets are refused with a `validation_error` on `webhookUrl` (`net.BlockList`, `src/intents.js`); testnets allow them; `GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS` forces either way. Residual: a public hostname that resolves to a private address is not checked (no DNS at validation time) |
| F-4 | L | Webhook deliveries followed HTTP redirects, so a merchant endpoint (or anyone who could make it redirect) could re-aim a signed delivery. | fixed — `redirect: 'manual'`; a 3xx counts as a failed attempt and is retried on the schedule |
| F-5 | L | Checkout and dashboard pages had no Content-Security-Policy; the dashboard, which keeps the API key in `sessionStorage`, could be framed. | fixed — per-request nonce CSP (`default-src 'none'`, nonced scripts, `connect-src 'self'`); dashboard adds `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `cache-control: no-store`. The checkout stays embeddable by merchants |
| F-6 | L | Delivery log lines printed the full webhook URL; merchants commonly carry a token in its query string. | fixed — `redactUrl()` logs origin and path only; the stored delivery keeps the full URL |
| F-7 | L | `bin/keys.js xpub` echoed the mnemonic as it was typed on a terminal (readline with echo). | fixed — readline with a muted output on a terminal; piped input (mnemonic, then passphrase) tested, and no output ever contains the words |
| F-8 | L | The standalone server trusted exactly one proxy hop (`trust proxy = 1`). Without a reverse proxy a client can set `X-Forwarded-For` and dodge every per-IP limit. | fixed — `GATEWAY_TRUST_PROXY` (default `1`, matching `docs/DEPLOY.md`; `false` for direct exposure), documented in `.env.example`, `DEPLOY.md`, `SECURITY.md` |
| F-10 | I | The 16-character minimum for `GATEWAY_API_KEY` / `GATEWAY_WEBHOOK_SECRET` is enough for `openssl rand` output but weak for a human-chosen value. | fixed — raising the minimum would break running deployments; the gateway now logs a startup warning below 32 characters and the docs say `openssl rand -hex 24` everywhere |
| F-9 | I | CI referenced actions by floating major tags (`@v4`) and ran no secret scanning or dependency audit. | fixed — actions pinned to commit SHAs (version in a comment, Dependabot keeps them current); `secrets` job (gitleaks: pushed commits on every push/PR, whole history weekly and on demand) and `audit` job in both workflows; `npm run check:pack` guards the tarball |
| A-1 | I | `/health` is unauthenticated and includes `watcher.lastError`, a TronGrid/node error message that may name the configured `TRON_BASE_URL` host. | accepted — operators and agents rely on it to see polling trouble (`docs/AGENTS.md`); the message never contains a key. Revisit if a multi-tenant mode appears |
| A-2 | I | The dashboard holds whatever key is pasted into it in `sessionStorage` (tab-scoped, cleared on close). | accepted — mitigated by the CSP and no-framing; recommendation added to `docs/KEYS.md`: use a scoped key (`payments:*`, `webhooks:*`, `stats:read`) for day-to-day dashboard use and the master key only to mint keys |
| A-3 | I | `mcp/`: GHSA-mrhx-c7xc-m3w5 (zod < 4.6.6, memory exhaustion on oversized constrained collections) via `@modelcontextprotocol/sdk` → `zod-to-json-schema` → zod 3.25. | accepted for v0.1.0 — the fix is a zod major; the MCP server's inputs come from the local agent host, not the network, and the gateway re-validates everything server-side. Dependabot will raise the upgrade; track it in the public repo |
| A-4 | I | The first merchant's webhook receiver (`server/routes/store.js`) does not dedupe on `x-tron-gateway-delivery`. | accepted — its only write is `UPDATE … SET paid_at = COALESCE(paid_at, ?)`, which is idempotent; noted for the store's own review |

Release housekeeping done alongside (not security findings): every public artifact now links to `AQaddora/tron-pay-gateway` instead of the private monorepo; the public repository's `ci.yml` is back under `gateway/.github/` so a subtree push cannot delete it; `v0.1.0` is tagged on the public repository after the subtree push (the monorepo carries no tag).

## Verified and unchanged

- Scoped keys cannot reach `/api/v1/keys` (master-only) and cannot widen their scopes; `insufficient_scope` is 403, wrong or revoked keys 401 (`test/keys.test.js`, `test/http.test.js`).
- The public payment view omits `metadata` and `webhookUrl`; the public endpoint is rate-limited and read-only.
- `expectedAmount` tags and HD indexes are consumed only after validation succeeds, so a rejected request cannot burn either.
- `paid` requires the confirmed sum at ≥ `requiredConfirmations`; pre-solidity transfers that vanish or fail are dropped and the intent reverts (`test/watcher.test.js`).
- `successUrl` / `cancelUrl` must be `http(s)` (no `javascript:`); they are followed by the customer's browser, not by the gateway, so private hosts stay allowed there.
- `DOMPurify`-style concerns do not apply: the pages never render merchant HTML; every string goes through `textContent` or an escaper.
- The MCP server refuses anything but a `gwk_` scoped key, pins the webhook URL from the operator's environment and never echoes the key.

## Re-running this review

```bash
npm test && (cd mcp && npm test) && npm run check:pack
npm audit --omit=dev && (cd mcp && npm audit --omit=dev)
gitleaks git --config .gitleaks.toml .      # whole history; CI does the pushed commits on every push and this weekly
```
