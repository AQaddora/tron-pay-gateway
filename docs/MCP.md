# MCP server — `tron-pay-gateway-mcp`

A small [Model Context Protocol](https://modelcontextprotocol.io) server (stdio) that lets an AI agent create payment intents, check their status and list payments through a **scoped** gateway key. It lives in [`mcp/`](https://github.com/AQaddora/tron-pay-gateway/tree/main/mcp) and talks to any running gateway over HTTP via the SDK.

## Tools

| tool | what it does | gateway call | scope |
| --- | --- | --- | --- |
| `create_payment_intent` | create an order; returns id, deposit address, expected amount, `checkoutUrl` | `POST /api/v1/payments` | `payments:create` |
| `get_payment_intent` | current status, confirmations, matched transfers, audit trail | `GET /api/v1/payments/:id` | `payments:read` |
| `list_payments` | newest first; filter by `status` and/or exact `reference` | `GET /api/v1/payments` | `payments:read` |
| `gateway_health` | `ok`, `network`, strategy, confirmations, watcher stats | `GET /health` | none |

`create_payment_intent` input: `amount` (decimal string, required), `asset` (`USDT` default | `TRX`), `reference`, `description`, `metadata`, `successUrl`, `cancelUrl`, `expiresInMinutes`. **There is no `webhookUrl` parameter**: the operator pins it in the environment (below), so a prompt-injected model cannot redirect payment notifications. Results come back as JSON text plus `structuredContent`; failures are `isError: true` with `{ error: { code, message, status?, field? } }` using the gateway's error codes (`validation_error`, `insufficient_scope`, `not_found`, …).

## Configuration (environment)

| variable | required | meaning |
| --- | --- | --- |
| `GATEWAY_URL` | yes | absolute URL of the gateway mount, e.g. `https://api.aqaddoura.com/pay` |
| `GATEWAY_API_KEY` or `GATEWAY_API_KEY_FILE` | one of them | a **scoped** key (`payments:create`, `payments:read`), inline or in a 0600 file — prefer the file so the key never sits in a config JSON or shell history |
| `GATEWAY_WEBHOOK_URL` | no | if set, every intent created through MCP gets this webhook URL |
| `GATEWAY_EXPECT_NETWORK` | no | `mainnet` \| `nile` \| `shasta`; the server refuses to start if `/health` disagrees |

The key **must** be a scoped key (`gwk_…`): the server refuses anything else at startup, so pasting the gateway's own `GATEWAY_API_KEY` (the master key) into an MCP config fails loudly instead of handing the model everything. The server never prints the key. Logs go to stderr; stdout is the protocol channel.

## Install

From the public repo (until it is on npm):

```bash
git clone https://github.com/AQaddora/tron-pay-gateway.git
cd tron-pay-gateway/mcp && npm install
# entry point: $(pwd)/bin/mcp.js
```

Inside the aqaddoura.com monorepo the path is `gateway/mcp/bin/mcp.js`.

## Hook it up

Mint the key first (operator, see [KEYS.md](KEYS.md)):

```bash
node bin/apikeys.js create --name "claude" --scopes payments:create,payments:read > /dev/null  # prints the key once
install -m 600 /dev/stdin ~/.config/tron-pay/claude.key   # paste the key, Ctrl-D
```

### Claude Code

```bash
claude mcp add tron-pay \
  -e GATEWAY_URL=https://api.aqaddoura.com/pay \
  -e GATEWAY_API_KEY_FILE=$HOME/.config/tron-pay/claude.key \
  -e GATEWAY_EXPECT_NETWORK=mainnet \
  -e GATEWAY_WEBHOOK_URL=https://shop.example.com/hooks/tron \
  -- node /path/to/tron-pay-gateway/mcp/bin/mcp.js
```

### Claude Desktop / Cursor / any stdio client

```json
{
  "mcpServers": {
    "tron-pay": {
      "command": "node",
      "args": ["/path/to/tron-pay-gateway/mcp/bin/mcp.js"],
      "env": {
        "GATEWAY_URL": "https://api.aqaddoura.com/pay",
        "GATEWAY_API_KEY_FILE": "/Users/me/.config/tron-pay/claude.key",
        "GATEWAY_EXPECT_NETWORK": "mainnet"
      }
    }
  }
}
```

Then ask the agent: *"Create a 25 USDT payment for order 1042 and give me the checkout link."* It will call `gateway_health` (if it follows the server instructions), `create_payment_intent`, and later `get_payment_intent` until `status` is `paid`.

## Safety model

- **Least privilege** — the key the server holds decides what the model can do; the gateway enforces scopes server-side. Give the MCP server `payments:create,payments:read`; never the master key.
- **No secret in the model's view** — the key is read from env/file inside the server process; tool results never include it.
- **Pinned webhook target** — the model cannot pass `webhookUrl`; only the operator's `GATEWAY_WEBHOOK_URL` is ever used.
- **Network guard** — `GATEWAY_EXPECT_NETWORK` fails fast when the gateway is on the wrong chain; `gateway_health` lets the model check too.
- **Bounded side effects** — the only write is "create an intent"; it cannot move funds, redeliver webhooks, mint keys or change configuration. The gateway's `GATEWAY_MAX_AMOUNT` caps typos.
- **Audit** — every intent created carries the key id in the gateway log (`intent created … key: ak_…`); revoke the key when the task is done.

## Development

```bash
cd mcp
npm test          # boots an in-memory gateway, spawns the server over stdio, exercises every tool with a scoped key
```

The server is ~130 lines (`src/server.js`) on top of `@modelcontextprotocol/sdk` and `tron-pay-gateway/client`.
