import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import express from 'express'
import { createGateway } from '../src/index.js'
import { DOCS, renderLlmsTxt, PUBLIC_REPO_RAW } from '../src/docs.js'

const STATIC = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
class FakeClient {
  network = 'nile'
  txUrl(id) { return `https://x/${id}` }
  addressUrl(a) { return `https://x/a/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

async function boot() {
  const gateway = createGateway({ dbPath: ':memory:', apiKey: 'k'.repeat(24), webhookSecret: 's'.repeat(24), strategy: 'static', address: STATIC, client: new FakeClient(), publicUrl: 'https://pay.example.test/gw', log: () => {} })
  const app = express()
  app.use('/gw', gateway.router)
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)) })
  after(() => { server.close(); gateway.stop() })
  return `http://127.0.0.1:${server.address().port}/gw`
}

test('every documented file exists and the list covers every markdown doc', () => {
  const files = DOCS.map((d) => d.file)
  for (const f of files) readFileSync(new URL(`../${f}`, import.meta.url))
  const onDisk = ['README.md', 'ARCHITECTURE.md', 'SECURITY.md', ...readdirSync(new URL('../docs', import.meta.url)).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)]
  assert.deepEqual(files.slice().sort(), onDisk.sort(), 'add new docs to src/docs.js so llms.txt lists them')
})

test('llms.txt renders absolute links for any base and the committed copy points at the public repo', () => {
  const txt = renderLlmsTxt('https://pay.example.test/gw')
  assert.match(txt, /^# tron-pay-gateway\n\n> /)
  assert.match(txt, /\[.+\]\(https:\/\/pay\.example\.test\/gw\/docs\/API\.md\): /)
  assert.match(txt, /\(https:\/\/pay\.example\.test\/gw\/docs\/AGENTS\.md\)/)
  assert.match(txt, /\(https:\/\/pay\.example\.test\/gw\/docs\/llms-full\.txt\)/)
  const committed = readFileSync(new URL('../llms.txt', import.meta.url), 'utf8')
  assert.equal(committed, renderLlmsTxt(PUBLIC_REPO_RAW), 'gateway/llms.txt is stale: run `npm run llms`')
})

test('the router serves llms.txt, llms-full.txt and the markdown docs with the mount-aware base', async () => {
  const base = await boot()
  const llms = await fetch(`${base}/llms.txt`)
  assert.equal(llms.status, 200)
  assert.match(llms.headers.get('content-type'), /text\/plain/)
  const body = await llms.text()
  assert.match(body, /\(https:\/\/pay\.example\.test\/gw\/docs\/API\.md\)/, 'links use the configured public URL of the mount, not the request host')
  assert.equal(llms.headers.get('access-control-allow-origin'), '*')

  const full = await fetch(`${base}/docs/llms-full.txt`)
  assert.equal(full.status, 200)
  const fullText = await full.text()
  assert.match(fullText, /<!-- docs\/API\.md -->/)
  assert.match(fullText, /# HTTP API/)
  assert.match(fullText, /# Webhooks/)
  assert.match(fullText, /# tron-pay-gateway/)
  assert.ok(fullText.length > 20_000)

  const api = await fetch(`${base}/docs/API.md`)
  assert.equal(api.status, 200)
  assert.match(api.headers.get('content-type'), /text\/markdown/)
  assert.match(await api.text(), /^# HTTP API/)
  assert.equal((await fetch(`${base}/docs/README.md`)).status, 200, 'the package README is reachable under docs/')
  assert.equal((await fetch(`${base}/docs/ARCHITECTURE.md`)).status, 200)
  assert.equal((await fetch(`${base}/docs/nope.md`)).status, 404)
  assert.equal((await fetch(`${base}/docs/../package.json`)).status, 404)
  assert.equal((await fetch(`${base}/docs/images/checkout.png`)).status, 200, 'screenshots referenced by the docs resolve')
})
