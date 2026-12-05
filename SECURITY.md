# Security policy

This gateway moves other people's money. Reports are read first and fixed first. Thank you for taking the time.

## Supported versions

| version | supported |
| --- | --- |
| latest `0.x` release on `main` | yes |
| anything older | no — upgrade, there is no LTS branch |

Pull, `npm ci`, restart. Schema changes are applied on startup ([`docs/DEPLOY.md`](docs/DEPLOY.md#upgrades)).

## Reporting a vulnerability

**Please report privately. Do not open a public issue, pull request or discussion for a security bug.**

Pick one:

1. **GitHub private vulnerability reporting** — <https://github.com/AQaddora/tron-pay-gateway/security/advisories/new> (Security tab → *Report a vulnerability*). Preferred: it keeps the report, the fix and the advisory in one place.
2. **Email** — `aqaddora96@gmail.com`, subject starting with `[tron-pay-gateway security]`.
3. **Contact form** — <https://aqaddoura.com/#contact>, if neither of the above works for you.

Include what you can of:

- the version or commit you tested (`npm ls tron-pay-gateway`, `git rev-parse HEAD`) and the strategy (`hd` / `static`) and network;
- steps to reproduce — a request transcript, a test, or a script is ideal;
- the impact as you understand it (funds, keys, data, availability);
- how you would like to be credited, if at all.

Please do **not** test against a gateway you do not operate, and do not send real funds to prove a point: a Nile testnet instance reproduces everything (see the README quick start).

## What happens next

This is a one-maintainer project; the timeline below is a commitment, not a boilerplate.

| step | target |
| --- | --- |
| acknowledgement | within 3 days |
| triage: confirmed / not a bug / out of scope, with a severity | within 7 days |
| fix released for anything that can lose or misattribute funds, leak a secret or bypass the API key | within 30 days |
| fix for everything else | within 90 days, or an explanation of why not |
| public advisory and credit | when the fix is released |

Coordinated disclosure: I ask that you hold details until a fix is out and operators have had a reasonable window to upgrade (14 days for a funds-affecting bug). If I go silent past the targets above, you are free to publish. If you find the same bug independently reported by someone else, both get credit.

## Safe harbour

Good-faith research against **your own** gateway instance, within the scope below, is welcome and will never be met with legal action. Running the gateway on the Nile or Shasta testnet makes this easy. Anything that touches instances you do not operate, real customers, or real funds is not covered.

## What is in scope

- Anything that lets an attacker **mark an order paid without a matching confirmed on-chain transfer**, attribute one customer's transfer to another order, or un-pay a paid order.
- Bypassing the master or a scoped API key; a scoped key doing more than its scopes; reading another intent's `metadata` / `webhookUrl` from the public endpoints.
- **Forging or replaying a webhook** that `verifySignature` / `parseWebhook` accept.
- Leaking `GATEWAY_API_KEY`, a scoped key, `GATEWAY_WEBHOOK_SECRET`, `TRON_API_KEY` or the xpub through logs, errors, responses or the hosted pages.
- Making the gateway send requests somewhere it should not (webhook delivery, chain polling).
- XSS or clickjacking on the checkout page or the dashboard.
- Denial of service that is cheaper for the attacker than for the merchant (e.g. exhausting HD indexes or amount tags without the per-IP limits applying).
- Supply chain: a dependency or workflow change that would ship a secret or run untrusted code in CI.

## What is out of scope by design

- **Spending funds.** The gateway holds no private key: `hd` mode has an xpub, `static` mode has an address. Neither can sign. See [`ARCHITECTURE.md` §5](ARCHITECTURE.md#5-security-model).
- Privacy of the merchant's address set when the database *and* xpub are both stolen (an attacker can link deposit addresses; they cannot move funds).
- Vulnerabilities in TronGrid, the TRON network, wallets, or the merchant's own webhook endpoint.
- Running without TLS, with secrets shorter than the enforced minimum, with `GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS=true` on mainnet, or with a shared anonymous TronGrid key.
- Reports from automated scanners without a demonstrated impact.

## Hardening checklist for operators

In order of importance:

1. TLS in front of the gateway (nginx vhost in [`docs/DEPLOY.md`](docs/DEPLOY.md)); set `GATEWAY_TRUST_PROXY` to match how many proxies stand in front (default `1`; `false` when clients connect directly, or anyone can spoof `X-Forwarded-For` past the per-IP limits).
2. Secrets from `openssl rand -hex 24` (the gateway warns below 32 characters). Master key on the gateway host and the operator's machine only; hand stores, dashboards and agents **scoped keys** ([`docs/KEYS.md`](docs/KEYS.md)); revoke keys you no longer need.
3. Run `bin/keys.js xpub` on an offline machine; the gateway never needs the mnemonic.
4. The [mainnet checklist](docs/DEPLOY.md#mainnet-checklist): `GATEWAY_MAX_AMOUNT`, 19+ confirmations, a fresh database per network, backups of `data/gateway.db`.
5. A webhook receiver that verifies the raw body, dedupes on `x-tron-gateway-delivery`, re-fetches the intent and fulfils on `paid` only ([`docs/WEBHOOKS.md`](docs/WEBHOOKS.md)).
6. Keep `npm audit` clean and `npm ci` from the lockfile; the public repository runs secret scanning and an audit on every push.

The review that produced these defaults, with every finding and its status, is in [`docs/SECURITY_REVIEW.md`](docs/SECURITY_REVIEW.md).
