# Security policy

## Supported versions

Only the latest release on `main` is supported. There is no LTS branch.

## Reporting a vulnerability

Please report security issues **privately**: use [GitHub's private vulnerability reporting](https://github.com/AQaddora/aqaddoura.com/security/advisories/new) on the repository, or contact the maintainer through the contact form at <https://aqaddoura.com/#contact>. Do not open a public issue or pull request for a security bug.

Include what you found, how to reproduce it, and the impact as you understand it. You will get an acknowledgement within 72 hours and a fix or a plan within 14 days for anything that can lose or misattribute funds.

## What is in scope

- Anything that lets an attacker **mark an order paid without a matching confirmed on-chain transfer**, or attribute one customer's transfer to another order.
- Bypassing the merchant API key, reading another intent's `metadata` / `webhookUrl` from the public endpoints, or forging a webhook signature.
- Leaking `GATEWAY_API_KEY`, `GATEWAY_WEBHOOK_SECRET`, `TRON_API_KEY` or the xpub through logs, errors or responses.
- Denial of service that is cheaper for the attacker than for the merchant (e.g. exhausting HD indexes or amount tags without the per-IP limits applying).

## What is out of scope by design

- **Spending funds.** The gateway holds no private key: `hd` mode has an xpub, `static` mode has an address. Neither can sign. See [`ARCHITECTURE.md` §5](ARCHITECTURE.md#5-security-model).
- Privacy of the merchant's address set when the database *and* xpub are both stolen (an attacker can link deposit addresses; they cannot move funds).
- Vulnerabilities in TronGrid, the TRON network, wallets or the merchant's own webhook endpoint.
- Running without TLS, with secrets shorter than the enforced minimum, or with a shared anonymous TronGrid key.

## Hardening checklist for operators

Covered in [`docs/DEPLOY.md` → Mainnet checklist](docs/DEPLOY.md#mainnet-checklist): TLS in front, `GATEWAY_MAX_AMOUNT`, 19+ confirmations, a signature-verifying idempotent webhook receiver, a fresh database per network, backups of `data/gateway.db`.
