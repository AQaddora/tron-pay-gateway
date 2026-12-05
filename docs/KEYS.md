# Scoped API keys

The gateway has one **master key** (`GATEWAY_API_KEY`, set in the environment) and any number of **scoped keys** minted from it. Scoped keys exist so that a store backend, a CI job or an AI agent can hold a credential that does only what it needs and can be revoked on its own.

## Scopes

| scope | allows |
| --- | --- |
| `payments:create` | `POST /api/v1/payments` |
| `payments:read` | `GET /api/v1/payments`, `GET /api/v1/payments/:id`, `GET /api/v1/payments/:id/events` |
| `webhooks:read` | `GET /api/v1/webhooks`, `GET /api/v1/payments/:id/webhooks` |
| `webhooks:redeliver` | `POST /api/v1/webhooks/:id/redeliver` |
| `stats:read` | `GET /api/v1/stats` |

Key management (`/api/v1/keys`) is **master-only** and is not a grantable scope, so a scoped key can never widen its own reach. A request outside a key's scopes gets `403 { "error": { "code": "insufficient_scope", "message": "this endpoint requires scope …" } }`.

Recommended sets:

- store backend / MCP server for an agent: `payments:create`, `payments:read`
- read-only dashboard or reporting job: `payments:read`, `stats:read`
- support tooling that resends webhooks: `webhooks:read`, `webhooks:redeliver`

## Format and storage

- Keys look like `gwk_` + 40 base-36 characters (≈ 206 bits). The database stores only the SHA-256 of the key; the plaintext is returned **once**, at creation.
- The first 12 characters (`prefix`) are kept for display; the key list never shows more.
- `lastUsedAt` is stamped on every authenticated request — useful to find dead keys before revoking.

## Minting a key

Two paths exist on purpose: the **CLI** for the operator on the gateway host (the master key never goes on the wire), the **API** for operator tooling that already holds the master key (the dashboard, a provisioning script via `gw.keys.*`). Stores and agents use neither — they receive a key.

### On the gateway host (no master key on the wire)

```bash
cd gateway
node bin/apikeys.js create --name "shop backend" --scopes payments:create,payments:read
# created ak_… (payments:create, payments:read) for "shop backend"
# API key (shown once, store it now):
# gwk_…
node bin/apikeys.js list
node bin/apikeys.js revoke ak_…
```

The CLI opens `GATEWAY_DB_PATH` (or `./data/gateway.db`, or whatever `./.env` says) directly; it is safe while the server runs. When the gateway is mounted inside another app (as on aqaddoura.com), point it at that app's database: `GATEWAY_DB_PATH=/path/to/server/data/gateway.db node gateway/bin/apikeys.js …`.

### Over the API (master key)

```bash
curl -s -X POST $GATEWAY_URL/api/v1/keys -H "Authorization: Bearer $MASTER_KEY" -H 'content-type: application/json' \
  -d '{"name":"shop backend","scopes":["payments:create","payments:read"]}'
# 201 { "id":"ak_…", "name":"shop backend", "prefix":"gwk_abcd1234", "scopes":[…], "createdAt":"…", "lastUsedAt":null, "revokedAt":null, "key":"gwk_…" }
curl -s $GATEWAY_URL/api/v1/keys -H "Authorization: Bearer $MASTER_KEY"          # list (no secrets)
curl -s -X DELETE $GATEWAY_URL/api/v1/keys/ak_… -H "Authorization: Bearer $MASTER_KEY"   # revoke
```

Or with the SDK: `gw.keys.create({ name, scopes })`, `gw.keys.list()`, `gw.keys.revoke(id)` (see [SDK.md](SDK.md)).

## Using a key

```
Authorization: Bearer gwk_…
```

(`X-Api-Key: gwk_…` also works.) Nothing else changes: scoped and master keys hit the same endpoints. Consumers should refuse anything that is not shaped like a scoped key — the MCP server and the sample store check `API_KEY_RE` (`/^gwk_[0-9a-z]{40}$/`, exported by `tron-pay-gateway/client`) at startup, so a master key pasted into the wrong `.env` fails loudly.

## Handing a key to an agent

1. Mint a key with exactly the scopes the task needs (usually `payments:create,payments:read`).
2. Put it in a file the agent's MCP server can read — `GATEWAY_API_KEY_FILE=/etc/tron-pay/agent.key`, mode 0600 — or in the agent host's environment. Never paste it into the conversation.
3. If the agent also needs webhooks, pin `GATEWAY_WEBHOOK_URL` in the MCP server's environment; the model cannot choose where webhooks go.
4. When the task is over, revoke the key. Mint a new one next time.

## Rotation

Mint the new key, deploy it, confirm `lastUsedAt` on the old key stops moving, revoke the old key. There is no grace period to configure because both keys work in parallel until you revoke.

## The master key

`GATEWAY_API_KEY` is read from the environment, compared in constant time (over SHA-256 digests, so neither its content nor its length leaks), never stored. It unlocks everything including key management and the dashboard. Keep it on the gateway host and the operator's machine only. Rotating it means changing the environment variable and restarting; scoped keys are unaffected.

The dashboard works with a scoped key too: mint one with `payments:create,payments:read,webhooks:read,webhooks:redeliver,stats:read` for day-to-day use and keep the master key for minting. The key pasted into the dashboard lives in the tab's `sessionStorage` until the tab closes or you log out.

## Lockout

Thirty wrong keys from one IP within 15 minutes lock that IP out of the merchant API (`429 rate_limited`) until the window ends — a scanner cannot hammer the key table, and a short master key is not guessable at network speed. Scoped keys carry ≈ 206 bits and are not guessable at any speed.
