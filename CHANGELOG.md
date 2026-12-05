# Changelog

All notable changes to `tron-pay-gateway`. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org) (0.x: minor bumps may break the API, patch bumps never do).

## [0.1.0] — 2026-12-05

First public release.

Receive-only TRON gateway (USDT TRC-20 and TRX): payment intents with `hd` or `static` addressing, chain watcher, signed webhooks with retries, hosted checkout and dashboard, scoped API keys, a typed JS/TS client, an MCP server and self-served docs. See the README for the tour.

### Security (pre-release review, see `docs/SECURITY_REVIEW.md`)

- Master key compared over SHA-256 digests; 30 wrong keys from one IP in 15 minutes lock that IP out of the merchant API.
- Per-request nonce Content-Security-Policy on the checkout and dashboard; the dashboard cannot be framed or cached.
- `webhookUrl` on loopback / private / link-local hosts refused on mainnet (`GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS` overrides); deliveries never follow redirects; webhook URLs logged without their query string.
- Startup warning for secrets under 32 characters; `GATEWAY_TRUST_PROXY` for the standalone server; `bin/keys.js` reads the mnemonic without echo.
- CI: gitleaks (pushed commits on every push, whole history weekly), `npm audit`, GitHub Actions pinned to commit SHAs, Dependabot.

[0.1.0]: https://github.com/AQaddora/tron-pay-gateway/releases/tag/v0.1.0
