// The chain watcher. Every tick it:
//   1. expires stale intents,
//   2. polls TronGrid for incoming transfers to every address that still has
//      an open order (plus recently expired ones, so late payers are honoured),
//   3. matches transfers to intents, tracks confirmations and moves intents
//      through pending -> confirming -> paid (or underpaid),
//   4. flushes due webhooks.
// Nothing here is time-critical: TRON produces a block every 3s and solidity
// takes ~19 blocks, so polling every few seconds is plenty.

const DEFAULTS = {
  pollIntervalMs: 10_000,
  /** tolerate clocks/blocks slightly behind the order creation time */
  timestampSkewMs: 10 * 60_000,
}

export function createWatcher({ store, client, intents, webhooks, now = Date.now, log = console.log, config = {} }) {
  // Expired intents stay watched (and keep their amount tag reserved) for the
  // grace window configured on the intent service, so both sides agree.
  const cfg = { ...DEFAULTS, expiredGraceMs: intents.config.expiredGraceMs, ...config }
  const stats = { ticks: 0, errors: 0, lastError: null, lastTickAt: null, matched: 0, unmatched: 0 }
  let timer = null
  let inFlight = null

  async function fetchTransfers(address, asset, minTimestamp) {
    const get = asset === 'USDT' ? client.getTrc20Transfers.bind(client) : client.getTrxTransfers.bind(client)
    const [confirmed, unconfirmed] = await Promise.all([
      get(address, { minTimestamp, confirmed: true }),
      get(address, { minTimestamp, confirmed: false }),
    ])
    // A tx can appear in both feeds around solidification: keep the confirmed row.
    const byId = new Map()
    for (const t of unconfirmed) byId.set(t.txId, t)
    for (const t of confirmed) byId.set(t.txId, t)
    return [...byId.values()]
  }

  function matchIntent(transfer, candidates) {
    const eligible = candidates.filter((i) => i.status !== 'paid' && i.status !== 'underpaid' && transfer.timestamp >= i.createdAt - cfg.timestampSkewMs)
    if (eligible.length === 0) return null
    // Live orders win over expired ones that happen to share the address/amount.
    const live = eligible.filter((i) => i.status !== 'expired')
    const pool = live.length > 0 ? live : eligible
    if (pool[0].strategy === 'static') {
      return pool.find((i) => i.expectedUnits === transfer.valueUnits) ?? null
    }
    // hd: the address is unique to one order; if several ever share it, prefer the exact amount, then the oldest.
    return pool.find((i) => i.expectedUnits === transfer.valueUnits) ?? pool[0]
  }

  async function resolveBlock(transfer, known) {
    if (Number.isInteger(transfer.blockNumber)) return transfer.blockNumber
    if (known && Number.isInteger(known.blockNumber)) return known.blockNumber
    if (!transfer.confirmed) return null
    const info = await client.getTransactionInfo(transfer.txId)
    return info && info.success ? info.blockNumber : null
  }

  function settle(intent, t) {
    const payments = store.paymentsForIntent(intent.id)
    if (payments.length === 0) return
    const confirmedPayments = payments.filter((p) => p.confirmations >= intent.requiredConfirmations)
    const confirmedSum = confirmedPayments.reduce((a, p) => a + p.valueUnits, 0n)
    const slowest = Math.min(...payments.map((p) => p.confirmations))
    const patch = { receivedUnits: confirmedSum, confirmations: slowest }

    if (intent.status === 'paid' || intent.status === 'underpaid') {
      store.updateIntent(intent.id, patch, t)
      return
    }
    if (confirmedSum >= intent.expectedUnits) {
      const updated = store.updateIntent(intent.id, { ...patch, status: 'paid', paidAt: t, paidLate: intent.status === 'expired' }, t)
      webhooks.enqueue(updated, 'payment.paid', { payments })
      log('intent paid', { id: intent.id, asset: intent.asset, received: confirmedSum.toString(), late: updated.paidLate })
      return
    }
    const allConfirmed = confirmedPayments.length === payments.length
    if (allConfirmed && confirmedSum > 0n && t > intent.expiresAt) {
      const updated = store.updateIntent(intent.id, { ...patch, status: 'underpaid' }, t)
      webhooks.enqueue(updated, 'payment.underpaid', { payments })
      log('intent underpaid', { id: intent.id, expected: intent.expectedUnits.toString(), received: confirmedSum.toString() })
      return
    }
    if (intent.status !== 'confirming') {
      const updated = store.updateIntent(intent.id, { ...patch, status: 'confirming' }, t)
      webhooks.enqueue(updated, 'payment.confirming', { payments })
      return
    }
    store.updateIntent(intent.id, patch, t)
  }

  async function tick() {
    const t = now()
    stats.ticks++
    stats.lastTickAt = t
    try {
      intents.expireDue(t)
      const active = store.activeIntents({ now: t, expiredGraceMs: cfg.expiredGraceMs })
      if (active.length > 0) {
        const head = await client.getHeadBlockNumber()
        const groups = new Map()
        for (const i of active) {
          const key = `${i.address}|${i.asset}`
          if (!groups.has(key)) groups.set(key, [])
          groups.get(key).push(i)
        }
        const touched = new Map()
        for (const [key, group] of groups) {
          const [address, asset] = key.split('|')
          const minTimestamp = Math.min(...group.map((i) => i.createdAt)) - cfg.timestampSkewMs
          const transfers = await fetchTransfers(address, asset, minTimestamp)
          for (const transfer of transfers) {
            const intent = matchIntent(transfer, group)
            if (!intent) {
              stats.unmatched++
              continue
            }
            const known = store.paymentsForIntent(intent.id).find((p) => p.txId === transfer.txId)
            const blockNumber = await resolveBlock(transfer, known)
            const confirmations = Number.isInteger(blockNumber) ? Math.max(head - blockNumber + 1, 0) : 0
            store.upsertPayment({
              txId: transfer.txId,
              intentId: intent.id,
              asset: transfer.asset,
              from: transfer.from,
              to: transfer.to,
              valueUnits: transfer.valueUnits,
              blockNumber,
              timestamp: transfer.timestamp,
              confirmations,
              confirmed: confirmations >= intent.requiredConfirmations,
              seenAt: known?.seenAt ?? t,
            })
            if (!known) stats.matched++
            touched.set(intent.id, intent)
          }
          // Expired intents with confirmed partial money must still be settled (-> underpaid).
          for (const i of group) {
            if (!touched.has(i.id) && i.status === 'confirming') touched.set(i.id, i)
          }
        }
        for (const [id] of touched) settle(store.getIntent(id), t)
      }
      stats.lastError = null
    } catch (err) {
      stats.errors++
      stats.lastError = err.message
      log('watcher tick failed', { error: err.message })
    }
    try {
      await webhooks.deliverDue()
    } catch (err) {
      stats.errors++
      stats.lastError = err.message
      log('webhook delivery failed', { error: err.message })
    }
  }

  function schedule() {
    timer = setTimeout(async () => {
      inFlight = tick()
      await inFlight
      inFlight = null
      if (timer !== null) schedule()
    }, cfg.pollIntervalMs)
    timer.unref?.()
  }

  return {
    stats,
    config: cfg,
    tick,
    get running() {
      return timer !== null
    },
    start() {
      if (timer !== null) return
      schedule()
    },
    async stop() {
      if (timer !== null) clearTimeout(timer)
      timer = null
      if (inFlight) await inFlight
    },
  }
}
