// Shared fixtures for the HTTP-level suites: a TronGrid client that never
// talks to the network and an in-memory gateway mounted on a random port.
import { after } from 'node:test'
import express from 'express'
import { createGateway } from '../src/index.js'

export const STATIC_ADDRESS = 'TCtQo98CgmhvnkmNNMN8NF9TSoTUPcBjda'
export const MASTER_KEY = 'gw_master_key_1234567890'
export const WEBHOOK_SECRET = 'whsec_test_secret_0123456789'

export class FakeClient {
  network = 'nile'
  usdtContract = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
  txUrl(id) { return `https://nile.tronscan.org/#/transaction/${id}` }
  addressUrl(a) { return `https://nile.tronscan.org/#/address/${a}` }
  async getHeadBlockNumber() { return 1 }
  async getTrc20Transfers() { return [] }
  async getTrxTransfers() { return [] }
  async getTransactionInfo() { return null }
}

/** Express app listening on an ephemeral port; closed when the test file ends. */
export function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server))
    after(() => server.close())
  })
}

/**
 * In-memory gateway with the static strategy, mounted under `mount`.
 * Returns { gateway, base } where base is the absolute URL of the mount.
 */
export async function bootGateway({ mount = '/gw', publicUrl = 'https://pay.example.test/gw', ...over } = {}) {
  const gateway = createGateway({ dbPath: ':memory:', apiKey: MASTER_KEY, webhookSecret: WEBHOOK_SECRET, strategy: 'static', address: STATIC_ADDRESS, client: new FakeClient(), publicUrl, log: () => {}, ...over })
  const app = express()
  app.use(mount, gateway.router)
  const server = await listen(app)
  after(() => gateway.stop())
  return { gateway, app, server, base: `http://127.0.0.1:${server.address().port}${mount === '/' ? '' : mount}` }
}
