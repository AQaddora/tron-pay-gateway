// Wire representation of a payment intent. One function so the REST API,
// webhooks and the checkout page all agree on the shape.
import { fromUnits } from './tron/amount.js'

/** Epoch ms → ISO 8601, null-safe. */
export const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString())
const ms = iso

/** Full merchant-facing view (requires API key). */
export function intentToJSON(intent, { client, payments = [], events } = {}) {
  return {
    id: intent.id,
    object: 'payment_intent',
    status: intent.status,
    asset: intent.asset,
    network: client?.network ?? null,
    amount: fromUnits(intent.amountUnits),
    expectedAmount: fromUnits(intent.expectedUnits),
    receivedAmount: fromUnits(intent.receivedUnits),
    address: intent.address,
    addressIndex: intent.addressIndex,
    strategy: intent.strategy,
    reference: intent.reference,
    description: intent.description,
    metadata: intent.metadata,
    webhookUrl: intent.webhookUrl,
    successUrl: intent.successUrl,
    cancelUrl: intent.cancelUrl,
    confirmations: intent.confirmations,
    requiredConfirmations: intent.requiredConfirmations,
    paidLate: intent.paidLate,
    createdAt: ms(intent.createdAt),
    updatedAt: ms(intent.updatedAt),
    expiresAt: ms(intent.expiresAt),
    paidAt: ms(intent.paidAt),
    payments: payments.map((p) => paymentToJSON(p, client)),
    ...(events ? { events: events.map(eventToJSON) } : {}),
  }
}

/** One audit-trail entry: a matched / dropped transfer or a status transition. */
export function eventToJSON(e) {
  return { type: e.type, at: ms(e.at), data: e.data }
}

export function paymentToJSON(p, client) {
  return {
    txId: p.txId,
    from: p.from,
    amount: fromUnits(p.valueUnits),
    blockNumber: p.blockNumber,
    confirmations: p.confirmations,
    confirmed: p.confirmed,
    dropped: p.dropped,
    timestamp: ms(p.timestamp),
    explorerUrl: client ? client.txUrl(p.txId) : null,
  }
}

/** Public view used by the checkout page — no merchant-only fields. */
export function intentToPublicJSON(intent, { client, payments = [], branding } = {}) {
  return {
    id: intent.id,
    status: intent.status,
    asset: intent.asset,
    network: client?.network ?? null,
    amount: fromUnits(intent.expectedUnits),
    receivedAmount: fromUnits(intent.receivedUnits),
    address: intent.address,
    addressUrl: client ? client.addressUrl(intent.address) : null,
    description: intent.description,
    reference: intent.reference,
    confirmations: intent.confirmations,
    requiredConfirmations: intent.requiredConfirmations,
    exactAmountRequired: intent.strategy === 'static',
    successUrl: intent.successUrl,
    cancelUrl: intent.cancelUrl,
    createdAt: ms(intent.createdAt),
    expiresAt: ms(intent.expiresAt),
    paidAt: ms(intent.paidAt),
    payments: payments.map((p) => paymentToJSON(p, client)),
    branding: branding ?? null,
  }
}
