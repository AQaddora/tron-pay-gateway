# tron-pay-gateway-mcp

MCP server (stdio) for [tron-pay-gateway](../README.md): `create_payment_intent`, `get_payment_intent`, `list_payments`, `gateway_health`, driven by one **scoped** API key from the environment.

Full documentation: [`../docs/MCP.md`](../docs/MCP.md). Key handling: [`../docs/KEYS.md`](../docs/KEYS.md). Agent recipe: [`../docs/AGENTS.md`](../docs/AGENTS.md).

```bash
npm install
GATEWAY_URL=https://api.example.com/pay GATEWAY_API_KEY_FILE=~/.config/tron-pay/agent.key node bin/mcp.js
```
