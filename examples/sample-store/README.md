# Sample store

The reference integration from [`docs/AGENTS.md`](../../docs/AGENTS.md): catalogue → checkout (creates a payment intent through the SDK with a **scoped** key) → signed webhook → live order status, plus a reconciliation endpoint by reference. `store.js` is the whole thing; `server.js` boots it from the environment. `gateway/test/example-store.test.js` runs it against an in-memory gateway, including a forged webhook and a duplicate delivery.

It imports `tron-pay-gateway/client` by package name and resolves it from the enclosing package, so run it from a gateway checkout after `npm install` there:

```bash
cd gateway   # npm install done
GATEWAY_URL=http://localhost:3100 \
GATEWAY_API_KEY=gwk_…            # node bin/apikeys.js create --name sample --scopes payments:create,payments:read
GATEWAY_WEBHOOK_SECRET=…         # the gateway's GATEWAY_WEBHOOK_SECRET
SITE_ORIGIN=http://localhost:4100 EXPECT_NETWORK=nile node examples/sample-store/server.js

curl -s localhost:4100/products
curl -s -X POST localhost:4100/checkout -H 'content-type: application/json' -d '{"productId":"hat"}'
# → { orderId, checkoutUrl, amount, asset }   open checkoutUrl, pay on Nile
curl -s localhost:4100/orders/<orderId>
curl -s localhost:4100/orders/<orderId>/reconcile
```

For a webhook to reach `localhost:4100` from a gateway on the same machine, `SITE_ORIGIN` as above is enough. From a remote gateway, expose the store (ngrok, cloudflared) and set `SITE_ORIGIN` to that URL.
