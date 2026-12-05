# Webhooks

Set `webhookUrl` when creating a payment. The gateway POSTs a JSON event to it for each status change and retries until your endpoint answers 2xx.

The URL must be `http(s)`. **On mainnet it must not point at a loopback, private or link-local address** (`localhost` and `*.localhost`, `0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `::`, `::1`, `fc00::/7`, `fe80::/10` and the IPv4-mapped forms of the IPv4 ranges): whoever holds a `payments:create` key would otherwise be able to make the gateway probe the host's own network. Testnets allow such targets so a store on `localhost` can be developed against a local gateway; `GATEWAY_ALLOW_PRIVATE_WEBHOOK_URLS=true|false` forces the policy either way (for example a mainnet gateway and store on one box, talking over loopback). Deliveries **never follow redirects**: a `3xx` answer is a failed attempt like any other.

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

`data` is the merchant view of the intent ([API.md → PaymentIntent](API.md#paymentintent)) as it was at the moment of the event, with `payments[]`, **without** `events[]` and **without** `checkoutUrl`. Treat it as a notification: use `data.id` / `data.reference` to find your order, then read the current state from `GET /api/v1/payments/:id`.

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

Attempts are made at: immediately, then +1 m, +5 m, +15 m, +1 h, +3 h, +6 h, +12 h, +24 h (8 retries ≈ 2 days). **Any non-2xx answer or timeout counts as a failure and is retried** — a 400 for a bad signature or a 3xx redirect included — so after rotating the secret, the deliveries that failed in between can simply be re-sent. After the last retry the delivery is marked `failed` and can be re-sent from the dashboard or `POST /api/v1/webhooks/:id/redeliver` (scope `webhooks:redeliver`). Every delivery is persisted in SQLite **before** the first attempt, so restarts never lose events.

Your endpoint should respond within 10 s (the delivery timeout) — enqueue heavy work and return 200. Return a 5xx on purpose when you could not act (your database or the gateway was unreachable): that is what makes the retry schedule work for you.

## Good practice

- Treat `payment.paid` as the only fulfilment trigger; `confirming` is for UI.
- Dedupe on `x-tron-gateway-delivery` (or `event.id`) before doing any work. Together with the 5-minute window on `t` this is the replay protection: a captured delivery cannot be presented again later, and one presented twice inside the window is recognised.
- A token in the webhook URL's query string is fine: the gateway stores the full URL but logs only its origin and path.
- Verify the signature, then **re-fetch `GET /api/v1/payments/:id`** before fulfilling — always, not only for high-value orders. The webhook says *when* to look; the API says *what is true*.

## Testing your receiver

You do not need to pay on a testnet to test the receiver. Sign a payload yourself with the secret and POST it:

```js
import { signPayload } from 'tron-pay-gateway/webhooks' // or 'tron-pay-gateway/client'
const body = JSON.stringify({ id: 'evt_test', object: 'event', type: 'payment.paid', created: new Date().toISOString(), data: { id: 'pi_0000000000000000', reference: 'order-1', status: 'paid' } })
await fetch('http://localhost:4100/hooks/tron', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tron-gateway-signature': signPayload(process.env.GATEWAY_WEBHOOK_SECRET, body), 'x-tron-gateway-delivery': 'wh_test1' },
  body,
})
```

Expect 2xx for a good signature, 400 for a tampered one, and — because your handler re-fetches the intent — **no fulfilment** when the gateway does not actually know that intent as `paid`. To watch a real delivery end to end, create a pending intent with your `webhookUrl` and a short `expiresInMinutes`; `payment.expired` arrives when it lapses.
