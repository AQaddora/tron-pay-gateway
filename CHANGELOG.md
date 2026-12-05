# Changelog

All notable changes to `tron-pay-gateway`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org) (0.x: minor bumps may break the API, patch bumps never do).

## [0.1.0] — 2026-12-05

First public release.

### Gateway

- Payment intents for USDT (TRC-20) and TRX with two address strategies: a fresh HD-derived address per order (`hd`, account xpub only — no private key on the server) or one merchant address with a unique amount tag per open order (`static`).
- Chain watcher over TronGrid or a self-hosted node: confirmed and unconfirmed feeds, reorg-safe confirmations, TRX memo matching, late payments, under- and over-payment handling, a persisted per-intent event log.
- Signed webhooks (`t=…,v1=hmac-sha256`) with durable exponential-backoff retries and redelivery; `verifySignature` / `parseWebhook` for merchants.
- Hosted checkout page and merchant dashboard; `GATEWAY_MAX_AMOUNT`, expiry and grace windows, `TRON_NETWORK` presets with the network echoed in every response.
- Scoped API keys (`gwk_…`, SHA-256 at rest, five scopes) minted by CLI or by the master key over the API.
- Typed JS/TS client `tron-pay-gateway/client`; MCP server `tron-pay-gateway-mcp` (`mcp/`); `llms.txt` and the docs served by the gateway itself; a sample store.

### Security (pre-release review, see `docs/SECURITY_REVIEW.md`)

- Master key compared over SHA-256 digests; 30 wrong keys per IP in 15 minutes lock the IP out of the merchant API.
- Per-request nonce Content-Security-Policy on the checkout and dashboard; the dashboard cannot be framed or cached.
- `webhookUrl` on loopback / private / link-local hosts refused on mainnet (`GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS` overrides); deliveries never follow redirects; webhook URLs logged without their query string.
- Startup warning for secrets under 32 characters; `GATEWAY_TRUST_PROXY` for the standalone server; `bin/keys.js` reads the mnemonic without echo.
- CI: gitleaks over the full history, `npm audit`, GitHub Actions pinned to commit SHAs, Dependabot.

[0.1.0]: https://github.com/AQaddora/tron-pay-gateway/releases/tag/v0.1.0
