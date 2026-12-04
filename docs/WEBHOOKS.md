# Webhooks

Set `webhookUrl` when creating a payment. The gateway POSTs a JSON event to it for each status change and retries until your endpoint answers 2xx.

## Events

| type | when |
| --- | --- |
| `payment.confirming` | first incoming transfer seen (even unconfirmed) |
| `payment.paid` | confirmed sum ≥ expected amount with ≥ required confirmations — **fulfil here** |
| `payment.underpaid` | intent expired, all seen transfers confirmed, confirmed sum < expected |
| `payment.expired` | expiry reached with no transfer seen (a late payment can still turn it into `paid` with `paidLate: true`) |

## Payload

```json
{
  "id": "evt_6l9dq1kv8s3xg0ta",
  "object": "event",
  "type": "payment.paid",
  "created": "2026-12-04T19:39:02.000Z",
  "data": { "...PaymentIntent, including payments[]": "..." }
}
```

## Headers

```
content-type: application/json
x-tron-gateway-event: payment.paid
x-tron-gateway-delivery: wh_…            # stable per delivery; use for idempotency
x-tron-gateway-signature: t=1796412000000,v1=<hex hmac-sha256>
user-agent: tron-pay-gateway/0.1
```

## Signature

`v1 = HMAC-SHA256(secret, "<t>.<raw body>")`, hex. Verify against the **raw** request body (not re-serialised JSON), check `t` is within 5 minutes of your clock, compare in constant time.

### Node

With the SDK, `parseWebhook` verifies and parses in one step and throws `GatewayError('bad_signature')` otherwise:

```js
import { parseWebhook } from 'tron-pay-gateway/client'
app.post('/hooks/tron', express.raw({ type: 'application/json' }), (req, res) => {
  const event = parseWebhook({ secret, header: req.get('x-tron-gateway-signature'), body: req.body.toString() }) // throws on a bad signature
  res.sendStatus(200)
})
```

Or the boolean verifier alone:

```js
import { verifySignature } from 'tron-pay-gateway/webhooks'
app.post('/hooks/tron', express.raw({ type: 'application/json' }), (req, res) => {
  if (!verifySignature({ secret, header: req.get('x-tron-gateway-signature'), body: req.body.toString() })) return res.sendStatus(400)
  const event = JSON.parse(req.body)
  // idempotency: store req.get('x-tron-gateway-delivery') and skip repeats
  res.sendStatus(200)
})
```

### Python

```python
import hmac, hashlib, time
def verify(secret: str, header: str, body: bytes, tolerance=300) -> bool:
    parts = dict(kv.split('=', 1) for kv in header.split(','))
    t, v1 = int(parts['t']), parts['v1']
    if abs(time.time() * 1000 - t) > tolerance * 1000: return False
    expected = hmac.new(secret.encode(), f'{t}.'.encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, v1)
```

### PHP

```php
function verify(string $secret, string $header, string $body): bool {
  parse_str(str_replace(',', '&', $header), $p);
  if (abs(microtime(true) * 1000 - (int)$p['t']) > 300000) return false;
  return hash_equals(hash_hmac('sha256', $p['t'] . '.' . $body, $secret), $p['v1']);
}
```

## Retries

Attempts are made at: immediately, then +1 m, +5 m, +15 m, +1 h, +3 h, +6 h, +12 h, +24 h (8 retries ≈ 2 days). After that the delivery is marked `failed` and can be re-sent from the dashboard or `POST /api/v1/webhooks/:id/redeliver`. Every delivery is persisted in SQLite **before** the first attempt, so restarts never lose events.

Your endpoint should respond within 10 s (the delivery timeout) — enqueue heavy work and return 200.

## Good practice

- Treat `payment.paid` as the only fulfilment trigger; `confirming` is for UI.
- Dedupe on `x-tron-gateway-delivery` (or `event.id`).
- On receipt, optionally re-fetch `GET /api/v1/payments/:id` with your API key before fulfilling high-value orders.
