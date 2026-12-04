// The chain watcher. Every tick it:
//   1. expires stale intents,
//   2. polls TronGrid for incoming transfers to every address that still has
//      an open order (plus recently expired ones, so late payers are honoured),
//   3. matches transfers to intents (by memo, then by exact amount / address),
//      tracks confirmations and moves intents through
//      pending -> confirming -> paid (or underpaid),
//   4. re-checks not-yet-final transfers that disappeared from the feeds and
//      drops the ones the node no longer knows (reorg) or reports as failed,
//      reverting the intent to pending / expired,
//   5. flushes due webhooks.
// Every matched transfer, drop and status transition is appended to the
// intent's event log (store.logEvent), so the chain of custody is auditable.
// Nothing here is time-critical: TRON produces a block every 3s and solidity
// takes ~19 blocks, so polling every few seconds is plenty.
import { fromUnits } from './tron/amount.js'

const DEFAULTS = {
  pollIntervalMs: 10_000,
  /** parallel TronGrid requests per tick */
  concurrency: 4,
  /** tolerate clocks/blocks slightly behind the order creation time */
  timestampSkewMs: 10 * 60_000,
  /**
   * Consecutive polls in which a not-yet-final transfer is absent from the feeds
   * AND unknown to the node before it counts as reorged away. TronGrid is
   * load-balanced, so one backend may lag a tick behind another.
   */
  dropAfterMisses: 3,
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

const OPEN = new Set(['pending', 'confirming', 'expired'])

export function createWatcher({ store, client, intents, webhooks, now = Date.now, log = console.log, config = {} }) {
  // Expired intents stay watched (and keep their amount tag reserved) for the
  // grace window configured on the intent service — one source of truth.
  const cfg = { ...DEFAULTS, ...config, expiredGraceMs: intents.config.expiredGraceMs }
  // An undefined/NaN/0 interval would make setTimeout fire immediately and spin.
  if (!Number.isFinite(cfg.pollIntervalMs) || cfg.pollIntervalMs <= 0) cfg.pollIntervalMs = DEFAULTS.pollIntervalMs
  const stats = { ticks: 0, errors: 0, lastError: null, lastTickAt: null, matched: 0, unmatched: 0, dropped: 0 }
  let timer = null
  let inFlight = null

  const event = (intentId, type, at, data) => store.logEvent({ intentId, type, at, data })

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
    const eligible = candidates.filter((i) => OPEN.has(i.status) && transfer.timestamp >= i.createdAt - cfg.timestampSkewMs)
    if (eligible.length === 0) return null
    // Live orders win over expired ones that happen to share the address/amount,
    // but an expired order still gets its late payment when no live one matches.
    const live = eligible.filter((i) => i.status !== 'expired')
    // A memo naming the order (TRX transfers carry one; TRC-20 cannot) is the
    // customer telling us exactly which order they are paying — it beats the amount.
    const memo = typeof transfer.memo === 'string' ? transfer.memo.trim() : ''
    if (memo) {
      const named = live.find((i) => i.id === memo) ?? eligible.find((i) => i.id === memo)
      if (named) return named
    }
    const exact = (pool) => pool.find((i) => i.expectedUnits === transfer.valueUnits)
    if (eligible[0].strategy === 'static') return exact(live) ?? exact(eligible) ?? null
    // hd: the address is unique to one order; if several ever share it, prefer the exact amount, then the oldest live one.
    return exact(live) ?? exact(eligible) ?? live[0] ?? eligible[0]
  }

  /**
   * Where a transfer sits on chain. The block of a final payment (enough
   * confirmations) is reused; anything younger is re-read from the node, since
   * a fork can still move it (or drop it) until it solidifies.
   * @returns {Promise<{blockNumber: number|null, failed: boolean}>}
   */
  async function locate(transfer, known) {
    if (Number.isInteger(transfer.blockNumber)) return { blockNumber: transfer.blockNumber, failed: false }
    if (known?.confirmed && !known.dropped && Number.isInteger(known.blockNumber)) return { blockNumber: known.blockNumber, failed: false }
    if (!transfer.confirmed) return { blockNumber: null, failed: false }
    const info = await client.getTransactionInfo(transfer.txId)
    // A momentarily empty receipt must not erase what we already know.
    if (!info) return { blockNumber: known?.dropped ? null : known?.blockNumber ?? null, failed: false }
    return { blockNumber: info.blockNumber, failed: !info.success }
  }

  const confirmationsAt = (head, blockNumber) => (Number.isInteger(blockNumber) ? Math.max(head - blockNumber + 1, 0) : 0)
  const intentById = (group, id) => group.find((i) => i.id === id)

  function recordPayment({ transfer, intent, known, blockNumber, head, t }) {
    const confirmations = confirmationsAt(head, blockNumber)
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
      dropped: false,
      seenAt: known?.seenAt ?? t,
    })
    const data = { txId: transfer.txId, from: transfer.from, amount: fromUnits(transfer.valueUnits), blockNumber, confirmations }
    if (!known) {
      stats.matched++
      event(intent.id, 'payment.seen', t, data)
    } else if (known.dropped) {
      event(intent.id, 'payment.revived', t, data)
    }
  }

  function dropPayment(payment, t, reason) {
    store.markPaymentDropped(payment.txId, true)
    stats.dropped++
    event(payment.intentId, 'payment.dropped', t, { txId: payment.txId, amount: fromUnits(payment.valueUnits), reason })
    log('payment dropped', { id: payment.intentId, txId: payment.txId, reason })
  }

  /** Known, not-yet-final payments that the feeds no longer list: ask the node whether they still exist. */
  async function recheckMissing(group, paymentsByIntent, seen, head, t, touched) {
    const missing = []
    for (const i of group) {
      for (const p of paymentsByIntent.get(i.id) ?? []) if (!p.dropped && !p.confirmed && !seen.has(p.txId)) missing.push(p)
    }
    await mapConcurrent(missing, cfg.concurrency, async (p) => {
      const info = await client.getTransactionInfo(p.txId)
      if (info && info.success) {
        const confirmations = confirmationsAt(head, info.blockNumber)
        store.upsertPayment({ ...p, blockNumber: info.blockNumber, confirmations, confirmed: confirmations >= intentById(group, p.intentId).requiredConfirmations })
      } else if (info) {
        dropPayment(p, t, 'failed')
      } else if (store.bumpPaymentMisses(p.txId) >= cfg.dropAfterMisses) {
        dropPayment(p, t, 'unknown to node')
      }
      touched.add(p.intentId)
    })
  }

  function transition(intent, status, patch, t, data) {
    const updated = store.updateIntent(intent.id, { ...patch, status }, t)
    event(intent.id, `payment.${status}`, t, data)
    return updated
  }

  /** Every live payment is gone (reorg / failed): the order is open again, or back to expired. */
  function revert(intent, t) {
    const patch = { receivedUnits: 0n, confirmations: 0 }
    const status = t > intent.expiresAt ? 'expired' : 'pending'
    const updated = store.updateIntent(intent.id, { ...patch, status }, t)
    event(intent.id, 'payment.reverted', t, { to: status })
    log('intent reverted', { id: intent.id, to: status })
    // An order that was already reported expired must not be reported twice (the
    // delivery table covers intents that expired before the event log existed).
    const reported = () =>
      store.eventsForIntent(intent.id).some((e) => e.type === 'payment.expired') ||
      store.listWebhooks({ intentId: intent.id }).some((w) => w.event === 'payment.expired')
    if (status === 'expired' && !reported()) {
      event(intent.id, 'payment.expired', t)
      webhooks.enqueue(updated, 'payment.expired')
    }
  }

  function settle(intent, allPayments, t) {
    const payments = allPayments.filter((p) => !p.dropped)
    if (payments.length === 0) {
      if (intent.status === 'confirming') revert(intent, t)
      return
    }
    const confirmedPayments = payments.filter((p) => p.confirmations >= intent.requiredConfirmations)
    const confirmedSum = confirmedPayments.reduce((a, p) => a + p.valueUnits, 0n)
    const slowest = Math.min(...payments.map((p) => p.confirmations))
    const patch = { receivedUnits: confirmedSum, confirmations: slowest }

    if (intent.status === 'paid' || intent.status === 'underpaid') {
      store.updateIntent(intent.id, patch, t)
      return
    }
    if (confirmedSum >= intent.expectedUnits) {
      // Late = the money arrived after expiry (an expired order may already have moved to
      // `confirming` while the transfer was unconfirmed, so the status alone is not enough).
      const paidLate = intent.status === 'expired' || payments.some((p) => p.timestamp > intent.expiresAt)
      const received = fromUnits(confirmedSum)
      const updated = transition(intent, 'paid', { ...patch, paidAt: t, paidLate }, t, { received, expected: fromUnits(intent.expectedUnits), late: paidLate, txIds: confirmedPayments.map((p) => p.txId) })
      webhooks.enqueue(updated, 'payment.paid', { payments })
      log('intent paid', { id: intent.id, asset: intent.asset, received: confirmedSum.toString(), late: updated.paidLate })
      return
    }
    const allConfirmed = confirmedPayments.length === payments.length
    if (allConfirmed && confirmedSum > 0n && t > intent.expiresAt) {
      const updated = transition(intent, 'underpaid', patch, t, { received: fromUnits(confirmedSum), expected: fromUnits(intent.expectedUnits) })
      webhooks.enqueue(updated, 'payment.underpaid', { payments })
      log('intent underpaid', { id: intent.id, expected: intent.expectedUnits.toString(), received: confirmedSum.toString() })
      return
    }
    if (intent.status !== 'confirming') {
      const updated = transition(intent, 'confirming', patch, t, { received: fromUnits(confirmedSum), confirmations: slowest })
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
        // One query for every known payment of every active intent.
        const paymentsByIntent = store.paymentsForIntents(active.map((i) => i.id))
        const touched = new Set()

        // Addresses are independent: poll a few at a time (TronGrid rate limits are per key).
        await mapConcurrent([...groups], cfg.concurrency, async ([key, group]) => {
          const [address, asset] = key.split('|')
          const minTimestamp = Math.min(...group.map((i) => i.createdAt)) - cfg.timestampSkewMs
          const transfers = await fetchTransfers(address, asset, minTimestamp)
          // Rows for these txs whatever their intent's state: a tx credited to a
          // settled order must never be matched again (idempotent across ticks).
          const knownTx = store.paymentsByTxIds(transfers.map((x) => x.txId))
          const matched = []
          for (const transfer of transfers) {
            const known = knownTx.get(transfer.txId)
            if (known && !intentById(group, known.intentId)) continue // belongs to an order no longer watched
            const intent = known ? intentById(group, known.intentId) : matchIntent(transfer, group)
            if (intent) matched.push({ transfer, intent, known })
            else stats.unmatched++
          }
          const located = await mapConcurrent(matched, cfg.concurrency, ({ transfer, known }) => locate(transfer, known))
          const seen = new Set()
          matched.forEach(({ transfer, intent, known }, i) => {
            seen.add(transfer.txId)
            touched.add(intent.id)
            const { blockNumber, failed } = located[i]
            if (!failed) {
              recordPayment({ transfer, intent, known, blockNumber, head, t })
              return
            }
            // Reverted on chain: keep a row for the audit trail, but never count it.
            if (!known) recordPayment({ transfer, intent, known, blockNumber, head, t })
            if (!known?.dropped) dropPayment({ txId: transfer.txId, intentId: intent.id, valueUnits: transfer.valueUnits }, t, 'failed')
          })
          await recheckMissing(group, paymentsByIntent, seen, head, t, touched)
          // Expired intents with confirmed partial money must still be settled (-> underpaid).
          for (const i of group) if (i.status === 'confirming') touched.add(i.id)
        })
        for (const id of touched) settle(store.getIntent(id), store.paymentsForIntent(id), t)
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
