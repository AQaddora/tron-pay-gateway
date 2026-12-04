import { randomBytes } from 'node:crypto'

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
const ID_LEN = 16

/** Shapes of the ids this package issues — import these instead of re-typing the pattern. */
export const INTENT_ID_RE = new RegExp(`^pi_[${ALPHABET}]{${ID_LEN}}$`)
export const WEBHOOK_ID_RE = new RegExp(`^wh_[${ALPHABET}]{${ID_LEN}}$`)

/** Prefixed, URL-safe random id, e.g. pi_3k9f0z1qvh8m2tpb. 16 base36 chars ≈ 82 bits. */
export function newId(prefix, length = ID_LEN) {
  const bytes = randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length]
  return `${prefix}_${out}`
}
