// Scoped API keys: the merchant's master key (GATEWAY_API_KEY) can mint keys
// that only do a subset of the merchant API — e.g. "create and read payments"
// for a store backend or an AI agent, never redeliver webhooks or mint more
// keys. Only a SHA-256 hash of each key is stored; the plaintext is shown once.
import { createHash } from 'node:crypto'
import { newId, API_KEY_LEN, API_KEY_RE, KEY_ID_RE } from './ids.js'
import { ValidationError } from './intents.js'

export { API_KEY_RE, KEY_ID_RE }

/** Scopes a minted key can hold. Key management itself is reserved for the master key. */
export const SCOPES = ['payments:create', 'payments:read', 'webhooks:read', 'webhooks:redeliver', 'stats:read']

const PREFIX_SHOWN = 12 // "gwk_" + 8 chars: enough to tell keys apart in a list, useless to an attacker
const MAX_NAME_LEN = 100

const hashKey = (secret) => createHash('sha256').update(String(secret)).digest('hex')

export function validateScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) throw new ValidationError('scopes must be a non-empty array', 'scopes')
  const out = []
  for (const s of scopes) {
    if (!SCOPES.includes(s)) throw new ValidationError(`unknown scope "${s}" (expected ${SCOPES.join(', ')})`, 'scopes')
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./store.js').openStore>} deps.store
 * @param {() => number} [deps.now]
 */
export function createKeyService({ store, now = Date.now }) {
  return {
    /** Mint a key. The returned object carries the plaintext `key` exactly once. */
    create({ name, scopes } = {}) {
      if (typeof name !== 'string' || name.trim() === '' || name.length > MAX_NAME_LEN) {
        throw new ValidationError(`name must be a string of 1 to ${MAX_NAME_LEN} characters`, 'name')
      }
      const clean = validateScopes(scopes)
      const key = newId('gwk', API_KEY_LEN)
      const row = store.insertApiKey({ id: newId('ak'), name: name.trim(), prefix: key.slice(0, PREFIX_SHOWN), hash: hashKey(key), scopes: clean, createdAt: now() })
      return { ...row, key }
    },

    list: () => store.listApiKeys(),

    /** Revoke by id. Returns the key (with revokedAt) or null when unknown. */
    revoke(id) {
      const existing = store.getApiKey(id)
      if (!existing) return null
      if (!existing.revokedAt) store.revokeApiKey(id, now())
      return store.getApiKey(id)
    },

    /** Resolve a presented secret to `{ id, name, scopes }`, or null. Stamps lastUsedAt. */
    authenticate(secret) {
      if (typeof secret !== 'string' || !API_KEY_RE.test(secret)) return null
      const row = store.getApiKeyByHash(hashKey(secret))
      if (!row || row.revokedAt) return null
      store.touchApiKey(row.id, now())
      return { id: row.id, name: row.name, scopes: row.scopes }
    },
  }
}
