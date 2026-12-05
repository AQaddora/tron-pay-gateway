import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pbkdf2Sync } from 'node:crypto'
import { openStore } from '../src/store.js'
import { createIntentService, ValidationError, isPrivateHost } from '../src/intents.js'
import { accountXpubFromSeed, deriveAddress } from '../src/tron/hd.js'

const NOW = 1_800_000_000_000
const SEED = pbkdf2Sync('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', 'mnemonic', 2048, 64, 'sha512')
const XPUB = accountXpubFromSeed(SEED)
const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'

function hdService(over = {}) {
  const store = openStore(':memory:')
  const events = []
  const webhooks = { enqueue: (intent, event) => events.push([intent.id, event]) }
  const svc = createIntentService({ store, webhooks, now: () => NOW, config: { strategy: 'hd', xpub: XPUB, requiredConfirmations: 19, expiryMinutes: 30, ...over } })
  return { store, svc, events }
}

function staticService(over = {}) {
  const store = openStore(':memory:')
  const events = []
  const webhooks = { enqueue: (intent, event) => events.push([intent.id, event]) }
  const svc = createIntentService({ store, webhooks, now: () => NOW, config: { strategy: 'static', address: STATIC, requiredConfirmations: 19, expiryMinutes: 30, ...over } })
  return { store, svc, events }
}

test('config validation', () => {
  const store = openStore(':memory:')
  assert.throws(() => createIntentService({ store, config: { strategy: 'hd' } }), /xpub/)
  assert.throws(() => createIntentService({ store, config: { strategy: 'hd', xpub: 'xpub-bad' } }), /xpub/)
  assert.throws(() => createIntentService({ store, config: { strategy: 'static' } }), /address/)
  assert.throws(() => createIntentService({ store, config: { strategy: 'static', address: 'Tnope' } }), /address/)
  assert.throws(() => createIntentService({ store, config: { strategy: 'pool' } }), /strategy/)
})

test('hd strategy: each intent gets the next derived address and the exact amount', () => {
  const { svc } = hdService()
  const a = svc.create({ amount: '12.5', asset: 'usdt', reference: 'o-1', description: 'Thing', metadata: { sku: 'A' }, webhookUrl: 'https://m.test/h' })
  const b = svc.create({ amount: 3, asset: 'TRX' })
  assert.match(a.id, /^pi_[0-9a-z]{16}$/)
  assert.equal(a.status, 'pending')
  assert.equal(a.asset, 'USDT')
  assert.equal(a.amountUnits, 12_500_000n)
  assert.equal(a.expectedUnits, 12_500_000n)
  assert.equal(a.address, deriveAddress(XPUB, 0))
  assert.equal(a.addressIndex, 0)
  assert.equal(a.strategy, 'hd')
  assert.equal(a.requiredConfirmations, 19)
  assert.equal(a.createdAt, NOW)
  assert.equal(a.expiresAt, NOW + 30 * 60_000)
  assert.deepEqual(a.metadata, { sku: 'A' })
  assert.equal(b.address, deriveAddress(XPUB, 1))
  assert.equal(b.asset, 'TRX')
  assert.equal(b.webhookUrl, null)
})

test('static strategy: unique amount tags are assigned per address+asset while intents are open', () => {
  const { svc, store } = staticService()
  const a = svc.create({ amount: '10' })
  assert.equal(a.address, STATIC)
  assert.equal(a.addressIndex, null)
  assert.equal(a.expectedUnits, 10_000_000n) // exact amount is free -> no tag
  const b = svc.create({ amount: '10' })
  assert.notEqual(b.expectedUnits, 10_000_000n)
  assert.ok(b.expectedUnits > 10_000_000n && b.expectedUnits <= 10_009_999n, `tag within 0.009999: ${b.expectedUnits}`)
  const c = svc.create({ amount: '10' })
  assert.equal(new Set([a, b, c].map((i) => i.expectedUnits)).size, 3)
  // TRX amounts live in their own namespace
  const d = svc.create({ amount: '10', asset: 'TRX' })
  assert.equal(d.expectedUnits, 10_000_000n)
  // once `a` is paid its amount is free again
  store.updateIntent(a.id, { status: 'paid' })
  const e = svc.create({ amount: '10' })
  assert.equal(e.expectedUnits, 10_000_000n)
  // an expired intent keeps its amount reserved for the grace window (late payers)
  store.updateIntent(e.id, { status: 'expired' })
  const f = svc.create({ amount: '10' })
  assert.notEqual(f.expectedUnits, 10_000_000n)
})

test('{id} token is filled into reference and URLs at creation time', () => {
  const { svc } = hdService()
  const a = svc.create({ amount: '1', reference: 'order-{id}', successUrl: 'https://m.test/thanks?pi={id}', cancelUrl: 'https://m.test/cancel/{id}' })
  assert.equal(a.reference, `order-${a.id}`)
  assert.equal(a.successUrl, `https://m.test/thanks?pi=${a.id}`)
  assert.equal(a.cancelUrl, `https://m.test/cancel/${a.id}`)
  assert.equal(svc.create({ amount: '1' }).successUrl, null)
})

test('hd strategy: invalid input does not consume an address index', () => {
  const { svc, store } = hdService()
  assert.throws(() => svc.create({ amount: '1', reference: 'x'.repeat(300) }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', webhookUrl: 'ftp://x' }), ValidationError)
  assert.equal(svc.create({ amount: '1' }).addressIndex, 0)
  assert.equal(store.nextAddressIndex(), 1)
})

test('input validation', () => {
  const { svc } = hdService()
  assert.throws(() => svc.create({ amount: '0' }), ValidationError)
  assert.throws(() => svc.create({ amount: '-1' }), ValidationError)
  assert.throws(() => svc.create({ amount: 'x' }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', asset: 'BTC' }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', webhookUrl: 'ftp://x' }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', successUrl: 'javascript:alert(1)' }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', metadata: 'str' }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', metadata: { big: 'x'.repeat(5000) } }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', reference: 'x'.repeat(300) }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', expiresInMinutes: 0 }), ValidationError)
  assert.throws(() => svc.create({ amount: '1', expiresInMinutes: 100_000 }), ValidationError)
  const ok = hdService({ allowPrivateWebhookUrls: true }).svc.create({ amount: '1', expiresInMinutes: 5, webhookUrl: 'http://localhost:3000/hook' })
  assert.equal(ok.expiresAt, NOW + 5 * 60_000)
  // amount cap (anti-typo) is configurable
  const { svc: capped } = hdService({ maxAmount: '100' })
  assert.throws(() => capped.create({ amount: '100.000001' }), /maximum/)
})

test('expireDue flips only pending intents past their expiry and emits payment.expired', () => {
  const { svc, store, events } = hdService()
  const a = svc.create({ amount: '1', webhookUrl: 'https://m.test/h' })
  const b = svc.create({ amount: '1', webhookUrl: 'https://m.test/h' })
  store.updateIntent(b.id, { status: 'confirming' })
  const c = svc.create({ amount: '1', expiresInMinutes: 60 })
  const n = svc.expireDue(NOW + 31 * 60_000)
  assert.equal(n, 1)
  assert.equal(store.getIntent(a.id).status, 'expired')
  assert.equal(store.getIntent(b.id).status, 'confirming')
  assert.equal(store.getIntent(c.id).status, 'pending')
  assert.deepEqual(events, [[a.id, 'payment.expired']])
  assert.equal(svc.expireDue(NOW + 31 * 60_000), 0)
})

test('get/list pass through the store', () => {
  const { svc } = hdService()
  const a = svc.create({ amount: '1' })
  assert.equal(svc.get(a.id).id, a.id)
  assert.equal(svc.get('pi_nope'), null)
  assert.equal(svc.list({ limit: 10 }).items.length, 1)
  assert.equal(svc.list({ limit: 10 }).total, 1)
})

test('list: filters are validated for every caller, not only over HTTP', () => {
  const intents = createIntentService({ store: openStore(':memory:'), config: { strategy: 'static', address: 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda' } })
  assert.throws(() => intents.list({ status: ['paid'] }), ValidationError)
  assert.throws(() => intents.list({ status: 'bogus' }), /status must be one of/)
  assert.throws(() => intents.list({ reference: { a: 1 } }), ValidationError)
  assert.equal(intents.list({ status: 'paid', reference: '' }).total, 0)
})

test('isPrivateHost: loopback, private, link-local, unspecified, IPv4-mapped and localhost hostnames, as the URL parser hands them over', () => {
  const refused = [
    '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '172.31.255.255', '169.254.169.254', '0.0.0.0', '100.64.0.1',
    'localhost', 'api.localhost', 'localhost.', '[::1]', '[::]', '[fd00::1]', '[fe80::1]', '[::ffff:7f00:1]', '[::ffff:a00:1]',
  ]
  for (const host of refused) assert.equal(isPrivateHost(host), true, host)
  for (const host of ['merchant.test', '8.8.8.8', '172.32.0.1', '[2001:db8::1]', '[::ffff:808:808]']) assert.equal(isPrivateHost(host), false, host)
  // the parser keeps brackets and a trailing dot, and normalises dotted/hex/decimal IPv4 literals
  for (const url of ['http://[::FFFF:127.0.0.1]/h', 'http://localhost.:4100/h', 'http://0x7f.0.0.1/h', 'http://2130706433/h', 'http://127.1/h']) assert.equal(isPrivateHost(new URL(url).hostname), true, url)
})

test('webhookUrl on a private host is refused unless allowPrivateWebhookUrls; successUrl/cancelUrl are not restricted', () => {
  const { svc } = staticService()
  assert.throws(() => svc.create({ amount: '1', webhookUrl: 'http://127.0.0.1:4100/hook' }), (err) => err instanceof ValidationError && err.field === 'webhookUrl' && /private or loopback/.test(err.message))
  assert.equal(svc.create({ amount: '1', webhookUrl: 'https://merchant.test/hook' }).webhookUrl, 'https://merchant.test/hook')
  // The customer's browser follows successUrl/cancelUrl, not the gateway: a merchant testing on a LAN may use them.
  assert.equal(svc.create({ amount: '1', successUrl: 'http://192.168.1.20/thanks', cancelUrl: 'http://localhost:5173/' }).successUrl, 'http://192.168.1.20/thanks')
  assert.equal(staticService({ allowPrivateWebhookUrls: true }).svc.create({ amount: '1', webhookUrl: 'http://127.0.0.1:4100/hook' }).webhookUrl, 'http://127.0.0.1:4100/hook')
})
