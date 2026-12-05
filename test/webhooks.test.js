import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../src/store.js'
import { signPayload, verifySignature, WebhookDispatcher, BACKOFF_MS } from '../src/webhooks.js'

const NOW = 1_800_000_000_000
const SECRET = 'whsec_test'
const intent = {
  id: 'pi_1', status: 'paid', asset: 'USDT', amountUnits: 1_000_000n, expectedUnits: 1_000_000n, receivedUnits: 1_000_000n,
  address: 'TAddr', addressIndex: 0, strategy: 'hd', reference: 'o-1', description: null, metadata: {}, webhookUrl: 'https://merchant.test/hook',
  successUrl: null, cancelUrl: null, requiredConfirmations: 19, confirmations: 20, createdAt: NOW, expiresAt: NOW + 1, paidAt: NOW, updatedAt: NOW, paidLate: false,
}

test('signPayload / verifySignature round-trip, tolerance and tamper detection', () => {
  const body = '{"hello":"world"}'
  const header = signPayload(SECRET, body, NOW)
  assert.match(header, /^t=\d+,v1=[0-9a-f]{64}$/)
  assert.equal(verifySignature({ secret: SECRET, header, body, now: NOW + 60_000 }), true)
  assert.equal(verifySignature({ secret: SECRET, header, body: body + ' ', now: NOW }), false)
  assert.equal(verifySignature({ secret: 'other', header, body, now: NOW }), false)
  assert.equal(verifySignature({ secret: SECRET, header, body, now: NOW + 10 * 60_000 }), false) // stale (5 min default)
  assert.equal(verifySignature({ secret: SECRET, header: 'garbage', body, now: NOW }), false)
  assert.equal(verifySignature({ secret: SECRET, header: undefined, body, now: NOW }), false)
})

function dispatcher(responses) {
  const store = openStore(':memory:')
  store.insertIntent({ ...intent })
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, init })
    const next = responses.shift()
    if (next instanceof Error) throw next
    return new Response('', { status: next })
  }
  const d = new WebhookDispatcher({ store, secret: SECRET, fetch, now: () => NOW })
  return { store, d, calls }
}

test('enqueue builds a signed, well-formed event and deliverDue marks it delivered on 2xx', async () => {
  const { store, d, calls } = dispatcher([200])
  const id = d.enqueue(intent, 'payment.paid')
  assert.match(id, /^wh_/)
  const result = await d.deliverDue()
  assert.deepEqual(result, { delivered: 1, retried: 0, failed: 0 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://merchant.test/hook')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.equal(calls[0].init.headers['x-tron-gateway-event'], 'payment.paid')
  assert.equal(calls[0].init.headers['x-tron-gateway-delivery'], id)
  const body = calls[0].init.body
  assert.equal(verifySignature({ secret: SECRET, header: calls[0].init.headers['x-tron-gateway-signature'], body, now: NOW }), true)
  const evt = JSON.parse(body)
  assert.equal(evt.type, 'payment.paid')
  assert.equal(evt.data.id, 'pi_1')
  assert.equal(evt.data.amount, '1')
  assert.equal(evt.data.status, 'paid')
  const row = store.getWebhook(id)
  assert.equal(row.status, 'delivered')
  assert.equal(row.lastStatus, 200)
  assert.equal(row.attempts, 1)
})

test('non-2xx and network errors schedule exponential retries, then give up after maxAttempts', async () => {
  const { store, d } = dispatcher([500, new Error('ECONNREFUSED'), 503])
  const id = d.enqueue(intent, 'payment.paid')
  let now = NOW
  d.now = () => now
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 1, failed: 0 })
  let row = store.getWebhook(id)
  assert.equal(row.status, 'pending')
  assert.equal(row.attempts, 1)
  assert.equal(row.lastStatus, 500)
  assert.equal(row.nextAttemptAt, NOW + BACKOFF_MS[0])
  // not due yet
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 0, failed: 0 })
  now = row.nextAttemptAt
  await d.deliverDue()
  row = store.getWebhook(id)
  assert.equal(row.attempts, 2)
  assert.match(row.lastError, /ECONNREFUSED/)
  assert.equal(row.nextAttemptAt, now + BACKOFF_MS[1])
  // force the final attempt
  store.updateWebhook(id, { attempts: d.maxAttempts - 1, nextAttemptAt: now })
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 0, failed: 1 })
  row = store.getWebhook(id)
  assert.equal(row.status, 'failed')
  assert.equal(row.nextAttemptAt, null)
})

test('redeliver resets a failed/delivered webhook so it goes out again', async () => {
  const { store, d } = dispatcher([500, 200])
  const id = d.enqueue(intent, 'payment.paid')
  store.updateWebhook(id, { status: 'failed', attempts: 8, nextAttemptAt: null })
  d.redeliver(id)
  assert.equal(store.getWebhook(id).status, 'pending')
  await d.deliverDue() // 500 -> retry
  store.updateWebhook(id, { nextAttemptAt: NOW })
  await d.deliverDue() // 200
  assert.equal(store.getWebhook(id).status, 'delivered')
  assert.throws(() => d.redeliver('wh_missing'), /not found/)
})

test('enqueue is a no-op without a webhook url', () => {
  const { d, store } = dispatcher([])
  assert.equal(d.enqueue({ ...intent, webhookUrl: null }, 'payment.paid'), null)
  assert.equal(store.listWebhooks({}).length, 0)
})

test('every backoff step is used: the last retry waits 24 h and the attempt after it is the final one', async () => {
  const { store, d } = dispatcher([500, 500])
  const id = d.enqueue(intent, 'payment.paid')
  let now = NOW
  d.now = () => now
  store.updateWebhook(id, { attempts: BACKOFF_MS.length - 1, nextAttemptAt: now })
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 1, failed: 0 })
  let row = store.getWebhook(id)
  assert.equal(BACKOFF_MS.at(-1), 24 * 3600e3)
  assert.equal(row.nextAttemptAt, now + BACKOFF_MS.at(-1))
  now = row.nextAttemptAt
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 0, failed: 1 })
  row = store.getWebhook(id)
  assert.equal(row.status, 'failed')
  assert.equal(row.attempts, BACKOFF_MS.length + 1)
})

test('deliveries never follow redirects: a 3xx answer is a failed attempt, not a hop to wherever Location points', async () => {
  const { store, d, calls } = dispatcher([302])
  const id = d.enqueue(intent, 'payment.paid')
  assert.deepEqual(await d.deliverDue(), { delivered: 0, retried: 1, failed: 0 })
  assert.equal(calls[0].init.redirect, 'manual')
  assert.equal(store.getWebhook(id).lastStatus, 302)
})

test('log lines name the webhook endpoint without its query string', async () => {
  const store = openStore(':memory:')
  const secretUrl = 'https://merchant.test/hook?token=do-not-log-me'
  store.insertIntent({ ...intent, webhookUrl: secretUrl })
  const logs = []
  const d = new WebhookDispatcher({ store, secret: SECRET, fetch: async () => new Response('', { status: 500 }), now: () => NOW, maxAttempts: 1, log: (msg, meta) => logs.push({ msg, meta }) })
  d.enqueue({ ...intent, webhookUrl: secretUrl }, 'payment.paid')
  await d.deliverDue()
  assert.equal(logs.length, 1)
  assert.equal(logs[0].meta.url, 'https://merchant.test/hook')
  assert.equal(JSON.stringify(logs).includes('do-not-log-me'), false)
  assert.equal(store.getWebhook(store.listWebhooks()[0].id).url, secretUrl, 'the stored delivery keeps the full URL')
})
