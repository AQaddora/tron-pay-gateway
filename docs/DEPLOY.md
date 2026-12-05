# Deploying

## Standalone with systemd + nginx

```bash
sudo useradd -r -m -d /opt/tron-gateway tron-gateway
sudo -u tron-gateway git clone https://github.com/AQaddora/tron-pay-gateway.git /opt/tron-gateway/src
cd /opt/tron-gateway/src && sudo -u tron-gateway npm ci --omit=dev
sudo -u tron-gateway cp .env.example .env && sudo -u tron-gateway nano .env   # fill in keys, address/xpub, mainnet
```

`/etc/systemd/system/tron-gateway.service`:

```ini
[Unit]
Description=tron-pay-gateway
After=network-online.target

[Service]
User=tron-gateway
WorkingDirectory=/opt/tron-gateway/src
ExecStart=/usr/bin/node bin/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now tron-gateway
curl -s localhost:3100/health
```

nginx vhost (TLS via certbot):

```nginx
server {
  server_name pay.example.com;
  location / {
    proxy_pass http://127.0.0.1:3100;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Set `GATEWAY_PUBLIC_URL=https://pay.example.com` so `checkoutUrl` is right.

`GATEWAY_TRUST_PROXY` tells Express how many proxies to trust for the client address (default `1`, i.e. exactly this nginx). Behind two hops (a CDN and nginx) set `2`; with Node exposed directly set `false` — otherwise anyone can send `X-Forwarded-For` and sidestep the per-IP limits.

## Inside an existing Express app

See the README "Use it as a library" section and [`INTEGRATION.md`](INTEGRATION.md). The host app owns the port, TLS and process management; the gateway owns its own SQLite file.

## Mainnet checklist

- [ ] `TRON_NETWORK=mainnet`
- [ ] A fresh `GATEWAY_DB_PATH` — never reuse a testnet database (its addresses, HD cursor and amount tags belong to the other chain)
- [ ] `hd`: `node bin/keys.js check <xpub> 0 <first receive address shown by your wallet>` prints `OK`
- [ ] `static`: send yourself 1 USDT first and confirm the dashboard sees it
- [ ] `GATEWAY_REQUIRED_CONFIRMATIONS=19` (or more for very large tickets)
- [ ] `GATEWAY_MAX_AMOUNT` set to something sane
- [ ] `GATEWAY_TRUST_PROXY` matches your proxy chain; TLS terminates in front
- [ ] `GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS` left unset (mainnet refuses loopback/private webhook targets) unless the store really lives on the same box
- [ ] Secrets came from `openssl rand -hex 24` (the gateway warns below 32 characters); stores and agents hold scoped keys, not the master key
- [ ] `TRON_API_KEY` from [trongrid.io](https://www.trongrid.io) — the free anonymous tier is rate-limited and shared
- [ ] Webhook endpoint verifies signatures and is idempotent
- [ ] Back up `data/gateway.db` (it is the whole state: intents, payments, webhook log, next HD index)

## Backups

SQLite in WAL mode; copy safely with:

```bash
sqlite3 data/gateway.db ".backup '/backups/gateway-$(date +%F).db'"
```

Losing the DB with `hd` also loses the "next address index". The gateway would start again at index 0, which is harmless for matching (each intent stores its own address) but means early indexes get re-used for new orders — restore from backup instead.

## Running your own node

Point `TRON_BASE_URL` at any java-tron full node with the HTTP API and the `/v1/accounts/...` extension (TronGrid-compatible, e.g. a self-hosted TronGrid or a provider like GetBlock/QuickNode). Only these endpoints are used:

- `POST /wallet/getnowblock`
- `POST /wallet/gettransactioninfobyid`
- `GET  /v1/accounts/{address}/transactions/trc20`
- `GET  /v1/accounts/{address}/transactions`

## Rate limits & scale

The watcher makes 2 requests per (open address, asset) group per tick plus one head-block call, and one tx-info call per newly seen TRC-20 transfer. With `static` that is ~3 calls per tick regardless of order count. With `hd` and hundreds of simultaneously open orders, raise `GATEWAY_POLL_INTERVAL_MS` or use an API key.

## Upgrades

Schema changes are applied with `CREATE … IF NOT EXISTS` at startup; pull, `npm ci`, restart.
