# Integration example: aqaddoura.com store

aqaddoura.com is the first live store on this gateway. It is a Vite/React SPA on `aqaddoura.com` with an Express API on `api.aqaddoura.com`; both live in this monorepo. Here is exactly how the store is wired, as a template for your own shop.

## Server (`server/`)

1. **Dependency** — `server/package.json` has `"tron-pay-gateway": "file:../gateway"`.
2. **Mount** — `server/lib/gateway.js` calls `createGateway(optionsFromEnv(process.env, …))` with env from `server/.env` and `server/index.js` mounts `gateway.router` at **`/pay`** and calls `gateway.start()`. Nothing is mounted (and no watcher runs) when `GATEWAY_API_KEY` is unset, so local dev without crypto config keeps working.
3. **Catalogue + checkout** — `server/routes/store.js`:
   - `GET /api/store/products` — the static catalogue (`server/lib/storeProducts.js`).
   - `POST /api/store/checkout { productId, asset, email? }` — rate-limited per IP; creates the intent **in-process** (`gateway.intents.create`) with `reference: '<product>-{id}'`, `successUrl: 'https://aqaddoura.com/store/thanks?pi={id}'` (the gateway fills `{id}`) and `webhookUrl` pointing back at this same server, then returns `{ checkoutUrl }`.
   - `POST /api/store/webhook` — `express.raw()` route that verifies the signature with `verifySignature()`; `payment.paid` stamps `paid_at` on the `store_orders` row (the fulfilment hook). Payment *state* is never mirrored: the receipt reads it live from the gateway.
   - `GET /api/store/orders/:id/download` — streams a paid digital product from `STORE_DOWNLOAD_DIR` (never from `front/public`); 402 until the gateway says `paid`.
   - `GET /api/store/orders/:id` — tiny public receipt endpoint used by the thank-you page (status read live from the gateway).

```
https://api.aqaddoura.com/pay/pay/<pi_…>         hosted checkout
https://api.aqaddoura.com/pay/dashboard          merchant dashboard
https://api.aqaddoura.com/pay/api/v1/…           merchant API
```

## Front (`front/`)

![store](images/store.png)

- `/store` — product grid; "Pay with USDT / TRX" posts to `/api/store/checkout` and redirects the browser to `checkoutUrl`.
- `/store/thanks?pi=…` — polls the gateway's public endpoint and shows the receipt.

## Environment (`server/.env`)

```ini
GATEWAY_API_KEY=…            # openssl rand -hex 24
GATEWAY_WEBHOOK_SECRET=…     # openssl rand -hex 24
GATEWAY_STRATEGY=hd          # or static
GATEWAY_XPUB=xpub6…          # from `node ../gateway/bin/keys.js xpub`
# GATEWAY_ADDRESS=T…         # for static
TRON_NETWORK=mainnet
TRON_API_KEY=…               # optional
GATEWAY_PUBLIC_URL=https://api.aqaddoura.com/pay
```

## Why in-process?

Because the store and the gateway are the same Node process, the store never needs to speak HTTP to the merchant API: it calls `gateway.intents.create()` directly and still receives webhooks like any external merchant would (the dispatcher POSTs to `/api/store/webhook` over loopback). You get the full audit trail in the dashboard with zero extra moving parts. Splitting the gateway out to its own host later only changes `publicUrl` and swaps the in-process call for `POST /api/v1/payments`.
