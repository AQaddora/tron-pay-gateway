// SQLite persistence. One file, WAL mode, schema created on open. Amounts are
// stored as INTEGER base units and surfaced as BigInt; JSON columns are
// parsed on the way out. Everything the HTTP layer and the watcher need is a
// method here, so the rest of the code never writes SQL.
import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS intents (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    asset TEXT NOT NULL,
    amount_units INTEGER NOT NULL,
    expected_units INTEGER NOT NULL,
    received_units INTEGER NOT NULL DEFAULT 0,
    address TEXT NOT NULL,
    address_index INTEGER,
    strategy TEXT NOT NULL,
    reference TEXT,
    description TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    webhook_url TEXT,
    success_url TEXT,
    cancel_url TEXT,
    confirmations INTEGER NOT NULL DEFAULT 0,
    required_confirmations INTEGER NOT NULL,
    paid_late INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    paid_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_intents_status ON intents(status);
  CREATE INDEX IF NOT EXISTS idx_intents_created ON intents(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_intents_address ON intents(address, asset);

  CREATE TABLE IF NOT EXISTS payments (
    tx_id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES intents(id) ON DELETE CASCADE,
    asset TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_address TEXT NOT NULL,
    value_units INTEGER NOT NULL,
    block_number INTEGER,
    block_timestamp INTEGER NOT NULL,
    confirmations INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER NOT NULL DEFAULT 0,
    dropped INTEGER NOT NULL DEFAULT 0,
    misses INTEGER NOT NULL DEFAULT 0,
    seen_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_payments_intent ON payments(intent_id);

  -- Append-only audit trail per intent: every matched transfer, every status
  -- transition, every dropped (reorged / failed) transaction.
  CREATE TABLE IF NOT EXISTS intent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    intent_id TEXT NOT NULL REFERENCES intents(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_intent ON intent_events(intent_id, id);

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    intent_id TEXT NOT NULL REFERENCES intents(id) ON DELETE CASCADE,
    event TEXT NOT NULL,
    url TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    last_status INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_webhooks_due ON webhook_deliveries(status, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_webhooks_intent ON webhook_deliveries(intent_id);

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Scoped merchant API keys (src/keys.js). Only the SHA-256 of the secret is kept.
  CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
`

/** [table, column, ddl] added after the first release; applied to databases created before them. */
const ADDED_COLUMNS = [
  ['payments', 'dropped', 'INTEGER NOT NULL DEFAULT 0'],
  ['payments', 'misses', 'INTEGER NOT NULL DEFAULT 0'],
]

const INTENT_FIELDS = {
  status: 'status',
  asset: 'asset',
  amountUnits: 'amount_units',
  expectedUnits: 'expected_units',
  receivedUnits: 'received_units',
  address: 'address',
  addressIndex: 'address_index',
  strategy: 'strategy',
  reference: 'reference',
  description: 'description',
  metadata: 'metadata',
  webhookUrl: 'webhook_url',
  successUrl: 'success_url',
  cancelUrl: 'cancel_url',
  confirmations: 'confirmations',
  requiredConfirmations: 'required_confirmations',
  paidLate: 'paid_late',
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  expiresAt: 'expires_at',
  paidAt: 'paid_at',
}

const WEBHOOK_FIELDS = {
  status: 'status',
  attempts: 'attempts',
  nextAttemptAt: 'next_attempt_at',
  lastStatus: 'last_status',
  lastError: 'last_error',
  deliveredAt: 'delivered_at',
}

const big = (v) => (v === null || v === undefined ? null : BigInt(v))
const bool = (v) => v === 1 || v === true

function encodeValue(key, value) {
  if (key === 'metadata') return JSON.stringify(value ?? {})
  if (key === 'paidLate') return value ? 1 : 0
  if (typeof value === 'bigint') return value
  return value ?? null
}

function rowToIntent(r) {
  if (!r) return null
  return {
    id: r.id,
    status: r.status,
    asset: r.asset,
    amountUnits: big(r.amount_units),
    expectedUnits: big(r.expected_units),
    receivedUnits: big(r.received_units),
    address: r.address,
    addressIndex: r.address_index,
    strategy: r.strategy,
    reference: r.reference,
    description: r.description,
    metadata: JSON.parse(r.metadata || '{}'),
    webhookUrl: r.webhook_url,
    successUrl: r.success_url,
    cancelUrl: r.cancel_url,
    confirmations: r.confirmations,
    requiredConfirmations: r.required_confirmations,
    paidLate: bool(r.paid_late),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
    paidAt: r.paid_at,
  }
}

function rowToPayment(r) {
  return {
    txId: r.tx_id,
    intentId: r.intent_id,
    asset: r.asset,
    from: r.from_address,
    to: r.to_address,
    valueUnits: big(r.value_units),
    blockNumber: r.block_number,
    timestamp: r.block_timestamp,
    confirmations: r.confirmations,
    confirmed: bool(r.confirmed),
    dropped: bool(r.dropped),
    misses: r.misses,
    seenAt: r.seen_at,
  }
}

function rowToEvent(r) {
  return { id: r.id, intentId: r.intent_id, type: r.type, data: JSON.parse(r.data || '{}'), at: r.created_at }
}

const jsonWithBigInt = (v) => JSON.stringify(v ?? {}, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))

const iso = (t) => (t === null || t === undefined ? null : new Date(t).toISOString())

function rowToApiKey(r) {
  if (!r) return null
  return { id: r.id, name: r.name, prefix: r.prefix, scopes: JSON.parse(r.scopes), createdAt: iso(r.created_at), lastUsedAt: iso(r.last_used_at), revokedAt: iso(r.revoked_at) }
}

function rowToWebhook(r) {
  if (!r) return null
  return {
    id: r.id,
    intentId: r.intent_id,
    event: r.event,
    url: r.url,
    payload: r.payload,
    status: r.status,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
    createdAt: r.created_at,
    deliveredAt: r.delivered_at,
  }
}

/**
 * @param {string} file  path to the sqlite file, or ':memory:'
 */
export function openStore(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)
  for (const [table, column, ddl] of ADDED_COLUMNS) {
    if (!db.pragma(`table_info(${table})`).some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }

  // Dynamic SQL (filters, partial updates) is prepared once per distinct string.
  const cache = new Map()
  const prep = (sql) => {
    let stmt = cache.get(sql)
    if (!stmt) {
      stmt = db.prepare(sql)
      cache.set(sql, stmt)
    }
    return stmt
  }

  const q = {
    insertIntent: db.prepare(`
      INSERT INTO intents (id, status, asset, amount_units, expected_units, received_units, address, address_index, strategy,
        reference, description, metadata, webhook_url, success_url, cancel_url, confirmations, required_confirmations,
        paid_late, created_at, updated_at, expires_at, paid_at)
      VALUES (@id, @status, @asset, @amount_units, @expected_units, @received_units, @address, @address_index, @strategy,
        @reference, @description, @metadata, @webhook_url, @success_url, @cancel_url, @confirmations, @required_confirmations,
        @paid_late, @created_at, @updated_at, @expires_at, @paid_at)`),
    getIntent: db.prepare('SELECT * FROM intents WHERE id = ?'),
    pendingExpiredBefore: db.prepare("SELECT * FROM intents WHERE status = 'pending' AND expires_at <= ? ORDER BY expires_at ASC"),
    activeIntents: db.prepare(`
      SELECT * FROM intents
      WHERE status IN ('pending', 'confirming')
         OR (status = 'expired' AND expires_at > @cutoff)
      ORDER BY created_at ASC`),
    expectedInUse: db.prepare(`
      SELECT expected_units FROM intents
      WHERE address = @address AND asset = @asset
        AND (status IN ('pending', 'confirming') OR (status = 'expired' AND expires_at > @cutoff))`),
    upsertPayment: db.prepare(`
      INSERT INTO payments (tx_id, intent_id, asset, from_address, to_address, value_units, block_number, block_timestamp, confirmations, confirmed, dropped, misses, seen_at)
      VALUES (@tx_id, @intent_id, @asset, @from_address, @to_address, @value_units, @block_number, @block_timestamp, @confirmations, @confirmed, @dropped, 0, @seen_at)
      ON CONFLICT(tx_id) DO UPDATE SET
        block_number = excluded.block_number,
        confirmations = excluded.confirmations,
        confirmed = excluded.confirmed,
        dropped = excluded.dropped,
        misses = 0`),
    markPaymentDropped: db.prepare('UPDATE payments SET dropped = ? WHERE tx_id = ?'),
    bumpPaymentMisses: db.prepare('UPDATE payments SET misses = misses + 1 WHERE tx_id = ? RETURNING misses'),
    paymentsForIntent: db.prepare('SELECT * FROM payments WHERE intent_id = ? ORDER BY block_timestamp ASC'),
    insertEvent: db.prepare('INSERT INTO intent_events (intent_id, type, data, created_at) VALUES (@intent_id, @type, @data, @created_at)'),
    eventsForIntent: db.prepare('SELECT * FROM intent_events WHERE intent_id = ? ORDER BY id ASC'),
    insertWebhook: db.prepare(`
      INSERT INTO webhook_deliveries (id, intent_id, event, url, payload, status, attempts, next_attempt_at, created_at)
      VALUES (@id, @intent_id, @event, @url, @payload, 'pending', 0, @next_attempt_at, @created_at)`),
    getWebhook: db.prepare('SELECT * FROM webhook_deliveries WHERE id = ?'),
    dueWebhooks: db.prepare(`
      SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT 50`),
    countByStatus: db.prepare('SELECT status, COUNT(*) AS n FROM intents GROUP BY status'),
    paidVolume: db.prepare("SELECT asset, SUM(received_units) AS v FROM intents WHERE status = 'paid' GROUP BY asset"),
    paidSince: db.prepare("SELECT asset, COUNT(*) AS n, SUM(received_units) AS v FROM intents WHERE status = 'paid' AND paid_at >= ? GROUP BY asset"),
    paidDaily: db.prepare("SELECT date(paid_at / 1000, 'unixepoch') AS day, asset, COUNT(*) AS n, SUM(received_units) AS v FROM intents WHERE status = 'paid' AND paid_at >= ? GROUP BY day, asset"),
    insertApiKey: db.prepare('INSERT INTO api_keys (id, name, prefix, hash, scopes, created_at) VALUES (@id, @name, @prefix, @hash, @scopes, @created_at)'),
    getApiKey: db.prepare('SELECT * FROM api_keys WHERE id = ?'),
    getApiKeyByHash: db.prepare('SELECT * FROM api_keys WHERE hash = ?'),
    listApiKeys: db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC, id DESC'),
    touchApiKey: db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?'),
    revokeApiKey: db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  }

  const nextAddressIndex = db.transaction(() => {
    const row = q.getMeta.get('next_address_index')
    const next = row ? Number(row.value) : 0
    q.setMeta.run('next_address_index', String(next + 1))
    return next
  })

  /** WHERE clause for the list/count filters; params are bound by name. */
  const intentFilter = ({ status, reference }) => {
    const clauses = []
    if (status) clauses.push('status = @status')
    if (reference) clauses.push('reference = @reference')
    return clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  }

  function buildUpdate(table, fieldMap, id, patch, idColumn = 'id') {
    const sets = []
    const params = { __id: id }
    for (const [key, value] of Object.entries(patch)) {
      const column = fieldMap[key]
      if (!column) throw new Error(`unknown field: ${key}`)
      sets.push(`${column} = @${key}`)
      params[key] = encodeValue(key, value)
    }
    if (sets.length === 0) return
    prep(`UPDATE ${table} SET ${sets.join(', ')} WHERE ${idColumn} = @__id`).run(params)
  }

  return {
    db,
    close: () => db.close(),

    // ── intents ──────────────────────────────────────────────────────────
    insertIntent(intent) {
      q.insertIntent.run({
        id: intent.id,
        status: intent.status,
        asset: intent.asset,
        amount_units: intent.amountUnits,
        expected_units: intent.expectedUnits,
        received_units: intent.receivedUnits ?? 0n,
        address: intent.address,
        address_index: intent.addressIndex ?? null,
        strategy: intent.strategy,
        reference: intent.reference ?? null,
        description: intent.description ?? null,
        metadata: JSON.stringify(intent.metadata ?? {}),
        webhook_url: intent.webhookUrl ?? null,
        success_url: intent.successUrl ?? null,
        cancel_url: intent.cancelUrl ?? null,
        confirmations: intent.confirmations ?? 0,
        required_confirmations: intent.requiredConfirmations,
        paid_late: intent.paidLate ? 1 : 0,
        created_at: intent.createdAt,
        updated_at: intent.updatedAt ?? intent.createdAt,
        expires_at: intent.expiresAt,
        paid_at: intent.paidAt ?? null,
      })
      return this.getIntent(intent.id)
    },
    getIntent: (id) => rowToIntent(q.getIntent.get(id)),
    updateIntent(id, patch, now = Date.now()) {
      buildUpdate('intents', INTENT_FIELDS, id, { ...patch, updatedAt: now })
      return this.getIntent(id)
    },
    listIntents({ status, reference, limit = 50, offset = 0 } = {}) {
      return prep(`SELECT * FROM intents ${intentFilter({ status, reference })} ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset`)
        .all({ status, reference, limit, offset })
        .map(rowToIntent)
    },
    countIntents({ status, reference } = {}) {
      return prep(`SELECT COUNT(*) AS n FROM intents ${intentFilter({ status, reference })}`).get({ status, reference }).n
    },
    pendingExpiredBefore: (t) => q.pendingExpiredBefore.all(t).map(rowToIntent),
    activeIntents({ now = Date.now(), expiredGraceMs = 0 } = {}) {
      return q.activeIntents.all({ cutoff: now - expiredGraceMs }).map(rowToIntent)
    },
    /** Amounts that could still match an incoming transfer on this address: open intents plus expired ones inside the grace window. */
    expectedUnitsInUse(address, asset, { now = Date.now(), expiredGraceMs = 0 } = {}) {
      return new Set(q.expectedInUse.all({ address, asset, cutoff: now - expiredGraceMs }).map((r) => BigInt(r.expected_units)))
    },
    nextAddressIndex,

    // ── payments ─────────────────────────────────────────────────────────
    upsertPayment(p) {
      q.upsertPayment.run({
        tx_id: p.txId,
        intent_id: p.intentId,
        asset: p.asset,
        from_address: p.from,
        to_address: p.to,
        value_units: p.valueUnits,
        block_number: p.blockNumber ?? null,
        block_timestamp: p.timestamp,
        confirmations: p.confirmations ?? 0,
        confirmed: p.confirmed ? 1 : 0,
        dropped: p.dropped ? 1 : 0,
        seen_at: p.seenAt,
      })
    },
    markPaymentDropped: (txId, dropped = true) => q.markPaymentDropped.run(dropped ? 1 : 0, txId),
    /** Count one more poll in which the chain did not show this payment; returns the new count. */
    bumpPaymentMisses: (txId) => q.bumpPaymentMisses.get(txId)?.misses ?? 0,
    /** Map<txId, Payment> for the given tx ids, whatever the state of their intents. */
    paymentsByTxIds(txIds) {
      const out = new Map()
      if (txIds.length === 0) return out
      const marks = txIds.map(() => '?').join(',')
      for (const r of prep(`SELECT * FROM payments WHERE tx_id IN (${marks})`).all(...txIds)) out.set(r.tx_id, rowToPayment(r))
      return out
    },
    paymentsForIntent: (intentId) => q.paymentsForIntent.all(intentId).map(rowToPayment),
    /** Map<intentId, Payment[]> for many intents in one query. */
    paymentsForIntents(intentIds) {
      const out = new Map(intentIds.map((id) => [id, []]))
      if (intentIds.length === 0) return out
      const marks = intentIds.map(() => '?').join(',')
      for (const r of prep(`SELECT * FROM payments WHERE intent_id IN (${marks}) ORDER BY block_timestamp ASC`).all(...intentIds)) {
        out.get(r.intent_id).push(rowToPayment(r))
      }
      return out
    },

    // ── events ───────────────────────────────────────────────────────────
    logEvent({ intentId, type, at, data }) {
      q.insertEvent.run({ intent_id: intentId, type, data: jsonWithBigInt(data), created_at: at })
    },
    eventsForIntent: (intentId) => q.eventsForIntent.all(intentId).map(rowToEvent),

    // ── webhooks ─────────────────────────────────────────────────────────
    insertWebhook(w) {
      q.insertWebhook.run({
        id: w.id,
        intent_id: w.intentId,
        event: w.event,
        url: w.url,
        payload: w.payload,
        next_attempt_at: w.nextAttemptAt,
        created_at: w.createdAt,
      })
    },
    getWebhook: (id) => rowToWebhook(q.getWebhook.get(id)),
    updateWebhook(id, patch) {
      buildUpdate('webhook_deliveries', WEBHOOK_FIELDS, id, patch)
    },
    dueWebhooks: (now = Date.now()) => q.dueWebhooks.all(now).map(rowToWebhook),
    listWebhooks({ intentId, limit = 100 } = {}) {
      const where = intentId ? 'WHERE intent_id = @intentId' : ''
      return prep(`SELECT * FROM webhook_deliveries ${where} ORDER BY created_at DESC LIMIT @limit`)
        .all({ intentId, limit })
        .map(rowToWebhook)
    },

    // ── api keys ─────────────────────────────────────────────────────────
    insertApiKey(k) {
      q.insertApiKey.run({ id: k.id, name: k.name, prefix: k.prefix, hash: k.hash, scopes: JSON.stringify(k.scopes), created_at: k.createdAt })
      return this.getApiKey(k.id)
    },
    getApiKey: (id) => rowToApiKey(q.getApiKey.get(id)),
    getApiKeyByHash: (hash) => rowToApiKey(q.getApiKeyByHash.get(hash)),
    listApiKeys: () => q.listApiKeys.all().map(rowToApiKey),
    touchApiKey: (id, at) => q.touchApiKey.run(at, id),
    revokeApiKey: (id, at) => q.revokeApiKey.run(at, id),

    // ── dashboard ────────────────────────────────────────────────────────
    stats(now = Date.now()) {
      const byStatus = {}
      for (const r of q.countByStatus.all()) byStatus[r.status] = r.n
      const paidVolume = { USDT: 0n, TRX: 0n }
      for (const r of q.paidVolume.all()) {
        paidVolume[r.asset] = BigInt(r.v ?? 0)
      }
      const since = now - 86_400_000
      const paid24h = { count: 0, USDT: 0n, TRX: 0n }
      for (const r of q.paidSince.all(since)) {
        paid24h.count += r.n
        paid24h[r.asset] = BigInt(r.v ?? 0)
      }
      // Paid orders per UTC day for the last 14 days (for the dashboard chart).
      const days = 14
      const start = now - (days - 1) * 86_400_000
      const daily = []
      for (let i = 0; i < days; i++) {
        const d = new Date(start + i * 86_400_000)
        daily.push({ date: d.toISOString().slice(0, 10), count: 0, USDT: 0n, TRX: 0n })
      }
      const byDay = new Map(daily.map((d) => [d.date, d]))
      for (const r of q.paidDaily.all(start - 86_400_000)) {
        const d = byDay.get(r.day)
        if (!d) continue
        d.count += r.n
        d[r.asset] = BigInt(r.v ?? 0)
      }
      return {
        total: Object.values(byStatus).reduce((a, b) => a + b, 0),
        byStatus,
        paidVolume,
        paid24h,
        daily,
      }
    },
  }
}
